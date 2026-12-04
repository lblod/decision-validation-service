/* Logging, gated by LOG_LEVEL. Anything above "debug" (or unset) logs only
   warnings and errors; "debug" also logs the progress of a run.
   Kept here rather than in env.ts so the level is read where it is used. */
const LEVEL = (process.env.LOG_LEVEL ?? '').toLowerCase();

export function debug(...message: unknown[]): void {
  if (LEVEL === 'debug') {
    console.log('[debug]', ...message);
  }
}

export function warn(...message: unknown[]): void {
  console.warn('[warn]', ...message);
}

export function error(...message: unknown[]): void {
  console.error('[error]', ...message);
}
