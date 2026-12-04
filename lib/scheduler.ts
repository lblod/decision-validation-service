/* Runs the validation at most once at a time.
   - A cron tick that arrives while a run is in progress is ignored: the run
     in progress already looks for everything without a report, and the next
     tick will pick up whatever it did not reach.
   - A delta that arrives while a run is in progress schedules one more run
     after it. Deltas arriving during that queued run coalesce into it.
*/
export class ValidationScheduler {
  private running: Promise<void> | null = null;
  private queued = false;

  constructor(private readonly validate: () => Promise<void>) {}

  /* Requests a run on behalf of a delta. */
  requestFromDelta(): void {
    if (this.running) {
      this.queued = true;
      return;
    }
    this.start();
  }

  /* Requests a run on behalf of the cron: skipped while one is in progress. */
  requestFromCron(): void {
    if (this.running) {
      console.log('Validation still in progress, waiting for the next tick.');
      return;
    }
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
    } catch (error) {
      console.error(
        'Validation run failed:',
        error instanceof Error ? error.stack : error,
      );
    } finally {
      this.running = null;
      if (this.queued) {
        this.queued = false;
        this.start();
      }
    }
  }
}
