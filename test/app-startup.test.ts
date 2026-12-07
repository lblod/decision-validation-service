import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * app.ts wires the cron, the startup run and the routes. It is imported with
 * its collaborators mocked so the effects are visible: the scheduler records
 * every request, and CronJob.from is stubbed so no timer starts.
 */
const requests: string[] = [];

vi.mock('mu', () => ({
  app: { get: () => undefined, post: () => undefined, use: () => undefined },
  errorHandler: () => undefined,
}));

vi.mock('cron', () => ({
  CronJob: { from: () => ({}) },
}));

vi.mock('../lib/batch', () => ({ validateBatch: async () => undefined }));

vi.mock('../lib/scheduler', () => ({
  ValidationScheduler: class {
    requestFromCron() {
      requests.push('cron');
    }
    requestFromDelta() {
      requests.push('delta');
    }
  },
}));

vi.mock('../lib/reports', () => ({ storeReport: async () => null }));
vi.mock('../lib/resource', () => ({ getResourceInfo: async () => undefined }));
vi.mock('../lib/validation', () => ({
  fetchPublicationWithRetry: async () => [],
  validateDocumentType: async () => ({ res: {}, errors: [] }),
}));

describe('app startup', () => {
  afterEach(() => {
    requests.length = 0;
    vi.resetModules();
  });

  test('runs once on start when RUN_ON_START is true', async () => {
    process.env.RUN_ON_START = 'true';

    await import('../app');

    expect(requests).toEqual(['cron']);
  });

  test('does not run on start when RUN_ON_START is unset', async () => {
    delete process.env.RUN_ON_START;

    await import('../app');

    expect(requests).toEqual([]);
  });

  test('does not run on start for any value other than true', async () => {
    process.env.RUN_ON_START = 'yes';

    await import('../app');

    expect(requests).toEqual([]);
  });
});
