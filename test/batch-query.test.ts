import rdf from 'rdf-ext';
import { Parser } from 'n3';
import { describe, expect, test, vi } from 'vitest';
import { queryHandler } from './mu-stub';
import { runOnStore } from './store';

vi.mock('@lblod/mu-auth-sudo', () => ({
  querySudo: (q: string) => queryHandler.current(q),
}));

const {
  findReportForSource,
  getUnvalidatedResources,
  getUnvalidatedResourcesBySubjects,
} = await import('../lib/resource');
import { SERVICE_URI } from '../lib/env';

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

# Derived, known type, but its only report comes from another service: not
# ours, so it does not count and the resource is still in the batch.
<http://example.org/foreign-report> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Shares its publication with the reported resource above, so that report can
# be reused instead of validating the publication again.
<http://example.org/shared-source> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Shares a publication whose only report states the fetch failed.
<http://example.org/shared-failed> a <${AGENDA}> ;
  prov:wasDerivedFrom <http://example.org/broken.html> .

# Its publication has only a pointer report, which has no result to reuse, so
# it must be validated on its own.
<http://example.org/pointer-only> a <${AGENDA}> ;
  prov:wasDerivedFrom <http://example.org/pointer.html> .
`;

// A report lives in the reports graph, not with the resource data.
const reportsTtl = `
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix dct: <http://purl.org/dc/terms/> .
@prefix prov: <http://www.w3.org/ns/prov#> .
@prefix ext: <http://mu.semte.ch/vocabularies/ext/> .

<http://example.org/report> a sh:ValidationReport ;
  dct:subject <http://example.org/reported> ;
  prov:wasDerivedFrom <${DERIVED}> ;
  sh:conforms true ;
  prov:wasGeneratedBy <${SERVICE_URI}> .

<http://example.org/failed-report> a sh:ValidationReport ;
  dct:subject <http://example.org/could-not-fetch> ;
  prov:wasDerivedFrom <http://example.org/broken.html> ;
  sh:conforms false ;
  ext:fetchFailed true ;
  prov:wasGeneratedBy <${SERVICE_URI}> .

<http://example.org/pointer-report> a sh:ValidationReport ;
  dct:subject <http://example.org/pointer-owner> ;
  prov:wasDerivedFrom <http://example.org/pointer.html> ;
  sh:conforms true ;
  ext:reusesReport <http://example.org/report> ;
  prov:wasGeneratedBy <${SERVICE_URI}> .

<http://example.org/foreign-report> a sh:ValidationReport ;
  dct:subject <http://example.org/foreign-report> ;
  prov:wasDerivedFrom <${DERIVED}> ;
  prov:wasGeneratedBy <http://example.org/some-other-service> .

