import { describe, expect, test, vi } from 'vitest';
import type { ValidationReport } from '../lib/validation';
import type { ResourceToValidate } from '../lib/batch';

/*
 * validateBatch reads the config and the store itself, so the modules it reads
 * through are mocked: the store returns the resources under test, and the
 * reports module records what is written (and fails on demand).
 */
const getUnvalidatedResources = vi.fn();
const getUnvalidatedResourcesBySubjects = vi.fn();
const findReportForSource = vi.fn();
const fetchPublicationWithRetry = vi.fn();
const validateDocumentType = vi.fn();
const storeReport = vi.fn();

vi.mock('../lib/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/resource')>()),
  getUnvalidatedResources: (...args: unknown[]) =>
    getUnvalidatedResources(...args),
  getUnvalidatedResourcesBySubjects: (...args: unknown[]) =>
    getUnvalidatedResourcesBySubjects(...args),
  findReportForSource: (...args: unknown[]) => findReportForSource(...args),
}));
vi.mock('../lib/validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/validation')>()),
  fetchPublicationWithRetry: (...args: unknown[]) =>
    fetchPublicationWithRetry(...args),
  validateDocumentType: (...args: unknown[]) => validateDocumentType(...args),
}));
vi.mock('../lib/reports', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/reports')>()),
  storeReport: (...args: unknown[]) => storeReport(...args),
}));

const { validateBatch, validateDeltaSubjects } = await import('../lib/batch');

const OK_REPORT: ValidationReport = {
  res: { classes: [], maturity: 'Niveau 0' as never },
  minimizedResult: {
    documentType: 'Agenda',
    maturity: 'Niveau 0',
    shapes: {},
    constraints: {},
    valid: [],
    errors: [],
  },
};

function resource(
  uri: string,
  type: ResourceToValidate['info']['type'] = 'Agenda',
): ResourceToValidate {
  return { uri, info: { type, derivedFrom: `${uri}/publication.html` } };
}

// A resource whose document type could not be inferred.
function untypedResource(uri: string): ResourceToValidate {
  return { uri, info: { derivedFrom: `${uri}/publication.html` } };
}

/* The tests run with LOG_LEVEL=debug (test/setup-env.ts) so the debug lines
   are produced and the summary can be checked. */
const log = await import('../lib/log');

function setUp(resources: ResourceToValidate[]) {
  getUnvalidatedResources.mockResolvedValue(resources);
  // By default a delta's subjects are all validatable.
  getUnvalidatedResourcesBySubjects.mockImplementation(
    async (subjects: string[]) => subjects.map((uri) => resource(uri)),
  );
  findReportForSource.mockResolvedValue(undefined);
  fetchPublicationWithRetry.mockResolvedValue([]);
  validateDocumentType.mockResolvedValue(OK_REPORT);
  storeReport.mockImplementation(async () => ({
    id: 'report-id',
    uri: 'http://data.lblod.info/id/reports/report-id',
  }));
  vi.spyOn(log, 'debug').mockImplementation(() => undefined);
  vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  vi.spyOn(log, 'error').mockImplementation(() => undefined);
}

// The summary validateBatch logs once every run.
function summary(): string {
  return vi.mocked(log.debug).mock.calls.at(-1)?.[0] as string;
}

// The per-resource line logged after each resource is processed.
function resourceLine(): string {
  return vi.mocked(log.debug).mock.calls.at(-2)?.[0] as string;
}

