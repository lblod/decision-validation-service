import {
  FETCH_MAX_ATTEMPTS,
  FETCH_RETRY_INTERVAL_MS,
  VALIDATION_BATCH_SIZE,
} from './env';
import { REPORTS_GRAPH, storeReport } from './reports';
import { findReportForSource, getUnvalidatedResources } from './resource';
import type { ReusableReport, ResourceInfo } from './resource';
import {
  buildFetchFailureReport,
  fetchPublicationWithRetry,
  validateDocumentType,
} from './validation';
import type { ValidationReport } from './validation';
import type { Bindings } from '@comunica/types';
import { debug, error, formatDuration } from './log.js';
import type { DocumentType } from './resource';

export type ResourceToValidate = {
  uri: string;
  info: ResourceInfo;
  // A report for the same source written for another resource, if any.
  reusableReport?: ReusableReport;
};

export type ValidationOutcome =
  | { uri: string; outcome: 'validated'; report: ValidationReport }
  | { uri: string; outcome: 'fetch-failed'; report: ValidationReport }
  | { uri: string; outcome: 'reused' }
  | { uri: string; outcome: 'failed'; error: unknown };

/* Times how long generating a report takes: fetching the publication,
   retrying the fetch, and validating it. Storing the report is not part of it,
   since the duration is written with the report and is therefore not known
   until the store has been prepared. performance.now() is monotonic, unlike
   Date.now(), so a clock adjustment cannot make the duration negative.
   param:
   - generate: the work to time
   returns:
   - the work's result and its duration in milliseconds
*/
async function timeReportGeneration<T>(
  generate: () => Promise<T>,
): Promise<{ result: T; durationMs: number }> {
  const start = performance.now();
  const result = await generate();
  return { result, durationMs: performance.now() - start };
}

// Downloads and parses a publication, retrying a failed fetch as configured.
function fetchWithConfiguredRetries(url: string): Promise<Bindings[]> {
  return fetchPublicationWithRetry(url, {
    maxAttempts: FETCH_MAX_ATTEMPTS,
    intervalMs: FETCH_RETRY_INTERVAL_MS,
  });
}

/* Validates one of the listed resources.
   - The batch query only lists resources with a known document type, so a
     resource without one is a bug in the listing: it throws rather than
     silently validating nothing.
   - When another resource already has a report for the same publication, that
     report is reused: nothing is fetched or validated, and the resource gets a
     small report pointing at it. The lookup covers both an earlier batch and
     a resource validated earlier in this same batch.
   - Otherwise the publication is fetched with retries; a fetch that keeps
     failing still gets a report, stating the fetch failed.
   - Any other error (validation, storing) is thrown, so the batch can report
     it; the resource is left without a report and a later run tries again.
   param:
   - resource: the resource to validate
   - validatedSources: the publications validated in this run; when the
     resource's source is in it, that source's report is read from the store
     and reused instead of fetching and validating the publication again
   returns:
   - the outcome and how long generating the report took (fetch and validate),
     in milliseconds; undefined for a reused report, which generates nothing
*/
async function validateResource(
  resource: ResourceToValidate,
  validatedSources: Set<string>,
): Promise<{ outcome: ValidationOutcome; durationMs?: number }> {
  const { uri, info } = resource;

  if (!info.type) {
    throw new Error(
      `Resource ${uri} was listed for validation without a known document type.`,
    );
  }

  // A report known from the listing, or one for a source validated earlier in
  // this run, is reused; both describe the same publication.
  const reusableReport =
    resource.reusableReport ??
    (validatedSources.has(info.derivedFrom)
      ? await findReportForSource(info.derivedFrom, REPORTS_GRAPH)
      : undefined);

  if (reusableReport) {
    return reuseReport(uri, info, reusableReport);
  }

  const { result: validated, durationMs } = await timeReportGeneration(() =>
    fetchAndValidate(info),
  );
  const { report, fetchFailed } = validated;

  // Every outcome is stored the same way; a fetch-failure report carries the
  // error, so it is written with conforms false and marked as a failed fetch.
  // The generation time is stored with the report.
  await storeReport(report, {
    subject: uri,
    source: info.derivedFrom,
    conforms: report.errors.length === 0,
    fetchFailed,
    durationMs,
  });

  // Later resources sharing this publication reuse its report from the store
  // instead of fetching and validating it again within the same batch.
  validatedSources.add(info.derivedFrom);

  const outcome: ValidationOutcome = {
    uri,
    outcome: fetchFailed ? 'fetch-failed' : 'validated',
    report,
  };
  return { outcome, durationMs };
}

