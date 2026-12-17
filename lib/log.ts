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

/* Formats a duration for the log: milliseconds below a second, seconds with
   one decimal above it.
   param:
   - durationMs: the duration in milliseconds
   returns:
   - the duration as "123ms" or "12.3s"
*/
export function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}