describe('validateBatch', () => {
  test('lists the configured batch size of resources and validates them', async () => {
    setUp([resource('http://example.org/a')]);

    await validateBatch();

    // The batch size and graph are the configured ones (test/setup-env.ts).
    expect(getUnvalidatedResources).toHaveBeenCalledWith(
      'http://mu.semte.ch/graphs/validation-reports',
      5,
    );
    expect(storeReport).toHaveBeenCalledWith(OK_REPORT, {
      subject: 'http://example.org/a',
      source: 'http://example.org/a/publication.html',
      conforms: true,
      durationMs: expect.any(Number),
      fetchFailed: false,
    });
    expect(summary()).toContain('1 resource(s): 1 validated');
  });

  test('stores a report with errors in its minimized result as not conforming', async () => {
    setUp([resource('http://example.org/a')]);
    const failing: ValidationReport = {
      ...OK_REPORT,
      minimizedResult: {
        ...OK_REPORT.minimizedResult,
        errors: [
          { message: 'Waarde niet gevonden', url: '#validationBlock-1' },
        ],
      },
    };
    validateDocumentType.mockResolvedValue(failing);

    await validateBatch();

    expect(storeReport).toHaveBeenCalledWith(
      failing,
      expect.objectContaining({ conforms: false }),
    );
  });

  test('reports how long generating the report took', async () => {
    setUp([resource('http://example.org/a')]);

    await validateBatch();

    // The duration covers fetch, validate and store; its exact value is not
    // asserted.
    expect(resourceLine()).toMatch(
      /^\[1\/1\] http:\/\/example\.org\/a: validated, report in \d+m?s/,
    );
  });

  test('fetches with the configured retry settings', async () => {
    setUp([resource('http://example.org/a')]);

    await validateBatch();

    expect(fetchPublicationWithRetry).toHaveBeenCalledWith(
      'http://example.org/a/publication.html',
      { maxAttempts: 2, intervalMs: 0, timeoutMs: 1000 },
    );
  });

  test('fails a resource the listing returned without a document type', async () => {
    // The batch query never lists such a resource; if it does, the tables and
    // the query disagree and the resource must not be silently validated.
    setUp([untypedResource('http://example.org/a')]);

    await validateBatch();

    expect(storeReport).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      'Validation of http://example.org/a failed:',
      expect.stringContaining('without a known document type'),
    );
    expect(summary()).toContain(
      '1 resource(s): 0 validated, 0 fetch failed, 0 reused, 1 failed',
    );
  });

  test('writes a fetch-failure report when the fetch keeps failing', async () => {
    setUp([resource('http://example.org/a')]);
    fetchPublicationWithRetry.mockRejectedValue(new Error('ECONNREFUSED'));

    await validateBatch();

    // Stored like any other report, but non-conforming and marked as such.
    expect(storeReport).toHaveBeenCalledTimes(1);
    expect(storeReport).toHaveBeenCalledWith(expect.anything(), {
      subject: 'http://example.org/a',
      source: 'http://example.org/a/publication.html',
      conforms: false,
      durationMs: expect.any(Number),
      fetchFailed: true,
    });
    expect(summary()).toContain('1 resource(s): 0 validated, 1 fetch failed');

    // The stored report states the fetch failed; no publication was parsed, so
    // it carries no SHACL report.
    const report = storeReport.mock.calls[0][0] as ValidationReport;
    expect(report.res.shaclReport).toBeUndefined();
    // What is stored: the minimized result, with the failure as its only error.
    expect(report.minimizedResult).toEqual({
      documentType: 'Agenda',
      maturity: null,
      shapes: {},
      constraints: {},
      valid: [],
      errors: [{ message: 'Failed to fetch the publication: ECONNREFUSED' }],
    });
    expect(validateDocumentType).not.toHaveBeenCalled();
  });

  test('does not store anything when validation itself fails', async () => {
    setUp([resource('http://example.org/a')]);
    validateDocumentType.mockRejectedValue(new Error('shape broken'));

    await validateBatch();

    // No report, so the next run tries again.
    expect(storeReport).not.toHaveBeenCalled();
    expect(summary()).toContain(
      '1 resource(s): 0 validated, 0 fetch failed, 0 reused, 1 failed',
    );
    expect(log.error).toHaveBeenCalledWith(
      'Validation of http://example.org/a failed:',
      expect.stringContaining('shape broken'),
    );
    // No report was generated, so there is no duration to report.
    expect(resourceLine()).not.toContain('report in');
  });

  test('takes a timed-out fetch as a failed fetch and writes a fetch-failure report', async () => {
    setUp([resource('http://example.org/a')]);
    fetchPublicationWithRetry.mockRejectedValue(
      new Error('The operation was aborted due to timeout'),
    );

    await validateBatch();

    expect(storeReport).toHaveBeenCalledWith(expect.anything(), {
      subject: 'http://example.org/a',
      source: 'http://example.org/a/publication.html',
      conforms: false,
      durationMs: expect.any(Number),
      fetchFailed: true,
    });
    const report = storeReport.mock.calls[0][0] as ValidationReport;
    expect(report.minimizedResult.errors).toEqual([
      {
        message:
          'Failed to fetch the publication: The operation was aborted due to timeout',
      },
    ]);
  });

  test('validates one resource at a time, in order', async () => {
    setUp([resource('http://example.org/a'), resource('http://example.org/b')]);
    const events: string[] = [];
    fetchPublicationWithRetry.mockImplementation(async (url: string) => {
      events.push(`start ${url}`);
      // A slow fetch must finish before the next one starts.
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${url}`);
      return [];
    });

    await validateBatch();

    expect(events).toEqual([
      'start http://example.org/a/publication.html',
      'end http://example.org/a/publication.html',
      'start http://example.org/b/publication.html',
      'end http://example.org/b/publication.html',
    ]);
  });

  test('keeps processing the other resources when one fails', async () => {
    setUp([resource('http://example.org/a'), resource('http://example.org/b')]);
    storeReport.mockImplementation(
      async (_report: ValidationReport, options: { subject: string }) => {
        if (options.subject.endsWith('/a')) throw new Error('store down');
        return {
          id: 'report-id',
          uri: 'http://data.lblod.info/id/reports/report-id',
        };
      },
    );

    await validateBatch();

    // /b was stored even though storing /a failed.
    expect(storeReport).toHaveBeenCalledWith(OK_REPORT, {
      subject: 'http://example.org/b',
      source: 'http://example.org/b/publication.html',
      conforms: true,
      durationMs: expect.any(Number),
      fetchFailed: false,
    });
    expect(summary()).toContain(
      '2 resource(s): 1 validated, 0 fetch failed, 0 reused, 1 failed',
    );
  });

  test('reuses a report for the same source instead of validating again', async () => {
    const resourceWithReuse: ResourceToValidate = {
      ...resource('http://example.org/a'),
      reusableReport: {
        uri: 'http://data.lblod.info/id/reports/original',
        conforms: false,
        fetchFailed: true,
      },
    };
    setUp([resourceWithReuse]);

    await validateBatch();

    // Nothing was fetched or validated; a pointer report was stored instead.
    expect(fetchPublicationWithRetry).not.toHaveBeenCalled();
    expect(validateDocumentType).not.toHaveBeenCalled();
    expect(storeReport).toHaveBeenCalledWith(undefined, {
      subject: 'http://example.org/a',
      source: 'http://example.org/a/publication.html',
      conforms: false,
      fetchFailed: true,
      reusesReport: 'http://data.lblod.info/id/reports/original',
    });
    expect(summary()).toContain(
      '1 resource(s): 0 validated, 0 fetch failed, 1 reused, 0 failed',
    );
  });

  test('logs no duration for a reused report', async () => {
    setUp([
      {
        ...resource('http://example.org/a'),
        reusableReport: {
          uri: 'http://data.lblod.info/id/reports/original',
          conforms: true,
          fetchFailed: false,
        },
      },
    ]);

    await validateBatch();

    // Reusing a report takes a single write, so there is nothing worth timing.
    expect(resourceLine()).not.toContain('report in');
  });

  test('reuses a report generated earlier in the same batch', async () => {
    const shared = 'http://example.org/shared.html';
    setUp([
      {
        uri: 'http://example.org/a',
        info: { type: 'Agenda', derivedFrom: shared },
      },
      {
        uri: 'http://example.org/b',
        info: { type: 'Agenda', derivedFrom: shared },
      },
    ]);
    // The report the first resource writes is what the store then returns.
    findReportForSource.mockResolvedValue({
      uri: 'http://data.lblod.info/id/reports/report-id',
      conforms: true,
      fetchFailed: false,
    });

    await validateBatch();

    // The shared publication is fetched and validated once, for the first
    // resource.
    expect(fetchPublicationWithRetry).toHaveBeenCalledTimes(1);
    expect(validateDocumentType).toHaveBeenCalledTimes(1);

    // The second resource reuses the report of the first, read from the store.
    expect(findReportForSource).toHaveBeenCalledWith(
      shared,
      expect.any(String),
    );
    expect(storeReport).toHaveBeenCalledTimes(2);
    expect(storeReport).toHaveBeenLastCalledWith(undefined, {
      subject: 'http://example.org/b',
      source: shared,
      conforms: true,
      fetchFailed: false,
      reusesReport: 'http://data.lblod.info/id/reports/report-id',
    });
    expect(summary()).toContain(
      '2 resource(s): 1 validated, 0 fetch failed, 1 reused, 0 failed',
    );
  });

  test('consults the store for a source only once it was validated', async () => {
    const shared = 'http://example.org/shared.html';
    setUp([
      {
        uri: 'http://example.org/a',
        info: { type: 'Agenda', derivedFrom: shared },
      },
      {
        uri: 'http://example.org/b',
        info: { type: 'Agenda', derivedFrom: shared },
      },
    ]);

    await validateBatch();

    // The store has nothing for the source, so the first resource fetched and
    // validated; the store is only consulted for the second, which shares it.
    expect(findReportForSource).toHaveBeenCalledTimes(1);
  });

  test('prefers the report offered by the listing over an in-batch one', async () => {
    // Both describe the same publication; the listing's report is the stored
    // result it already knew about, and it is used as is.
    const shared = 'http://example.org/shared.html';
    const listedReuse = {
      uri: 'http://data.lblod.info/id/reports/from-listing',
      conforms: true,
      fetchFailed: false,
    };
    setUp([
      {
        uri: 'http://example.org/a',
        info: { type: 'Agenda', derivedFrom: shared },
      },
      {
        uri: 'http://example.org/b',
        info: { type: 'Agenda', derivedFrom: shared },
        reusableReport: listedReuse,
      },
    ]);

    await validateBatch();

    // The listing's report is used as is, without asking the store again.
    expect(findReportForSource).not.toHaveBeenCalled();
    expect(storeReport).toHaveBeenLastCalledWith(undefined, {
      subject: 'http://example.org/b',
      source: shared,
      conforms: true,
      fetchFailed: false,
      reusesReport: 'http://data.lblod.info/id/reports/from-listing',
    });
  });
});

describe('validateDeltaSubjects', () => {
  test('validates the subjects the delta named', async () => {
    setUp([]);

    await validateDeltaSubjects([
      'http://example.org/a',
      'http://example.org/b',
    ]);

    // One store lookup for all subjects, not one per subject.
    expect(getUnvalidatedResourcesBySubjects).toHaveBeenCalledWith(
      ['http://example.org/a', 'http://example.org/b'],
      'http://mu.semte.ch/graphs/validation-reports',
    );
    expect(storeReport).toHaveBeenCalledTimes(2);
    expect(storeReport).toHaveBeenCalledWith(OK_REPORT, {
      subject: 'http://example.org/a',
      source: 'http://example.org/a/publication.html',
      conforms: true,
      durationMs: expect.any(Number),
      fetchFailed: false,
    });
  });

  test('does nothing without subjects', async () => {
    setUp([]);

    await validateDeltaSubjects([]);

    expect(getUnvalidatedResourcesBySubjects).not.toHaveBeenCalled();
  });

  test('skips a subject the store does not list', async () => {
    setUp([]);
    // The subject listing leaves out what needs no report: no
    // prov:wasDerivedFrom, or already reported.
    getUnvalidatedResourcesBySubjects.mockResolvedValue([]);

    await validateDeltaSubjects(['http://example.org/reported']);

    expect(storeReport).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('skips a subject without a known type instead of failing it', async () => {
    setUp([]);
    // As the subject listing returns it: derived, but without a known type.
    getUnvalidatedResourcesBySubjects.mockResolvedValue([
      untypedResource('http://example.org/untyped'),
    ]);

    await validateDeltaSubjects(['http://example.org/untyped']);

    // A delta names whatever it touches; a resource without a type is not ours
    // to validate yet, which is not an error.
    expect(storeReport).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(summary()).toContain('no resources to validate, nothing to do');
  });

  test('does not list every resource without a report itself', async () => {
    setUp([]);

    await validateDeltaSubjects(['http://example.org/a']);

    // The normal listing is the batch's, not the delta check's.
    expect(getUnvalidatedResources).not.toHaveBeenCalled();
  });

  test('looks the subjects up in batches of the configured size', async () => {
    setUp([]);
    // test/setup-env.ts sets the lookup batch size to 2.
    const subjects = [
      'http://example.org/1',
      'http://example.org/2',
      'http://example.org/3',
      'http://example.org/4',
      'http://example.org/5',
    ];

    await validateDeltaSubjects(subjects);

    // One VALUES clause per batch, never one holding every URI at once.
    expect(getUnvalidatedResourcesBySubjects).toHaveBeenCalledTimes(3);
    expect(
      getUnvalidatedResourcesBySubjects.mock.calls.map((c) => c[0]),
    ).toEqual([
      ['http://example.org/1', 'http://example.org/2'],
      ['http://example.org/3', 'http://example.org/4'],
      ['http://example.org/5'],
    ]);
  });

  test('validates the subjects of every lookup batch', async () => {
    setUp([]);

    await validateDeltaSubjects([
      'http://example.org/1',
      'http://example.org/2',
      'http://example.org/3',
    ]);

    expect(storeReport).toHaveBeenCalledTimes(3);
  });
});
