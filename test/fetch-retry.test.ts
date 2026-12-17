import { describe, expect, test, vi } from 'vitest';

/*
 * fetchPublicationWithRetry retries only the fetch. The library's fetchDocument
 * is mocked so attempts can fail on demand; setTimeout is faked so the
 * interval costs no real time.
 */
const fetchDocument = vi.fn();
vi.mock('@lblod/lib-decision-validation', () => ({
  fetchDocument: (...args: unknown[]) => fetchDocument(...(args as [string])),
  getBlueprintOfDocumentType: vi.fn(),
  getExampleOfDocumentType: vi.fn(),
  validatePublication: vi.fn(),
}));

const { fetchPublicationWithRetry } = await import('../lib/validation');

const URL = 'http://example.org/publication.html';

describe('fetchPublicationWithRetry', () => {
  test('returns the publication on the first successful attempt', async () => {
    fetchDocument.mockReset();
    fetchDocument.mockResolvedValueOnce([{ ok: true }]);

    const document = await fetchPublicationWithRetry(URL, {
      maxAttempts: 3,
      intervalMs: 10,
      timeoutMs: 60_000,
    });

    expect(document).toEqual([{ ok: true }]);
    expect(fetchDocument).toHaveBeenCalledTimes(1);
    // The library bounds the attempt itself; it is given the configured time.
    expect(fetchDocument).toHaveBeenCalledWith(URL, undefined, {
      timeout: 60_000,
    });
  });

  test('retries a failed fetch and waits the interval between attempts', async () => {
    vi.useFakeTimers();
    fetchDocument.mockReset();
    fetchDocument
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockResolvedValueOnce([{ ok: true }]);

    const pending = fetchPublicationWithRetry(URL, {
      maxAttempts: 3,
      intervalMs: 10_000,
      timeoutMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(pending).resolves.toEqual([{ ok: true }]);
    expect(fetchDocument).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  test('throws the last error once every attempt failed', async () => {
    vi.useFakeTimers();
    fetchDocument.mockReset();
    fetchDocument
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(new Error('second'))
      .mockRejectedValueOnce(new Error('third'));

    const pending = fetchPublicationWithRetry(URL, {
      maxAttempts: 3,
      intervalMs: 10_000,
      timeoutMs: 60_000,
    });
    const assertion = expect(pending).rejects.toThrow('third');
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;

    // At most 3 attempts: no fourth try.
    expect(fetchDocument).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  test('retries an attempt that timed out', async () => {
    vi.useFakeTimers();
    fetchDocument.mockReset();
    const timeoutError = new Error('The operation was aborted due to timeout', {
      cause: new Error('The operation was aborted due to timeout'),
    });
    timeoutError.name = 'TimeoutError';
    fetchDocument
      .mockRejectedValueOnce(timeoutError)
      .mockResolvedValueOnce([{ ok: true }]);

    const pending = fetchPublicationWithRetry(URL, {
      maxAttempts: 2,
      intervalMs: 1_000,
      timeoutMs: 50,
    });
    await vi.advanceTimersByTimeAsync(1_000);

    // A timeout is a failed attempt like any other, not a final answer.
    await expect(pending).resolves.toEqual([{ ok: true }]);
    expect(fetchDocument).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
