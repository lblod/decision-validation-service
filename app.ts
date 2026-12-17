// see https://github.com/mu-semtech/mu-javascript-template for more info

import bodyParser from 'body-parser';
import { app, errorHandler } from 'mu';
import { CronJob } from 'cron';
import {
  CRON_PATTERN,
  FETCH_MAX_ATTEMPTS,
  FETCH_RETRY_INTERVAL_MS,
  FETCH_TIMEOUT_MS,
  RUN_ON_START,
  STORE_ON_VALIDATE,
  VALIDATION_BATCH_SIZE,
} from './lib/env';
import { validateBatch, validateDeltaSubjects } from './lib/batch';
import { readDeltaSubjects } from './lib/delta';
import { PendingSubjects } from './lib/pending';
import { storeReport } from './lib/reports';
import { getResourceInfo } from './lib/resource';
import { ValidationScheduler } from './lib/scheduler';
import { debug, error, formatDuration } from './lib/log';
import {
  fetchPublicationWithRetry,
  validateDocumentType,
} from './lib/validation';

// The subjects that arrived in a delta and still have to be checked. A subject
// stays here until a run has tried it, so a run in progress does not lose the
// deltas that arrive while it works: its run reads them from here right away,
// and a queued run (or the next cron) picks up anything left.
const pending = new PendingSubjects();

/* A run first checks the subjects the deltas named, then validates a normal
   batch. That order holds whatever asked for the run: a cron tick picks up the
   subjects of a delta it skipped, so they are never left for a later run. A
   store failure while reading them puts them back, so the next run tries them
   again.
*/
async function runValidation(): Promise<void> {
  const subjects = pending.take();
  try {
    await validateDeltaSubjects(subjects);
  } catch (e) {
    pending.add(subjects);
    error(
      'Checking the delta subjects failed:',
      e instanceof Error ? e.stack : e,
    );
  }
  await validateBatch();
}

const scheduler = new ValidationScheduler(runValidation);

/* The cron that validates every resource that has no report yet, one batch
   per tick. A tick that fires while a run is in progress is skipped. */
const job = CronJob.from({
  cronTime: CRON_PATTERN,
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
   endpoint: it returns the minimized result (what gets stored) and, unless
   STORE_ON_VALIDATE is set, does not store it.
   The resource's type (or, if it has no known type, the relation pointing to
   it) decides which shape it is validated against. The publication is fetched
   from the resource's prov:wasDerivedFrom URL.
   Query parameters:
   - uri: the resource to validate
   - includeResult: return { res, minimizedResult } instead of the minimized result;
     res is the full result, which repeats every subject with its nested values
     and runs into megabytes for a large publication
   - includeShapes: also return the SHACL report (as a Turtle string), in res
   - includeExamples: keep the per-property example HTML, in res
   includeShapes and includeExamples only affect res, so either one also
   returns the full result.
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
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    const includeShapes = req.query.includeShapes === 'true';
    const includeExamples = req.query.includeExamples === 'true';
    const includeResult =
      req.query.includeResult === 'true' || includeShapes || includeExamples;
    const report = await validateDocumentType(document, info.type, {
      includeShapes,
      includeExamples,
      fetchTimeoutMs: FETCH_TIMEOUT_MS,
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
        conforms: report.minimizedResult.errors.length === 0,
        durationMs,
      });
    }

    // The resource's lookup query is part of generating the report here, so it
    // is timed from before getResourceInfo.
    debug(`report for ${uri} generated in ${formatDuration(durationMs)}`);

    return res.send(includeResult ? report : report.minimizedResult);
  } catch (e) {
    error(`Validation of ${uri} failed:`, e instanceof Error ? e.stack : e);
    return next(e);
  }
});

/* Records the subjects a delta inserted and triggers a validation run. The run
   checks those subjects before it looks for every resource without a report.
   A subject that arrives during a run is added to the set: if that run has not
   read the set yet, it picks the subject up; otherwise the run queued after it
   does.
   Deleted subjects are only counted: a subject a delta deleted is gone from the
   store, so the lookup would find nothing for it. It is left out rather than
   looked up, so a large delete delta costs no queries. */
app.post('/delta', bodyParser.json({ limit: '50mb' }), function (req, res) {
  const { inserts, deletes } = readDeltaSubjects(req.body);
  pending.add(inserts);
  debug(
    `delta: ${inserts.length} inserted and ${deletes.length} deleted subject(s), ` +
      `${pending.size} waiting to be checked`,
  );
  scheduler.requestFromDelta();
  return res.status(200).send();
});

app.use(errorHandler);

console.log(
  `Validating up to ${VALIDATION_BATCH_SIZE} resource(s) every run, ` +
    `cron "${CRON_PATTERN}", fetching a publication up to ` +
    `${FETCH_MAX_ATTEMPTS} time(s) with ${FETCH_RETRY_INTERVAL_MS}ms between attempts ` +
    `and a ${FETCH_TIMEOUT_MS}ms timeout ` +
    '(set LOG_LEVEL=debug for progress).',
);

// Exposed for tests and debugging.
export { job, scheduler };
