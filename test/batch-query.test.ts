import rdf from 'rdf-ext';
import { Parser } from 'n3';
import { describe, expect, test, vi } from 'vitest';
import { queryHandler } from './mu-stub';
import { runOnStore } from './store';

vi.mock('@lblod/mu-auth-sudo', () => ({
  querySudo: (q: string) => queryHandler.current(q),
}));

const { getUnvalidatedResources } = await import('../lib/resource');

const NS = 'https://data.vlaanderen.be/id/concept/BesluitDocumentType/';
const AGENDA = `${NS}13fefad6-a9d6-4025-83b5-e4cbee3a8965`;
const NOTULEN = `${NS}8e791b27-7600-4577-b24e-c7c29e0eb773`;
const REPORTS_GRAPH = 'http://mu.semte.ch/graphs/validation-reports';

const DERIVED = 'http://example.org/publication.html';

const ttl = `
@prefix besluit: <http://data.vlaanderen.be/ns/besluit#> .
@prefix prov: <http://www.w3.org/ns/prov#> .
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix dct: <http://purl.org/dc/terms/> .

# Typed agenda, not reported yet
<http://example.org/agenda> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Notulen through an incoming relation, not reported yet
<http://example.org/notulen> prov:wasDerivedFrom <${DERIVED}> .
<http://example.org/zitting> besluit:heeftNotulen <http://example.org/notulen> .

# Reported already: not part of the batch
<http://example.org/reported> a <${NOTULEN}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# A report for another subject does not exclude this resource
<http://example.org/other-subject> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Derived, but neither a known type nor a known relation
<http://example.org/unknown> a <http://xmlns.com/foaf/0.1/Document> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Known type but no prov:wasDerivedFrom
<http://example.org/noderived> a <${AGENDA}> .
`;

// A report lives in the reports graph, not with the resource data.
const reportsTtl = `
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix dct: <http://purl.org/dc/terms/> .

<http://example.org/report> a sh:ValidationReport ;
  dct:subject <http://example.org/reported> .
`;

describe('getUnvalidatedResources', () => {
  function useStore() {
    queryHandler.current = runOnStore(rdf.dataset(new Parser().parse(ttl)), {
      [REPORTS_GRAPH]: rdf.dataset(new Parser().parse(reportsTtl)),
    });
  }

  test('lists resources without a report, with known type or relation', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);
    const byUri = Object.fromEntries(resources.map((r) => [r.uri, r.info]));

    expect(Object.keys(byUri).sort()).toEqual([
      'http://example.org/agenda',
      'http://example.org/notulen',
      'http://example.org/other-subject',
    ]);
    expect(byUri['http://example.org/agenda']).toEqual({
      type: 'Agenda',
      derivedFrom: DERIVED,
    });
    expect(byUri['http://example.org/notulen']).toEqual({
      type: 'Notulen',
      derivedFrom: DERIVED,
    });
    // A type is not required: the cron reports what it cannot validate.
    expect(byUri['http://example.org/other-subject']).toEqual({
      type: 'Agenda',
      derivedFrom: DERIVED,
    });
  });

  test('honours the limit', async () => {
    useStore();
    expect(await getUnvalidatedResources(REPORTS_GRAPH, 2)).toHaveLength(2);
  });

  test('reads reports from the requested graph only', async () => {
    useStore();
    const resources = await getUnvalidatedResources(
      'http://example.org/other-graph',
      100,
    );
    expect(resources.map((r) => r.uri)).toContain(
      'http://example.org/reported',
    );
  });

  test('excludes resources whose report is in the reports graph', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);
    expect(resources.map((r) => r.uri)).not.toContain(
      'http://example.org/reported',
    );
  });
});
