// see https://github.com/mu-semtech/mu-javascript-template for more info

import { app, errorHandler } from 'mu';
import { CronJob } from 'cron';
import {
  FETCH_MAX_ATTEMPTS,
  FETCH_RETRY_INTERVAL_MS,
  RUN_ON_START,
  STORE_ON_VALIDATE,
  VALIDATION_BATCH_SIZE,
  VALIDATION_CRON,
} from './lib/env';
import { validateBatch } from './lib/batch';
import { storeReport } from './lib/reports';
import { getResourceInfo } from './lib/resource';
import { ValidationScheduler } from './lib/scheduler';
import { debug, error, formatDuration } from './lib/log';
import {
  fetchPublicationWithRetry,
  validateDocumentType,
} from './lib/validation';

const scheduler = new ValidationScheduler(() => validateBatch());

/* The cron that validates every resource that has no report yet, one batch
   per tick. A tick that fires while a run is in progress is skipped. */
const job = CronJob.from({
  cronTime: VALIDATION_CRON,
  onTick: () => scheduler.requestFromCron(),
  start: true,
  errorHandler: (e) => error('Validation cron failed:', e),
});

// With RUN_ON_START, catch up once right away instead of waiting for the first
// tick. It goes through the scheduler like a cron tick, so a tick that happens
// to fire first makes this one a no-op rather than a second run.
if (RUN_ON_START) {
  scheduler.requestFromCron();
}

app.get('/status', function (req, res) {
  res.send({
    status: 'ok',
  });
});

/* Validates the publication a resource was derived from. This is a debug
   endpoint: it returns the report and, unless STORE_ON_VALIDATE is set, does
   not store it.
   The resource's type (or, if it has no known type, the relation pointing to
   it) decides which shape it is validated against. The publication is fetched
   from the resource's prov:wasDerivedFrom URL.
   Query parameters:
   - uri: the resource to validate
   - includeShapes: also return the SHACL report (as a Turtle string)
   - includeExamples: keep the per-property example HTML
*/
app.get('/validate', async function (req, res, next) {
  const uri = req.query.uri;

  if (!uri || typeof uri !== 'string') {
    return res.status(400).send({ message: 'Missing uri query parameter.' });
  }

  try {
    const start = performance.now();
    const info = await getResourceInfo(uri);

    if (!info) {
      return res.status(404).send({
        message: `Resource ${uri} cannot be validated: no such resource with a prov:wasDerivedFrom exists.`,
      });
    }

    if (!info.type) {
      return res.status(422).send({
        message: `Resource ${uri} cannot be validated: it has no known document type and no incoming heeftAgenda/heeftBesluitenlijst/heeftNotulen relation.`,
      });
    }

    const document = await fetchPublicationWithRetry(info.derivedFrom, {
      maxAttempts: FETCH_MAX_ATTEMPTS,
      intervalMs: FETCH_RETRY_INTERVAL_MS,
    });
    const report = await validateDocumentType(document, info.type, {
      includeShapes: req.query.includeShapes === 'true',
      includeExamples: req.query.includeExamples === 'true',
    });
    const durationMs = performance.now() - start;

    // Off by default: the report is only returned. With STORE_ON_VALIDATE the
    // report is also written, which counts as "already validated" for the
    // cron. The stored report never includes the SHACL report or the examples,
    // whatever was requested in the query. The duration stored with it covers
    // the lookup, fetch and validation, as they all happen for this resource.
    if (STORE_ON_VALIDATE) {
      await storeReport(report, {
        subject: uri,
        source: info.derivedFrom,
        conforms: report.errors.length === 0,
        durationMs,
      });
    }

    // The resource's lookup query is part of generating the report here, so it
    // is timed from before getResourceInfo.
    debug(`report for ${uri} generated in ${formatDuration(durationMs)}`);

    return res.send(report);
  } catch (e) {
    error(`Validation of ${uri} failed:`, e instanceof Error ? e.stack : e);
    return next(e);
  }
});

/* Triggers a validation run for the deltas that arrived. The delta message
   itself is ignored: the run looks for every resource without a report.
   A delta during a run schedules one run after it. */
app.post('/delta', function (req, res) {
  scheduler.requestFromDelta();
  return res.status(200).send();
});

app.use(errorHandler);

console.log(
  `Validating up to ${VALIDATION_BATCH_SIZE} resource(s) every run, ` +
    `cron "${VALIDATION_CRON}", fetching a publication up to ` +
    `${FETCH_MAX_ATTEMPTS} time(s) with ${FETCH_RETRY_INTERVAL_MS}ms between attempts ` +
    '(set LOG_LEVEL=debug for progress).',
);

// Exposed for tests and debugging.
export { job, scheduler };
