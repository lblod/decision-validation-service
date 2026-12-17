import { querySudo as query } from '@lblod/mu-auth-sudo';
import { sparqlEscapeUri } from 'mu';
import { SERVICE_URI } from './env';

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

type Binding = { value: string } | undefined;

type BatchRow = {
  resource: Binding;
  type: Binding;
  relation: Binding;
  derivedFrom: Binding;
  existingReport: Binding;
  existingConforms: Binding;
  existingFetchFailed: Binding;
  // The resource's date, for ordering the batch; absent when it has none.
  created: Binding;
};

/* The document type a resource's rdf:type or incoming relation points at.
   The batch query only returns resources matched on one of these types or
   relations (the VALUES lists are built from the tables below), so a
   resource without a known type cannot appear here. If one does, the tables
   and the query disagree and there is no safe report to write: throw rather
   than skip the resource silently.
   param:
   - uri: the resource, for the error
   - type: the bound rdf:type URI, if the row has one
   - relation: the bound incoming relation URI, if the row has one
   returns:
   - the document type (type first, then relation)
   throws:
   - when neither points at a known type
*/
function inferType(
  uri: string,
  type: Binding,
  relation: Binding,
): DocumentType {
  if (type) {
    return getKnownType(uri, type, TYPES_BY_URI, 'rdf:type');
  }
  if (relation) {
    return getKnownType(uri, relation, TYPES_BY_RELATION, 'relation');
  }
  throw new Error(
    `Resource ${uri} was listed for validation but has neither a known type nor a known relation.`,
  );
}

function getKnownType(
  uri: string,
  binding: { value: string },
  types: Record<string, DocumentType>,
  kind: string,
): DocumentType {
  const found = types[binding.value];
  if (!found) {
    throw new Error(
      `Resource ${uri} was matched on ${kind} ${binding.value}, which has no document type.`,
    );
  }
  return found;
}

/* Groups query bindings by the resource they describe, dropping rows without a
   resource URI or a prov:wasDerivedFrom. A resource can have one row per
   type/relation, so each group keeps every row.
   param:
   - rows: the bindings of the batch query
   returns:
   - the rows by resource URI
*/
function groupRowsByResource(rows: BatchRow[]): Map<string, BatchRow[]> {
  const byResource = new Map<string, BatchRow[]>();
  for (const row of rows) {
    const uri = row.resource?.value;
    if (uri && row.derivedFrom?.value) {
      byResource.set(uri, [...(byResource.get(uri) ?? []), row]);
    }
  }
  return byResource;
}

/* A report for the same source, written for another resource, that this
   resource can reuse instead of fetching and validating again. */
export type ReusableReport = {
  uri: string;
  // Whether the reused report's publication conforms to its shape.
  conforms: boolean;
  // Whether the reused report was written because its fetch failed.
  fetchFailed: boolean;
};

/* Turns one resource's rows into its ResourceInfo. Like getResourceInfo, the
   type wins over a conflicting relation.
   param:
   - uri: the resource URI
   - rows: the resource's rows, at least one
   returns:
   - the resource URI with its info and, when a report for the same source was
     found, that report
*/
function toResourceInfo(
  uri: string,
  rows: BatchRow[],
): { uri: string; info: ResourceInfo; reusableReport?: ReusableReport } {
  const info: ResourceInfo = {
    derivedFrom: rows[0].derivedFrom!.value,
    type: inferType(
      uri,
      rows.find((row) => row.type)?.type,
      rows.find((row) => row.relation)?.relation,
    ),
  };
  // Several resources may share a source, so several reports may match; any of
  // them describes the same publication and the first is taken for stability.
  const row = rows.find((candidate) => candidate.existingReport);
  const reusableReport = row ? reusableReportOf(row) : undefined;
  return { uri, info, reusableReport };
}

/* The reusable report a row carries.
   param:
   - row: a row with a bound existingReport
   returns:
   - the report's URI and the result it records
*/
function reusableReportOf(row: BatchRow): ReusableReport {
  const report = row.existingReport as { value: string };
  return {
    uri: report.value,
    conforms: row.existingConforms?.value === 'true',
    fetchFailed: row.existingFetchFailed?.value === 'true',
  };
}