# A report that only points at another one: it has no result to reuse.
<http://example.org/pointer-report> a sh:ValidationReport ;
  dct:subject <http://example.org/pointer-owner> ;
  prov:wasDerivedFrom <http://example.org/pointer.html> ;
  sh:conforms true ;
  ext:reusesReport <http://example.org/report> ;
  prov:wasGeneratedBy <${SERVICE_URI}> .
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
      'http://example.org/foreign-report',
      'http://example.org/notulen',
      'http://example.org/other-subject',
      'http://example.org/pointer-only',
      'http://example.org/shared-failed',
      'http://example.org/shared-source',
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

  describe('ordering', () => {
    // Newest first: by the document's dct:created, or its zitting's
    // besluit:geplandeStart when reached through a relation.
    const datedTtl = `
@prefix besluit: <http://data.vlaanderen.be/ns/besluit#> .
@prefix dct: <http://purl.org/dc/terms/> .
@prefix prov: <http://www.w3.org/ns/prov#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://example.org/old> a <${AGENDA}> ;
  prov:wasDerivedFrom <http://example.org/1.html> ;
  dct:created "2024-01-01T10:00:00Z"^^xsd:dateTime .

<http://example.org/new> a <${AGENDA}> ;
  prov:wasDerivedFrom <http://example.org/2.html> ;
  dct:created "2025-06-01T10:00:00Z"^^xsd:dateTime .

<http://example.org/middle> a <${AGENDA}> ;
  prov:wasDerivedFrom <http://example.org/3.html> ;
  dct:created "2024-09-01T10:00:00Z"^^xsd:dateTime .

<http://example.org/by-zitting> prov:wasDerivedFrom <http://example.org/4.html> .
<http://example.org/zitting> besluit:heeftNotulen <http://example.org/by-zitting> ;
  besluit:geplandeStart "2025-01-01T10:00:00Z"^^xsd:dateTime .

<http://example.org/undated> a <${AGENDA}> ;
  prov:wasDerivedFrom <http://example.org/5.html> .
`;

    function useDatedStore() {
      queryHandler.current = runOnStore(
        rdf.dataset(new Parser().parse(datedTtl)),
      );
    }

    test('returns the newest resources first', async () => {
      useDatedStore();
      const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);

      expect(resources.map((r) => r.uri)).toEqual([
        'http://example.org/new',
        'http://example.org/by-zitting',
        'http://example.org/middle',
        'http://example.org/old',
        'http://example.org/undated',
      ]);
    });

    test('puts resources without a date after the dated ones', async () => {
      useDatedStore();
      const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);

      expect(resources.at(-1)?.uri).toBe('http://example.org/undated');
    });

    test('keeps the newest resources when the limit cuts the list', async () => {
      useDatedStore();
      const resources = await getUnvalidatedResources(REPORTS_GRAPH, 2);

      // Two rows each: the limit counts rows, so this is at most two
      // resources, but they must be the newest ones.
      expect(resources.map((r) => r.uri)).toEqual([
        'http://example.org/new',
        'http://example.org/by-zitting',
      ]);
    });

    test('the delta subjects listing keeps the order it was given', async () => {
      useDatedStore();
      const resources = await getUnvalidatedResourcesBySubjects(
        ['http://example.org/old', 'http://example.org/new'],
        REPORTS_GRAPH,
      );

      // The delta check is deliberately not sorted: the delta's own order
      // decides.
      expect(resources.map((r) => r.uri)).toEqual([
        'http://example.org/old',
        'http://example.org/new',
      ]);
    });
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

  test('ignores a report that was not generated by this service', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);
    expect(resources.map((r) => r.uri)).toContain(
      'http://example.org/foreign-report',
    );
  });

  test('offers a report of the same source for reuse', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);
    const shared = resources.find(
      (r) => r.uri === 'http://example.org/shared-source',
    );

    expect(shared?.reusableReport).toEqual({
      uri: 'http://example.org/report',
      conforms: true,
      fetchFailed: false,
    });
  });

  test('offers a fetch-failure report for reuse too', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);
    const shared = resources.find(
      (r) => r.uri === 'http://example.org/shared-failed',
    );

    expect(shared?.reusableReport).toEqual({
      uri: 'http://example.org/failed-report',
      conforms: false,
      fetchFailed: true,
    });
  });

  test('does not offer a report from another service for reuse', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);

    // The foreign report shares the source but was not generated by this
    // service, so it must not be reused.
    expect(resources.map((r) => r.reusableReport?.uri)).not.toContain(
      'http://example.org/foreign-report',
    );
  });

  test('does not offer a pointer report, which holds no result', async () => {
    useStore();
    const resources = await getUnvalidatedResources(REPORTS_GRAPH, 100);
    const pointerOnly = resources.find(
      (r) => r.uri === 'http://example.org/pointer-only',
    );

    expect(pointerOnly).toBeDefined();
    expect(pointerOnly?.reusableReport).toBeUndefined();
  });

  test('finds the report of a source it has just validated', async () => {
    useStore();
    expect(await findReportForSource(DERIVED, REPORTS_GRAPH)).toEqual({
      uri: 'http://example.org/report',
      conforms: true,
      fetchFailed: false,
    });
  });

  test('reports a fetch failure when finding a source report', async () => {
    useStore();
    expect(
      await findReportForSource(
        'http://example.org/broken.html',
        REPORTS_GRAPH,
      ),
    ).toEqual({
      uri: 'http://example.org/failed-report',
      conforms: false,
      fetchFailed: true,
    });
  });

  test('finds no report for an unknown source', async () => {
    useStore();
    expect(
      await findReportForSource(
        'http://example.org/nothing.html',
        REPORTS_GRAPH,
      ),
    ).toBeUndefined();
  });

  test('does not find a pointer report for its source', async () => {
    useStore();
    expect(
      await findReportForSource(
        'http://example.org/pointer.html',
        REPORTS_GRAPH,
      ),
    ).toBeUndefined();
  });
});
