import rdf from 'rdf-ext';
import { Parser } from 'n3';
import { beforeAll, describe, expect, test } from 'vitest';
import { getResourceInfo } from '../lib/resource';
import { queryHandler } from './mu-stub';
import { runOnStore } from './store';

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

# No type, no relation, no derivation
<http://example.org/unknown> a <http://xmlns.com/foaf/0.1/Document> .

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
    expect(info.type).toBe('Besluitenlijst');
  });

  test('returns no type when neither a known type nor a known relation exists', async () => {
    const info = await getResourceInfo('http://example.org/unknown');
    expect(info.type).toBeUndefined();
  });

  test('returns the type but no derivedFrom when prov:wasDerivedFrom is missing', async () => {
    const info = await getResourceInfo('http://example.org/noderived');
    expect(info).toEqual({ type: 'Notulen' });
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