/* Lists resources this service validates that have no report from this
   service yet. A report written by another service does not count: only a
   report with prov:wasGeneratedBy SERVICE_URI means "already validated".
   For each resource it also looks for a report of another resource sharing the
   same prov:wasDerivedFrom, so the batch can reuse that result instead of
   fetching and validating the publication again. Any such report counts,
   including a fetch-failure one.
   The result is ordered newest date first, where the date is the document's
   dct:created or, for a resource found through a relation, its zitting's
   besluit:geplandeStart. Resources without a date come after all dated ones;
   the limit therefore drops the undated ones first. The date is not returned:
   it only orders the batch.
   param:
   - reportsGraph: the graph to look for existing reports in
   - limit: the maximum number of resources to return
   returns:
   - up to `limit` resources with their type (undefined when neither a known
     type nor a known relation exists), prov:wasDerivedFrom URL and, when one
     was found, the URI of a report for the same source to reuse
*/
export async function getUnvalidatedResources(
  reportsGraph: string,
  limit: number,
): Promise<
  { uri: string; info: ResourceInfo; reusableReport?: ReusableReport }[]
> {
  const valueTypes = Object.keys(TYPES_BY_URI).map(sparqlEscapeUri).join(' ');
  const valueRelations = Object.keys(TYPES_BY_RELATION)
    .map(sparqlEscapeUri)
    .join(' ');

  const result = await query(`
    SELECT DISTINCT ?resource ?type ?relation ?derivedFrom ?existingReport
                    ?existingConforms ?existingFetchFailed ?created
    WHERE {
      ?resource <http://www.w3.org/ns/prov#wasDerivedFrom> ?derivedFrom .
      {
        ?resource a ?type .
        VALUES ?type { ${valueTypes} }
        OPTIONAL { ?resource <http://purl.org/dc/terms/created> ?created }
      } UNION {
        ?x ?relation ?resource .
        VALUES ?relation { ${valueRelations} }
        OPTIONAL { ?x <http://data.vlaanderen.be/ns/besluit#geplandeStart> ?created }
      }
      FILTER NOT EXISTS {
        GRAPH ${sparqlEscapeUri(reportsGraph)} {
          ?report <http://purl.org/dc/terms/subject> ?resource ;
            a <http://www.w3.org/ns/shacl#ValidationReport> ;
            <http://www.w3.org/ns/prov#wasGeneratedBy> ${sparqlEscapeUri(SERVICE_URI)} .
        }
      }
      OPTIONAL {
        GRAPH ${sparqlEscapeUri(reportsGraph)} {
          ?existingReport <http://www.w3.org/ns/prov#wasDerivedFrom> ?derivedFrom ;
            a <http://www.w3.org/ns/shacl#ValidationReport> ;
            <http://www.w3.org/ns/shacl#conforms> ?existingConforms ;
            <http://www.w3.org/ns/prov#wasGeneratedBy> ${sparqlEscapeUri(SERVICE_URI)} .
          # A pointer report has no result of its own, so only a report that
          # generated one can be reused; its JSON is read when needed.
          FILTER NOT EXISTS {
            ?existingReport <http://mu.semte.ch/vocabularies/ext/reusesReport> ?reused .
          }
          OPTIONAL {
            ?existingReport <http://mu.semte.ch/vocabularies/ext/fetchFailed> ?existingFetchFailed .
          }
        }
      }
    }
    # Newest first. Unbound values sort lowest, so a resource without a date
    # ends up after all dated ones under DESC, which is what we want.
    ORDER BY DESC(?created)
    LIMIT ${Number(limit)}
  `);

  const rows = (result?.results.bindings ?? []) as unknown as BatchRow[];

  return [...groupRowsByResource(rows)].map(([uri, resourceRows]) =>
    toResourceInfo(uri, resourceRows),
  );
}

/* Reads the report this service wrote for a publication, if any. The results
   are keyed by source, so a run can ask for several publications at once.
   param:
   - sources: the publications' URLs (prov:wasDerivedFrom), at least one
   - reportsGraph: the graph to look for reports in
   returns:
   - a report per source that has one that can be reused, keyed by source
*/
async function queryReportsForSources(
  sources: string[],
  reportsGraph: string,
): Promise<Map<string, ReusableReport>> {
  const result = await query(`
    SELECT ?source ?report ?conforms ?fetchFailed
    WHERE {
      VALUES ?source { ${sources.map(sparqlEscapeUri).join(' ')} }
      GRAPH ${sparqlEscapeUri(reportsGraph)} {
        ?report <http://www.w3.org/ns/prov#wasDerivedFrom> ?source ;
          a <http://www.w3.org/ns/shacl#ValidationReport> ;
          <http://www.w3.org/ns/shacl#conforms> ?conforms ;
          <http://www.w3.org/ns/prov#wasGeneratedBy> ${sparqlEscapeUri(SERVICE_URI)} .
        # A pointer report holds no result, so only a report that generated
        # one can be reused.
        FILTER NOT EXISTS {
          ?report <http://mu.semte.ch/vocabularies/ext/reusesReport> ?reused .
        }
        OPTIONAL {
          ?report <http://mu.semte.ch/vocabularies/ext/fetchFailed> ?fetchFailed .
        }
      }
    }
  `);

  // Several resources may share a source, so several reports may match; any of
  // them describes the same publication and the first is taken for stability.
  const reports = new Map<string, ReusableReport>();
  for (const binding of result?.results.bindings ?? []) {
    const source = binding.source?.value;
    if (source && binding.report && !reports.has(source)) {
      reports.set(source, {
        uri: binding.report.value,
        conforms: binding.conforms?.value === 'true',
        fetchFailed: binding.fetchFailed?.value === 'true',
      });
    }
  }
  return reports;
}

