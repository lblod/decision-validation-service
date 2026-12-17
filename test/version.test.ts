import { afterEach, describe, expect, test, vi } from 'vitest';
import { PACKAGE_VERSION } from '../lib/version';

/*
 * lib/version.ts reads SERVICE_TAG when it loads, so it is re-imported per test
 * with the variable set. The package version is read from package.json, so a
 * forgotten version bump makes the check fail.
 */
describe('SERVICE_TAG', () => {
  afterEach(() => {
    delete process.env.SERVICE_TAG;
    vi.resetModules();
  });

  test('defaults to the package version', async () => {
    const { SERVICE_TAG } = await import('../lib/version');
    expect(SERVICE_TAG).toBe(PACKAGE_VERSION);
  });

  test('accepts the package version', async () => {
    process.env.SERVICE_TAG = PACKAGE_VERSION;

    const { SERVICE_TAG } = await import('../lib/version');
    expect(SERVICE_TAG).toBe(PACKAGE_VERSION);
  });

  test('refuses a tag that is not the package version', async () => {
    process.env.SERVICE_TAG = 'not-the-version';

    await expect(import('../lib/version')).rejects.toThrow(
      `SERVICE_TAG "not-the-version" does not match the package version "${PACKAGE_VERSION}"`,
    );
  });

  test('is part of SERVICE_URI', async () => {
    const { SERVICE_URI } = await import('../lib/env');
    expect(SERVICE_URI).toBe(
      `http://mu.semte.ch/services/decision-validation-service/${PACKAGE_VERSION}`,
    );
  });

  test('leaves SERVICE_URI to the environment when it is set', async () => {
    process.env.SERVICE_URI = 'http://example.org/service';

    const { SERVICE_URI } = await import('../lib/env');
    expect(SERVICE_URI).toBe('http://example.org/service');

    delete process.env.SERVICE_URI;
  });
});
