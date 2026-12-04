import rdf from 'rdf-ext';
import { Parser } from 'n3';
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { queryHandler } from './mu-stub';
import { runOnStore } from './store';

// The service reads through @lblod/mu-auth-sudo; answer it from the in-memory
// store instead of a real endpoint.
vi.mock('@lblod/mu-auth-sudo', () => ({
  querySudo: (q: string) => queryHandler.current(q),
}));

const { getResourceInfo } = await import('../lib/resource');

const NS = 'https://data.vlaanderen.be/id/concept/BesluitDocumentType/';
const AGENDA = `${NS}13fefad6-a9d6-4025-83b5-e4cbee3a8965`;
const BESLUITENLIJST = `${NS}3fa67785-ffdc-4b30-8880-2b99d97b4dee`;
const NOTULEN = `${NS}8e791b27-7600-4577-b24e-c7c29e0eb773`;
const BESLUIT = 'http://data.vlaanderen.be/ns/besluit#';

const RESOURCE = 'http://example.org/resource';
const OTHER = 'http://example.org/other';
const DERIVED = 'http://example.org/publication.html';

const ttl = `
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix besluit: <${BESLUIT}> .
@prefix prov: <http://www.w3.org/ns/prov#> .

# Typed agenda, also related by a zitting
<${RESOURCE}> a <${AGENDA}> ;
  prov:wasDerivedFrom <${DERIVED}> .
<http://example.org/zitting> besluit:heeftAgenda <${RESOURCE}> .

# No type, only an incoming heeftNotulen relation, and derived
<${OTHER}> prov:wasDerivedFrom <${DERIVED}> .
<http://example.org/zitting> besluit:heeftNotulen <${OTHER}> .

# Typed besluitenlijst but related via heeftNotulen: type must win
<http://example.org/both> a <${BESLUITENLIJST}> ;
  prov:wasDerivedFrom <${DERIVED}> .
<http://example.org/zitting> besluit:heeftNotulen <http://example.org/both> .

# Derived but with no known type and no known relation
<http://example.org/unknown> a <http://xmlns.com/foaf/0.1/Document> ;
  prov:wasDerivedFrom <${DERIVED}> .

# Notulen type with no derivedFrom
<http://example.org/noderived> a <${NOTULEN}> .
`;

describe('getResourceInfo', () => {
  beforeAll(() => {
    queryHandler.current = runOnStore(rdf.dataset(new Parser().parse(ttl)));
  });

  test('infers the type from rdf:type and reads prov:wasDerivedFrom', async () => {
    expect(await getResourceInfo(RESOURCE)).toEqual({
      type: 'Agenda',
      derivedFrom: DERIVED,
    });
  });

  test('falls back to the incoming relation when there is no known type', async () => {
    expect(await getResourceInfo(OTHER)).toEqual({
      type: 'Notulen',
      derivedFrom: DERIVED,
    });
  });

  test('prefers the type over a conflicting relation', async () => {
    const info = await getResourceInfo('http://example.org/both');
    expect(info?.type).toBe('Besluitenlijst');
  });

  test('returns no type when neither a known type nor a known relation exists', async () => {
    expect(await getResourceInfo('http://example.org/unknown')).toEqual({
      derivedFrom: DERIVED,
    });
  });

  test('treats a resource without prov:wasDerivedFrom as nonexistent', async () => {
    expect(
      await getResourceInfo('http://example.org/noderived'),
    ).toBeUndefined();
  });

  test('treats an unknown resource the same as one without prov:wasDerivedFrom', async () => {
    const missing = await getResourceInfo('http://example.org/nope');
    const underived = await getResourceInfo('http://example.org/noderived');
    expect(missing).toBeUndefined();
    expect(underived).toBeUndefined();
  });

  test('escapes the resource URI in the query instead of interpolating it raw', async () => {
    let captured = '';
    queryHandler.current = async (q: string) => {
      captured = q;
      return { results: { bindings: [] } };
    };
    await getResourceInfo('http://example.org/a?x=1&y=2');
    // The URI appears SPARQL-escaped as an IRI, not as a bare string.
    expect(captured).toContain('<http://example.org/a?x=1&y=2>');
  });
});
