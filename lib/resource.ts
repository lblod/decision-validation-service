import { querySudo as query } from '@lblod/mu-auth-sudo';
import { sparqlEscapeUri } from 'mu';

// The three document types this service can validate. The value is the label the
// validation library (@lblod/lib-decision-validation) expects.
export type DocumentType = 'Agenda' | 'Besluitenlijst' | 'Notulen';

// rdf:type on the resource.
const TYPES_BY_URI: Record<string, DocumentType> = {
  'https://data.vlaanderen.be/id/concept/BesluitDocumentType/8e791b27-7600-4577-b24e-c7c29e0eb773':
    'Notulen',
  'https://data.vlaanderen.be/id/concept/BesluitDocumentType/3fa67785-ffdc-4b30-8880-2b99d97b4dee':
    'Besluitenlijst',
  'https://data.vlaanderen.be/id/concept/BesluitDocumentType/13fefad6-a9d6-4025-83b5-e4cbee3a8965':
    'Agenda',
};

// Incoming relation to the resource.
const TYPES_BY_RELATION: Record<string, DocumentType> = {
  'http://data.vlaanderen.be/ns/besluit#heeftNotulen': 'Notulen',
  'http://data.vlaanderen.be/ns/besluit#heeftBesluitenlijst': 'Besluitenlijst',
  'http://data.vlaanderen.be/ns/besluit#heeftAgenda': 'Agenda',
};

export type ResourceInfo = {
  type?: DocumentType;
  derivedFrom: string;
};

/* Looks up a resource's type and the URL it was derived from.
   param:
   - resourceUri: the resource to look up
   returns:
   - the inferred document type (type first, then incoming relation) and the
     prov:wasDerivedFrom URL, or undefined when the store has no such resource.
     A resource without a prov:wasDerivedFrom is indistinguishable from a
     nonexistent one: it is not something this service validates.
*/
export async function getResourceInfo(
  resourceUri: string,
): Promise<ResourceInfo | undefined> {
  const safeUri = sparqlEscapeUri(resourceUri);
  // VALUES takes a whitespace-separated list (unlike IN, which takes commas).
  const valueTypes = Object.keys(TYPES_BY_URI).map(sparqlEscapeUri).join(' ');
  const valueRelations = Object.keys(TYPES_BY_RELATION)
    .map(sparqlEscapeUri)
    .join(' ');

  const result = await query(`
    SELECT (SAMPLE(?typeBinding) AS ?type)
           (SAMPLE(?relationBinding) AS ?relation)
           (SAMPLE(?derivedFromBinding) AS ?derivedFrom)
    WHERE {
      ${safeUri} <http://www.w3.org/ns/prov#wasDerivedFrom> ?derivedFromBinding .
      OPTIONAL { ${safeUri} a ?typeBinding . VALUES ?typeBinding { ${valueTypes} } }
      OPTIONAL { ?x ?relationBinding ${safeUri} . VALUES ?relationBinding { ${valueRelations} } }
    }
  `);

  const bindings = result?.results.bindings ?? [];

  // No row means the resource is not ours: it does not exist, or it has no
  // prov:wasDerivedFrom to validate.
  const derivedBinding = bindings.find((b) => b.derivedFrom);
  if (!derivedBinding) {
    return undefined;
  }

  const info: ResourceInfo = { derivedFrom: derivedBinding.derivedFrom.value };

  // Type first, fall back to relation.
  const typeBinding = bindings.find((b) => b.type);
  if (typeBinding) {
    info.type = TYPES_BY_URI[typeBinding.type.value];
  } else {
    const relationBinding = bindings.find((b) => b.relation);
    if (relationBinding) {
      info.type = TYPES_BY_RELATION[relationBinding.relation.value];
    }
  }

  return info;
}
