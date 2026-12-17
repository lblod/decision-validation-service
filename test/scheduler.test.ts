import { describe, expect, test, vi } from 'vitest';
import { ValidationScheduler } from '../lib/scheduler';

/* A validate function whose runs are completed by the test. */
function deferredValidate() {
  const resolvers: (() => void)[] = [];
  const validate = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  return { validate, resolvers };
}

describe('ValidationScheduler', () => {
  test('starts a run on a cron tick when idle', async () => {
    const { validate, resolvers } = deferredValidate();
    const scheduler = new ValidationScheduler(validate);

    scheduler.requestFromCron();
    expect(validate).toHaveBeenCalledTimes(1);

    resolvers[0]();
    await scheduler.waitForIdle();
  });

  test('skips a cron tick while a run is in progress', async () => {
    const { validate, resolvers } = deferredValidate();
    const scheduler = new ValidationScheduler(validate);

    scheduler.requestFromCron();
    scheduler.requestFromCron();
    expect(validate).toHaveBeenCalledTimes(1);

    resolvers[0]();
    await scheduler.waitForIdle();
    // The skipped tick does not run later either.
    expect(validate).toHaveBeenCalledTimes(1);
  });

  test('queues one run after a delta that arrives during a run', async () => {
    const { validate, resolvers } = deferredValidate();
    const scheduler = new ValidationScheduler(validate);

    scheduler.requestFromCron();
    scheduler.requestFromDelta();
    expect(validate).toHaveBeenCalledTimes(1);

    resolvers[0]();
    await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(2));

    resolvers[1]();
    await scheduler.waitForIdle();
  });

  test('coalesces deltas during the queued run into a single run', async () => {
    const { validate, resolvers } = deferredValidate();
    const scheduler = new ValidationScheduler(validate);

    scheduler.requestFromCron();
    scheduler.requestFromDelta(); // queues a run
    scheduler.requestFromDelta(); // coalesces with it

    resolvers[0]();
    await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(2));

    // A delta during the queued run schedules one more run.
    scheduler.requestFromDelta();
    resolvers[1]();
    await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(3));

    resolvers[2]();
    await scheduler.waitForIdle();
    expect(validate).toHaveBeenCalledTimes(3);
  });

  test('a failed run does not block the next one', async () => {
    const validate = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(undefined);
    const scheduler = new ValidationScheduler(validate);

    scheduler.requestFromCron();
    scheduler.requestFromCron();
    await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(1));

    scheduler.requestFromDelta();
    await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(2));
    await scheduler.waitForIdle();
  });
});