/* Finds a report this service wrote for a publication, to reuse for another
   resource sharing that publication. The batch uses it for a source it has
   just validated in the same run, so it only reads the store rather than
   fetching and validating the publication again.
   param:
   - source: the publication's URL (prov:wasDerivedFrom)
   - reportsGraph: the graph to look for reports in
   returns:
   - the report, or undefined when the source has none that can be reused
*/
export async function findReportForSource(
  source: string,
  reportsGraph: string,
): Promise<ReusableReport | undefined> {
  const reports = await queryReportsForSources([source], reportsGraph);
  return reports.get(source);
}

/* Lists resources this service validates that have no report from this
   service yet, limited to the given resources. It is getUnvalidatedResources'
   query narrowed to those resources.
   There is no LIMIT: the result has one row per type, per incoming relation and
   per report of the same source, so a limit counted in rows would cut off
   whole resources, not just their extra rows. The list of subjects is the
   bound instead, and the caller batches it to keep the query small.
   param:
   - subjects: the resources to look at, at least one. The list becomes one
     VALUES clause, so the caller batches large lists rather than passing all
     of them here.
   - reportsGraph: the graph to look for existing reports in
   returns:
   - the same as getUnvalidatedResources, for the subjects that qualify
*/
export async function getUnvalidatedResourcesBySubjects(
  subjects: string[],
  reportsGraph: string,
): Promise<
  { uri: string; info: ResourceInfo; reusableReport?: ReusableReport }[]
> {
  const valueTypes = Object.keys(TYPES_BY_URI).map(sparqlEscapeUri).join(' ');
  const valueRelations = Object.keys(TYPES_BY_RELATION)
    .map(sparqlEscapeUri)
    .join(' ');

  const result = await query(`
    SELECT DISTINCT ?resource ?type ?relation ?derivedFrom ?existingReport
                    ?existingConforms ?existingFetchFailed
    WHERE {
      VALUES ?resource { ${subjects.map(sparqlEscapeUri).join(' ')} }
      ?resource <http://www.w3.org/ns/prov#wasDerivedFrom> ?derivedFrom .
      {
        ?resource a ?type .
        VALUES ?type { ${valueTypes} }
      } UNION {
        ?x ?relation ?resource .
        VALUES ?relation { ${valueRelations} }
      }
      FILTER NOT EXISTS {
        GRAPH ${sparqlEscapeUri(reportsGraph)} {
          ?report <http://purl.org/dc/terms/subject> ?resource ;
            a <http://www.w3.org/ns/shacl#ValidationReport> ;
            <http://www.w3.org/ns/prov#wasGeneratedBy> ${sparqlEscapeUri(SERVICE_URI)} .
        }
      }
      OPTIONAL {
        GRAPH ${sparqlEscapeUri(reportsGraph)} {
          ?existingReport <http://www.w3.org/ns/prov#wasDerivedFrom> ?derivedFrom ;
            a <http://www.w3.org/ns/shacl#ValidationReport> ;
            <http://www.w3.org/ns/shacl#conforms> ?existingConforms ;
            <http://www.w3.org/ns/prov#wasGeneratedBy> ${sparqlEscapeUri(SERVICE_URI)} .
          FILTER NOT EXISTS {
            ?existingReport <http://mu.semte.ch/vocabularies/ext/reusesReport> ?reused .
          }
          OPTIONAL {
            ?existingReport <http://mu.semte.ch/vocabularies/ext/fetchFailed> ?existingFetchFailed .
          }
        }
      }
    }
  `);

  const rows = (result?.results.bindings ?? []) as unknown as BatchRow[];

  return [...groupRowsByResource(rows)].map(([uri, resourceRows]) =>
    toResourceInfo(uri, resourceRows),
  );
}