/* Writes a resource's report by reusing one produced for the same publication.
   The reused report holds the result and the JSON; this one points at it, so
   the resource counts as validated without fetching or validating again. It
   carries the reused report's conforms and fetch-failure flag, since those
   describe this resource's publication too.
   param:
   - uri: the resource
   - info: its type and prov:wasDerivedFrom URL
   - reused: the report to point at
   returns:
   - the outcome, with no duration since nothing was generated
*/
async function reuseReport(
  uri: string,
  info: ResourceInfo,
  reused: { uri: string; conforms: boolean; fetchFailed: boolean },
): Promise<{ outcome: ValidationOutcome; durationMs?: number }> {
  await storeReport(undefined, {
    subject: uri,
    source: info.derivedFrom,
    conforms: reused.conforms,
    fetchFailed: reused.fetchFailed,
    reusesReport: reused.uri,
  });
  return { outcome: { uri, outcome: 'reused' } };
}

/* Fetches the publication and validates it, or builds a report saying the
   fetch failed. A validation error is thrown: the resource is left without a
   report, so a later run tries again.
   param:
   - info: the resource's type and prov:wasDerivedFrom URL
   returns:
   - the report and whether it is a fetch-failure report
*/
async function fetchAndValidate(
  info: ResourceInfo,
): Promise<{ report: ValidationReport; fetchFailed: boolean }> {
  let document: Bindings[];
  try {
    document = await fetchWithConfiguredRetries(info.derivedFrom);
  } catch (error) {
    return {
      report: buildFetchFailureReport(info.derivedFrom, error),
      fetchFailed: true,
    };
  }
  const report = await validateDocumentType(
    document,
    info.type as DocumentType,
  );
  return { report, fetchFailed: false };
}

// Logs a resource whose validation or storage failed.
function logFailure(uri: string, cause: unknown): void {
  error(
    `Validation of ${uri} failed:`,
    cause instanceof Error ? cause.stack : cause,
  );
}

/* Validates up to VALIDATION_BATCH_SIZE resources that have no report yet, one
   after another: the publications are fetched from the vendors' sites, so they
   are never fetched concurrently. The outcome of every resource is logged; a
   resource whose validation or storage failed is left without a report, so the
   next run picks it up again.
*/
export async function validateBatch(): Promise<void> {
  debug(
    `looking for up to ${VALIDATION_BATCH_SIZE} resource(s) without a report`,
  );
  const resources = await getUnvalidatedResources(
    REPORTS_GRAPH,
    VALIDATION_BATCH_SIZE,
  );

  if (resources.length === 0) {
    debug('no resources without a report, nothing to do');
    return;
  }
  debug(`validating ${resources.length} resource(s)`);

  // Counted rather than collected: a report holds the parsed publication, and
  // keeping one per resource would hold the whole batch in memory.
  const counts = { validated: 0, fetchFailed: 0, reused: 0, failed: 0 };
  // The publications validated in this run. Only their URLs are kept, so a
  // later resource sharing one can reuse its report from the store rather than
  // fetching and validating the publication again.
  const validatedSources = new Set<string>();

  // sequentially validate each resource, trying not to overload vendors
  for (let index = 0; index < resources.length; index++) {
    const resource = resources[index];
    debug(`[${index + 1}/${resources.length}] ${resource.uri}`);
    let outcome: ValidationOutcome;
    let durationMs: number | undefined;
    try {
      const validated = await validateResource(resource, validatedSources);
      outcome = validated.outcome;
      durationMs = validated.durationMs;
    } catch (e) {
      outcome = { uri: resource.uri, outcome: 'failed', error: e };
    }
    if (outcome.outcome === 'validated') {
      counts.validated++;
    } else if (outcome.outcome === 'fetch-failed') {
      counts.fetchFailed++;
    } else if (outcome.outcome === 'reused') {
      counts.reused++;
    } else {
      counts.failed++;
      logFailure(outcome.uri, outcome.error);
    }
    // A failed resource has no report duration: its work was aborted, so only
    // the memory line applies.
    const duration =
      durationMs === undefined
        ? ''
        : `, report in ${formatDuration(durationMs)}`;
    debug(
      `[${index + 1}/${resources.length}] ${resource.uri}: ${outcome.outcome}${duration}, ` +
        memoryMb(),
    );
  }

  debug(
    `Validated ${resources.length} resource(s): ` +
      `${counts.validated} validated, ${counts.fetchFailed} fetch failed, ` +
      `${counts.reused} reused, ${counts.failed} failed.`,
  );
}

// Memory in MB, for the debug line after each resource. heapUsed is the JS
// heap; external/rss catch memory the heap does not account for, such as the
// buffers and native structures a parsed publication may use.
function memoryMb(): string {
  const { heapUsed, external, rss } = process.memoryUsage();
  const mb = (bytes: number) => Math.round(bytes / 1e6);
  return `heapUsed ${mb(heapUsed)}MB, external ${mb(external)}MB, rss ${mb(rss)}MB`;
}
