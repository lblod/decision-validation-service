/* Runs the validation at most once at a time.
   - A cron tick that arrives while a run is in progress is ignored: the run
     in progress already looks for everything without a report, and the next
     tick will pick up whatever it did not reach.
   - A delta that arrives while a run is in progress schedules one more run
     after it. Deltas arriving during that queued run coalesce into it.
*/
import { debug, error } from './log.js';

/* There is one run at a time, so a delta's subjects are recorded before the
   run is requested: the set lives in app.ts, which outlives every run, and the
   queued run picks them up from there. */
export class ValidationScheduler {
  private running: Promise<void> | null = null;
  private queued = false;

  constructor(private readonly validate: () => Promise<void>) {}

  /* Requests a run on behalf of a delta. */
  requestFromDelta(): void {
    if (this.running) {
      debug('delta: a run is in progress, queueing one more run after it');
      this.queued = true;
      return;
    }
    debug('delta: starting a run');
    this.start();
  }

  /* Requests a run on behalf of the cron: skipped while one is in progress. */
  requestFromCron(): void {
    if (this.running) {
      debug('cron: a run is in progress, skipping this tick');
      return;
    }
    debug('cron: starting a run');
    this.start();
  }

  /* Completes once the running run (and any run queued by a delta) is done.
     For tests and shutdown. */
  async waitForIdle(): Promise<void> {
    while (this.running) {
      await this.running;
    }
  }

  private start(): void {
    this.running = this.run();
  }

  private async run(): Promise<void> {
    try {
      await this.validate();
    } catch (e) {
      error('Validation run failed:', e instanceof Error ? e.stack : e);
    } finally {
      this.running = null;
      if (this.queued) {
        debug('starting the run queued by a delta');
        this.queued = false;
        this.start();
      } else {
        debug('run finished, no queued run');
      }
    }
  }
}
