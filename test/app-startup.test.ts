import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * app.ts wires the cron, the startup run and the routes. It is imported with
 * its collaborators mocked so the effects are visible: the scheduler records
 * every request, the batch records what it validates, and CronJob.from is
 * stubbed so no timer starts.
 */
const requests: string[] = [];
const validated: string[][] = [];
const posts = new Map<string, (req: any, res: any) => unknown>();
// Work queued behind the run in progress, run by the scheduler after it.
const queued: (() => void)[] = [];

vi.mock('mu', () => ({
  app: {
    get: () => undefined,
    post: (path: string, ...rest: unknown[]) => {
      posts.set(path, rest.at(-1) as (req: any, res: any) => unknown);
    },
    use: () => undefined,
  },
  errorHandler: () => undefined,
}));

vi.mock('cron', () => ({
  CronJob: { from: () => ({}) },
}));

vi.mock('../lib/batch', () => ({
  validateBatch: async () => {
    validated.push(['batch']);
  },
  validateDeltaSubjects: async (subjects: string[]) => {
    validated.push(subjects);
  },
}));

/* A scheduler that holds its runs open until the test releases them, so a
   delta can be sent while a run is in progress. The real one is tested in
   scheduler.test.ts; here only the order of the work app.ts hands it matters. */
const gates: (() => void)[] = [];
vi.mock('../lib/scheduler', () => ({
  ValidationScheduler: class {
    private running = false;
    constructor(private readonly validate: () => Promise<void>) {}
    get isRunning() {
      return this.running;
    }
    requestFromCron() {
      requests.push('cron');
      this.schedule();
    }
    requestFromDelta() {
      requests.push('delta');
      this.schedule();
    }
    private schedule() {
      if (this.running) {
        queued.push(() => this.shift());
      } else {
        this.shift();
      }
    }
    private shift() {
      this.running = true;
      new Promise<void>((resolve) => gates.push(resolve))
        .then(() => this.validate())
        .finally(() => {
          this.running = false;
          queued.shift()?.();
        });
    }
    async waitForIdle() {
      while (this.running || queued.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  },
}));

vi.mock('../lib/reports', () => ({ storeReport: async () => null }));
vi.mock('../lib/resource', () => ({ getResourceInfo: async () => undefined }));
vi.mock('../lib/validation', () => ({
  fetchPublicationWithRetry: async () => [],
  validateDocumentType: async () => ({
    res: {},
    minimizedResult: { errors: [] },
  }),
}));

// A delta change with one inserted subject.
function delta(subject: string) {
  return [
    {
      inserts: [
        {
          subject: { type: 'uri', value: subject },
          predicate: { type: 'uri', value: 'http://example.org/p' },
          object: { type: 'uri', value: 'http://example.org/o' },
        },
      ],
      deletes: [],
    },
  ];
}

// A delta change with one deleted subject and no insert.
function deleteDelta(subject: string) {
  return [
    {
      inserts: [],
      deletes: [
        {
          subject: { type: 'uri', value: subject },
          predicate: { type: 'uri', value: 'http://example.org/p' },
          object: { type: 'uri', value: 'http://example.org/o' },
        },
      ],
    },
  ];
}

// A delta change with one inserted and one deleted subject.
function insertAndDelete(inserted: string, deleted: string) {
  return [
    {
      inserts: [
        {
          subject: { type: 'uri', value: inserted },
          predicate: { type: 'uri', value: 'http://example.org/p' },
          object: { type: 'uri', value: 'http://example.org/o' },
        },
      ],
      deletes: [
        {
          subject: { type: 'uri', value: deleted },
          predicate: { type: 'uri', value: 'http://example.org/p' },
          object: { type: 'uri', value: 'http://example.org/o' },
        },
      ],
    },
  ];
}

// The runs' delta checks, flattened: what was handed to validateDeltaSubjects.
function checkedSubjects(): string[] {
  return validated.filter((entry) => entry[0] !== 'batch').flat();
}

// Lets the run that is waiting start validating.
async function releaseRun() {
  const release = gates.shift();
  release!();
  // Let the validate() call and the resulting lines settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function fakeResponse() {
  return { status: vi.fn(() => ({ send: vi.fn() })) };
}

describe('app startup', () => {
  afterEach(() => {
    requests.length = 0;
    validated.length = 0;
    gates.length = 0;
    queued.length = 0;
    posts.clear();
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

  test('a run checks the delta subjects before the normal batch', async () => {
    await import('../app');
    posts.get('/delta')!(
      { body: delta('http://example.org/a') },
      fakeResponse(),
    );

    await releaseRun();

    expect(validated).toEqual([['http://example.org/a'], ['batch']]);
  });

  test('does not check a deleted subject, only the inserted one', async () => {
    await import('../app');

    posts.get('/delta')!(
      {
        body: insertAndDelete(
          'http://example.org/inserted',
          'http://example.org/deleted',
        ),
      },
      fakeResponse(),
    );
    await releaseRun();

    // A deleted subject is gone from the store, so the lookup would find
    // nothing for it; it is only counted in the log line.
    expect(checkedSubjects()).toEqual(['http://example.org/inserted']);
    expect(validated).toContainEqual(['batch']);
  });

  test('still runs the batch for a delete-only delta', async () => {
    await import('../app');

    posts.get('/delta')!(
      { body: deleteDelta('http://example.org/deleted') },
      fakeResponse(),
    );
    await releaseRun();

    expect(checkedSubjects()).toEqual([]);
    expect(validated).toEqual([[], ['batch']]);
    expect(requests).toContain('delta');
  });

  test('answers a delta with 200', async () => {
    await import('../app');
    const res = fakeResponse();

    posts.get('/delta')!({ body: delta('http://example.org/a') }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(requests).toContain('delta');
  });

  test('a subject arriving during a run is checked by the run after it', async () => {
    await import('../app');
    const { scheduler } = await import('../app');

    // A run is in progress and has already taken its subjects.
    posts.get('/delta')!(
      { body: delta('http://example.org/a') },
      fakeResponse(),
    );
    await releaseRun();
    expect(validated).toEqual([['http://example.org/a'], ['batch']]);

    // The next run (here: a cron tick) is waiting; the subject arrives while
    // it waits.
    scheduler.requestFromCron();
    posts.get('/delta')!(
      { body: delta('http://example.org/b') },
      fakeResponse(),
    );
    await releaseRun();

    // The delta's own run would find nothing new, but the waiting run takes
    // 'b': waiting to start is not in progress.
    expect(validated).toEqual([
      ['http://example.org/a'],
      ['batch'],
      ['http://example.org/b'],
      ['batch'],
    ]);
  });

  test('put back the subjects when reading them fails', async () => {
    const batch = await import('../lib/batch');
    const validateDeltaSubjects = vi
      .spyOn(batch, 'validateDeltaSubjects')
      .mockRejectedValueOnce(new Error('store down'));
    await import('../app');
    const { scheduler } = await import('../app');

    posts.get('/delta')!(
      { body: delta('http://example.org/a') },
      fakeResponse(),
    );
    await releaseRun();
    expect(validated).toEqual([['batch']]);

    // The failing read did not lose the subject: the next run tries it again.
    scheduler.requestFromCron();
    await releaseRun();

    expect(validateDeltaSubjects.mock.calls[1][0]).toEqual([
      'http://example.org/a',
    ]);
    expect(validated).toEqual([['batch'], ['http://example.org/a'], ['batch']]);
    validateDeltaSubjects.mockRestore();
  });
});
