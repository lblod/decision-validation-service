import rdf from 'rdf-ext';
import { Parser } from 'n3';
import { describe, expect, test, vi } from 'vitest';
import { queryHandler } from './mu-stub';
import { runOnStore } from './store';

vi.mock('@lblod/mu-auth-sudo', () => ({
  querySudo: (q: string) => queryHandler.current(q),
}));

const { getUnvalidatedResourcesBySubjects } = await import('../lib/resource');

// The queries the store received, to check what goes into the VALUES clause.
const queries: string[] = [];
import { SERVICE_URI } from '../lib/env';

const NS = 'https://data.vlaanderen.be/id/concept/BesluitDocumentType/';
const AGENDA = `${NS}13fefad6-a9d6-4025-83b5-e4cbee3a8965`;
const NOTULEN_TYPE = `${NS}8e791b27-7600-4577-b24e-c7c29e0eb773`;

const REPORTS_GRAPH = 'http://mu.semte.ch/graphs/validation-reports';
const DERIVED = 'http://example.org/publication.html';

const ttl = `
@prefix besluit: <http://data.vlaanderen.be/ns/besluit#> .
@prefix prov: <http://www.w3.org/ns/prov#> .

# Typed agenda, not reported yet
<http://example.org/agenda> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Notulen through an incoming relation, not reported yet
<http://example.org/notulen> prov:wasDerivedFrom <${DERIVED}> .
<http://example.org/zitting> besluit:heeftNotulen <http://example.org/notulen> .

# Reported already
<http://example.org/reported> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Derived, but neither a known type nor a known relation. It has some type,
# so the resource carries data of its own rather than only a prov relation.
<http://example.org/unknown> a <http://xmlns.com/foaf/0.1/Document> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Known type but no prov:wasDerivedFrom
<http://example.org/noderived> a <${AGENDA}> .
`;

const reportsTtl = `
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix dct: <http://purl.org/dc/terms/> .
@prefix prov: <http://www.w3.org/ns/prov#> .

<http://example.org/report> a sh:ValidationReport ;
  dct:subject <http://example.org/reported> ;
  prov:wasDerivedFrom <${DERIVED}> ;
  sh:conforms true ;
  prov:wasGeneratedBy <${SERVICE_URI}> .
`;

function useStore() {
  queries.length = 0;
  const run = runOnStore(rdf.dataset(new Parser().parse(ttl)), {
    [REPORTS_GRAPH]: rdf.dataset(new Parser().parse(reportsTtl)),
  });
  queryHandler.current = async (query: string) => {
    queries.push(query);
    return run(query);
  };
}

describe('getUnvalidatedResourcesBySubjects', () => {
  test('returns only the listed subjects that still need a report', async () => {
    useStore();

    const resources = await getUnvalidatedResourcesBySubjects(
      [
        'http://example.org/agenda',
        'http://example.org/notulen',
        'http://example.org/reported',
        'http://example.org/noderived',
      ],
      REPORTS_GRAPH,
    );

    expect(Object.fromEntries(resources.map((r) => [r.uri, r.info]))).toEqual({
      'http://example.org/agenda': { type: 'Agenda', derivedFrom: DERIVED },
      'http://example.org/notulen': { type: 'Notulen', derivedFrom: DERIVED },
    });
  });

  test('leaves out subjects that are not part of the list', async () => {
    useStore();

    const resources = await getUnvalidatedResourcesBySubjects(
      ['http://example.org/agenda'],
      REPORTS_GRAPH,
    );

    expect(resources.map((r) => r.uri)).toEqual(['http://example.org/agenda']);
  });

  test('leaves out a subject with no known type or relation', async () => {
    useStore();

    const resources = await getUnvalidatedResourcesBySubjects(
      ['http://example.org/unknown', 'http://example.org/agenda'],
      REPORTS_GRAPH,
    );

    // As the normal listing: a resource without a known type is not ours to
    // validate yet.
    expect(resources.map((r) => r.uri)).toEqual(['http://example.org/agenda']);
  });

  test('returns every subject even when one produces several rows', async () => {
    // One resource can match twice on rdf:type, twice on an incoming relation
    // and several times on a reusable report, so it fills more than one row.
    // A limit counted in rows would cut off the subjects listed after it.
    const crowded = `
      @prefix besluit: <http://data.vlaanderen.be/ns/besluit#> .
      @prefix prov: <http://www.w3.org/ns/prov#> .

      <http://example.org/crowded> a <${AGENDA}>, <${NOTULEN_TYPE}> ;
        prov:wasDerivedFrom <${DERIVED}> .
      <http://example.org/z1> besluit:heeftAgenda <http://example.org/crowded> .
      <http://example.org/z2> besluit:heeftNotulen <http://example.org/crowded> .

      <http://example.org/other> a <${AGENDA}> ;
        prov:wasDerivedFrom <${DERIVED}> .
    `;
    const sharedReports = `
      @prefix sh: <http://www.w3.org/ns/shacl#> .
      @prefix dct: <http://purl.org/dc/terms/> .
      @prefix prov: <http://www.w3.org/ns/prov#> .

      <http://example.org/r1> a sh:ValidationReport ;
        dct:subject <http://example.org/elsewhere> ;
        prov:wasDerivedFrom <${DERIVED}> ;
        sh:conforms true ; prov:wasGeneratedBy <${SERVICE_URI}> .
      <http://example.org/r2> a sh:ValidationReport ;
        dct:subject <http://example.org/elsewhere> ;
        prov:wasDerivedFrom <${DERIVED}> ;
        sh:conforms true ; prov:wasGeneratedBy <${SERVICE_URI}> .
    `;
    queryHandler.current = runOnStore(
      rdf.dataset(new Parser().parse(crowded)),
      { [REPORTS_GRAPH]: rdf.dataset(new Parser().parse(sharedReports)) },
    );

    const resources = await getUnvalidatedResourcesBySubjects(
      ['http://example.org/crowded', 'http://example.org/other'],
      REPORTS_GRAPH,
    );

    expect(resources.map((r) => r.uri)).toEqual([
      'http://example.org/crowded',
      'http://example.org/other',
    ]);
  });

  test('puts the given subjects in one VALUES clause', async () => {
    useStore();

    await getUnvalidatedResourcesBySubjects(
      ['http://example.org/agenda', 'http://example.org/notulen'],
      REPORTS_GRAPH,
    );

    // One query, listing only the subjects it was given. Batching them is what
    // keeps this clause from growing too large for the triplestore.
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(
      /VALUES \?resource \{\s*<http:\/\/example\.org\/agenda> <http:\/\/example\.org\/notulen>\s*\}/,
    );
  });

  test('leaves out a subject that does not exist', async () => {
    useStore();

    const resources = await getUnvalidatedResourcesBySubjects(
      ['http://example.org/nowhere'],
      REPORTS_GRAPH,
    );

    expect(resources).toEqual([]);
  });

  test('offers a report of the same source for reuse', async () => {
    useStore();

    const resources = await getUnvalidatedResourcesBySubjects(
      ['http://example.org/agenda'],
      REPORTS_GRAPH,
    );

    // The reported resource above shares the publication.
    expect(resources[0].reusableReport).toEqual({
      uri: 'http://example.org/report',
      conforms: true,
      fetchFailed: false,
    });
  });
});
