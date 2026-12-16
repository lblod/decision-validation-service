import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * The /validate endpoint returns a report and, only with STORE_ON_VALIDATE,
 * also stores it. app.ts reads env once when loaded, so each case imports it
 * with a fresh module registry after setting the variable. The route handler
 * is captured from the mocked `app.get`.
 */
const storeReport = vi.fn(async () => null);
const handlers = new Map<string, (req: any, res: any, next: any) => unknown>();

vi.mock('mu', () => ({
  app: {
    get: (path: string, handler: any) => handlers.set(path, handler),
    post: () => undefined,
    use: () => undefined,
  },
  errorHandler: () => undefined,
}));

vi.mock('cron', () => ({ CronJob: { from: () => ({}) } }));
vi.mock('../lib/batch', () => ({ validateBatch: async () => undefined }));
vi.mock('../lib/scheduler', () => ({
  ValidationScheduler: class {
    requestFromCron() {}
    requestFromDelta() {}
  },
}));
vi.mock('../lib/reports', () => ({
  storeReport: (...args: unknown[]) => storeReport(...(args as [])),
}));
vi.mock('../lib/resource', () => ({
  getResourceInfo: async () => ({
    uri: 'http://example.org/a',
    type: 'Agenda',
    derivedFrom: 'http://example.org/a/publication.html',
  }),
}));
const MINIMIZED = {
  documentType: 'Agenda',
  maturity: 'Niveau 0',
  shapes: {},
  valid: [],
  errors: [],
};
vi.mock('../lib/validation', () => ({
  fetchPublicationWithRetry: async () => [],
  validateDocumentType: async () => ({
    res: { classes: [], maturity: 'Niveau 0' },
    errors: [],
    minimizedResult: MINIMIZED,
  }),
}));

async function loadHandler() {
  handlers.clear();
  await import('../app');
  return handlers.get('/validate')!;
}

function fakeResponse() {
  const res = {
    statusCode: 200,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    send: vi.fn((body: unknown) => body),
  };
  return res;
}

const request = { query: { uri: 'http://example.org/a' } };

describe('GET /validate', () => {
  afterEach(() => {
    vi.resetModules();
    storeReport.mockClear();
    delete process.env.STORE_ON_VALIDATE;
  });

  test('returns only the minimized result, without storing it, by default', async () => {
    const handler = await loadHandler();
    const res = fakeResponse();

    await handler(request, res, vi.fn());

    expect(storeReport).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith(MINIMIZED);
  });

  test('returns the full result with includeResult=true', async () => {
    const handler = await loadHandler();
    const res = fakeResponse();

    await handler(
      { query: { ...request.query, includeResult: 'true' } },
      res,
      vi.fn(),
    );

    expect(res.send).toHaveBeenCalledWith({
      res: { classes: [], maturity: 'Niveau 0' },
      errors: [],
      minimizedResult: MINIMIZED,
    });
  });

  test.each(['includeShapes', 'includeExamples'])(
    'returns the full result with %s=true, since it only affects res',
    async (parameter) => {
      const handler = await loadHandler();
      const res = fakeResponse();

      await handler(
        { query: { ...request.query, [parameter]: 'true' } },
        res,
        vi.fn(),
      );

      expect(res.send).toHaveBeenCalledWith(
        expect.objectContaining({
          res: expect.anything(),
          minimizedResult: MINIMIZED,
        }),
      );
    },
  );

  test('stores the report when STORE_ON_VALIDATE is true', async () => {
    process.env.STORE_ON_VALIDATE = 'true';
    const handler = await loadHandler();
    const res = fakeResponse();

    await handler(request, res, vi.fn());

    expect(storeReport).toHaveBeenCalledWith(expect.anything(), {
      subject: 'http://example.org/a',
      source: 'http://example.org/a/publication.html',
      conforms: true,
      durationMs: expect.any(Number),
    });
    expect(res.send).toHaveBeenCalled();
  });

  test('does not store for any value other than true', async () => {
    process.env.STORE_ON_VALIDATE = 'yes';
    const handler = await loadHandler();

    await handler(request, fakeResponse(), vi.fn());

    expect(storeReport).not.toHaveBeenCalled();
  });

  test('logs how long generating the report took', async () => {
    const handler = await loadHandler();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await handler(request, fakeResponse(), vi.fn());

    // LOG_LEVEL=debug is set by the test setup; the lookup query is included.
    expect(logSpy).toHaveBeenCalledWith(
      '[debug]',
      expect.stringMatching(
        /^report for http:\/\/example\.org\/a generated in \d+m?s$/,
      ),
    );
    logSpy.mockRestore();
  });
});
