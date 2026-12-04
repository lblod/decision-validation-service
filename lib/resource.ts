import { query, sparqlEscapeUri } from 'mu';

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
  derivedFrom?: string;
};

/* Looks up a resource's type and the URL it was derived from.
   param:
   - resourceUri: the resource to look up
   returns:
   - the inferred document type (type first, then incoming relation) and the
     prov:wasDerivedFrom URL, when present in the store
*/
export async function getResourceInfo(
  resourceUri: string,
): Promise<ResourceInfo> {
  const safeUri = sparqlEscapeUri(resourceUri);
  const safeTypes = Object.keys(TYPES_BY_URI).map(sparqlEscapeUri).join(', ');
  const safeRelations = Object.keys(TYPES_BY_RELATION)
    .map(sparqlEscapeUri)
    .join(', ');

  const result = await query(`
    SELECT ?type ?relation ?derivedFrom
    WHERE {
      OPTIONAL { ${safeUri} a ?type . FILTER(?type IN (${safeTypes})) }
      OPTIONAL { ?x ?relation ${safeUri} . FILTER(?relation IN (${safeRelations})) }
      OPTIONAL { ${safeUri} <http://www.w3.org/ns/prov#wasDerivedFrom> ?derivedFrom . }
    }
  `);

  const bindings = result.results.bindings;
  const info: ResourceInfo = {};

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

  const derivedBinding = bindings.find((b) => b.derivedFrom);
  if (derivedBinding) {
    info.derivedFrom = derivedBinding.derivedFrom.value;
  }

  return info;
}
