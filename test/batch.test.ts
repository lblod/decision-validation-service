import { describe, expect, test, vi } from 'vitest';
import type { ValidationReport } from '../lib/validation';
import type { ResourceToValidate } from '../lib/batch';

/*
 * validateBatch reads the config and the store itself, so the modules it reads
 * through are mocked: the store returns the resources under test, and the
 * reports module records what is written (and fails on demand).
 */
const getUnvalidatedResources = vi.fn();
const fetchPublicationWithRetry = vi.fn();
const validateDocumentType = vi.fn();
const storeReport = vi.fn();

vi.mock('../lib/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/resource')>()),
  getUnvalidatedResources: (...args: unknown[]) =>
    getUnvalidatedResources(...args),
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

const { validateBatch } = await import('../lib/batch');

const OK_REPORT: ValidationReport = {
  res: { classes: [], maturity: 'Niveau 0' as never },
  errors: [],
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
  fetchPublicationWithRetry.mockResolvedValue([]);
  validateDocumentType.mockResolvedValue(OK_REPORT);
  storeReport.mockResolvedValue(null);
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
      conforms: true,
      durationMs: expect.any(Number),
      fetchFailed: false,
    });
    expect(summary()).toContain('1 resource(s): 1 validated');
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
      { maxAttempts: 2, intervalMs: 0 },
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
      '1 resource(s): 0 validated, 0 fetch failed, 1 failed',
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
      conforms: false,
      durationMs: expect.any(Number),
      fetchFailed: true,
    });
    expect(summary()).toContain('1 resource(s): 0 validated, 1 fetch failed');

    // The stored report states the fetch failed; no publication was parsed, so
    // it carries no SHACL report.
    const report = storeReport.mock.calls[0][0] as ValidationReport;
    expect(report.errors).toEqual([
      {
        url: '',
        path: 'http://example.org/a/publication.html',
        messages: ['Failed to fetch the publication: ECONNREFUSED'],
      },
    ]);
    expect(report.res.shaclReport).toBeUndefined();
    expect(validateDocumentType).not.toHaveBeenCalled();
  });

  test('does not store anything when validation itself fails', async () => {
    setUp([resource('http://example.org/a')]);
    validateDocumentType.mockRejectedValue(new Error('shape broken'));

    await validateBatch();

    // No report, so the next run tries again.
    expect(storeReport).not.toHaveBeenCalled();
    expect(summary()).toContain(
      '1 resource(s): 0 validated, 0 fetch failed, 1 failed',
    );
    expect(log.error).toHaveBeenCalledWith(
      'Validation of http://example.org/a failed:',
      expect.stringContaining('shape broken'),
    );
    // No report was generated, so there is no duration to report.
    expect(resourceLine()).not.toContain('report in');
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
        return null;
      },
    );

    await validateBatch();

    // /b was stored even though storing /a failed.
    expect(storeReport).toHaveBeenCalledWith(OK_REPORT, {
      subject: 'http://example.org/b',
      conforms: true,
      durationMs: expect.any(Number),
      fetchFailed: false,
    });
    expect(summary()).toContain(
      '2 resource(s): 1 validated, 0 fetch failed, 1 failed',
    );
  });
});
