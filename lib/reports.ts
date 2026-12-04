import { updateSudo } from '@lblod/mu-auth-sudo';
import { serializeRdfDataset } from '@lblod/lib-decision-validation';
import {
  sparqlEscapeBool,
  sparqlEscapeDateTime,
  sparqlEscapeString,
  sparqlEscapeUri,
} from 'mu';
import { v4 as uuid } from 'uuid';
import type { ValidationReport } from './validation';

// The graph the reports are written to. Overridable per deployment.
export const REPORTS_GRAPH =
  process.env.REPORTS_GRAPH ?? 'http://mu.semte.ch/graphs/validation-reports';

const REPORT_BASE_URI = 'http://data.lblod.info/id/reports/';

/* Serialises the report to JSON for the ext:libDecisionValidationJSON literal.
   The report's shaclReport is an rdf-ext dataset, whose own JSON form is the
   dataset's internal indexes rather than its quads, so it is replaced by the
   library's Turtle serialisation. Everything else is already plain JSON.
   param:
   - report: the { res, errors } report returned by the endpoint
   returns:
   - the report as JSON, with res.shaclReport as a Turtle string
*/
export async function reportToJson(report: ValidationReport): Promise<string> {
  const { shaclReport, ...res } = report.res;
  const serialized = shaclReport
    ? { ...res, shaclReport: await serializeRdfDataset(shaclReport) }
    : res;
  return JSON.stringify({ res: serialized, errors: report.errors });
}

export type StoredReport = {
  id: string;
  uri: string;
};

export type StoreReportOptions = {
  // The resource that was validated; written as dct:subject.
  subject: string;
  // Whether the publication conforms to the shape.
  conforms: boolean;
  // Whether the publication could not be fetched; written as ext:fetchFailed.
  // Not written when false.
  fetchFailed?: boolean;
  graph?: string;
  created?: Date;
};

/* Writes a validation report as a sh:ValidationReport to the store.
   param:
   - report: the { res, errors } report returned by the endpoint
   - options.subject: the validated resource URI (dct:subject)
   - options.conforms: whether the publication conforms to the shape
   - options.fetchFailed: true when the publication could not be fetched
   - options.graph: the graph to write to (REPORTS_GRAPH by default)
   - options.created: dct:created (now by default)
   returns:
   - the short id (a uuid) and the automated resource URI
*/
export async function storeReport(
  report: ValidationReport,
  options: StoreReportOptions,
): Promise<StoredReport> {
  const id = uuid();
  const uri = `${REPORT_BASE_URI}${id}`;
  const graph = options.graph ?? REPORTS_GRAPH;
  const created = options.created ?? new Date();
  const json = await reportToJson(report);
  // Only a fetch failure is marked as such; the predicate is left out of a
  // report of a real validation rather than written as false.
  const fetchFailed = options.fetchFailed
    ? `<http://mu.semte.ch/vocabularies/ext/fetchFailed> ${sparqlEscapeBool(true)} ;`
    : '';

  await updateSudo(`
    INSERT DATA {
      GRAPH ${sparqlEscapeUri(graph)} {
        ${sparqlEscapeUri(uri)} a <http://www.w3.org/ns/shacl#ValidationReport> ;
          <http://mu.semte.ch/vocabularies/core/uuid> ${sparqlEscapeString(id)} ;
          <http://purl.org/dc/terms/subject> ${sparqlEscapeUri(options.subject)} ;
          <http://www.w3.org/ns/shacl#conforms> ${sparqlEscapeBool(options.conforms)} ;
          ${fetchFailed}
          <http://purl.org/dc/terms/created> ${sparqlEscapeDateTime(created)} ;
          <http://mu.semte.ch/vocabularies/ext/libDecisionValidationJSON> ${sparqlEscapeString(json)} .
      }
    }
  `);

  return { id, uri };
}
