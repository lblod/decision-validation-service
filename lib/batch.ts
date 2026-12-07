import {
  FETCH_MAX_ATTEMPTS,
  FETCH_RETRY_INTERVAL_MS,
  VALIDATION_BATCH_SIZE,
} from './env';
import { REPORTS_GRAPH, storeReport } from './reports';
import { getUnvalidatedResources } from './resource';
import type { ResourceInfo } from './resource';
import {
  buildFetchFailureReport,
  fetchPublicationWithRetry,
  validateDocumentType,
} from './validation';
import type { ValidationReport } from './validation';
import type { Bindings } from '@comunica/types';
import { debug, error } from './log.js';
import type { DocumentType } from './resource';

export type ResourceToValidate = {
  uri: string;
  info: ResourceInfo;
};

export type ValidationOutcome =
  | { uri: string; outcome: 'validated'; report: ValidationReport }
  | { uri: string; outcome: 'fetch-failed'; report: ValidationReport }
  | { uri: string; outcome: 'failed'; error: unknown };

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
   - The publication is fetched with retries; a fetch that keeps failing still
     gets a report, stating the fetch failed.
   - Any other error (validation, storing) is thrown, so the batch can report
     it; the resource is left without a report and a later run tries again.
*/
async function validateResource(
  resource: ResourceToValidate,
): Promise<ValidationOutcome> {
  const { uri, info } = resource;

  if (!info.type) {
    throw new Error(
      `Resource ${uri} was listed for validation without a known document type.`,
    );
  }

  const { report, fetchFailed } = await fetchAndValidate(info);

  // Every outcome is stored the same way; a fetch-failure report carries the
  // error, so it is written with conforms false and marked as a failed fetch.
  await storeReport(report, {
    subject: uri,
    conforms: report.errors.length === 0,
    fetchFailed,
  });

  return { uri, outcome: fetchFailed ? 'fetch-failed' : 'validated', report };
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
  const counts = { validated: 0, fetchFailed: 0, failed: 0 };

  // sequentially validate each resource, trying not to overload vendors
  for (let index = 0; index < resources.length; index++) {
    const resource = resources[index];
    debug(`[${index + 1}/${resources.length}] ${resource.uri}`);
    let outcome: ValidationOutcome;
    try {
      outcome = await validateResource(resource);
    } catch (e) {
      outcome = { uri: resource.uri, outcome: 'failed', error: e };
    }
    if (outcome.outcome === 'validated') {
      counts.validated++;
    } else if (outcome.outcome === 'fetch-failed') {
      counts.fetchFailed++;
    } else {
      counts.failed++;
      logFailure(outcome.uri, outcome.error);
    }
    debug(
      `[${index + 1}/${resources.length}] ${resource.uri}: ${outcome.outcome}, ` +
        memoryMb(),
    );
  }

  debug(
    `Validated ${resources.length} resource(s): ` +
      `${counts.validated} validated, ${counts.fetchFailed} fetch failed, ` +
      `${counts.failed} failed.`,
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
