function readInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${raw}".`);
  }
  return value;
}

// How many resources the cron validates per tick.
export const VALIDATION_BATCH_SIZE = readInt('VALIDATION_BATCH_SIZE', 100, 1);

// How many of a delta's subjects are looked up per query. A delta can carry a
// large set of URIs, and putting all of them in one VALUES clause can make the
// query too large for the triplestore.
export const SUBJECT_LOOKUP_BATCH_SIZE = readInt(
  'SUBJECT_LOOKUP_BATCH_SIZE',
  20,
  1,
);

// How often the cron looks for resources without a report.
export const VALIDATION_CRON = process.env.VALIDATION_CRON ?? '*/5 * * * *';

// How often fetching a publication is attempted before giving up.
export const FETCH_MAX_ATTEMPTS = readInt('FETCH_MAX_ATTEMPTS', 3, 1);

// How long to wait between two fetch attempts.
export const FETCH_RETRY_INTERVAL_MS = readInt(
  'FETCH_RETRY_INTERVAL_MS',
  10_000,
  0,
);

// The service's own URI, written as prov:wasGeneratedBy on every report it
// creates. A resource only counts as validated when it has a report from this
// service, so reports from elsewhere do not block validation.
export const SERVICE_URI =
  process.env.SERVICE_URI ??
  'http://data.lblod.info/id/services/decision-validation';

// Whether to run a batch once on start, in addition to the cron. Useful to
// catch up immediately after a deploy instead of waiting for the next tick.
export const RUN_ON_START = process.env.RUN_ON_START === 'true';

// Whether the /validate endpoint stores the report it returns. Off by
// default: the endpoint is for debugging and the cron/delta runs write the
// reports. A stored report counts as "already validated", so enable this only
// when seeding reports on purpose.
export const STORE_ON_VALIDATE = process.env.STORE_ON_VALIDATE === 'true';
