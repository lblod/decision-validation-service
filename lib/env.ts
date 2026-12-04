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
