import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * LOG_LEVEL is read when lib/log.ts is loaded, so each case re-imports it with
 * a fresh module registry after setting the variable.
 */
async function loadLog(level: string | undefined) {
  vi.resetModules();
  if (level === undefined) {
    delete process.env.LOG_LEVEL;
  } else {
    process.env.LOG_LEVEL = level;
  }
  return import('../lib/log');
}

describe('log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.env.LOG_LEVEL = 'debug';
  });

  test('logs progress when LOG_LEVEL is debug', async () => {
    const log = await loadLog('debug');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    log.debug('a step');

    expect(spy).toHaveBeenCalledWith('[debug]', 'a step');
  });

  test('stays quiet when LOG_LEVEL is not debug', async () => {
    const log = await loadLog('info');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    log.debug('a step');

    expect(spy).not.toHaveBeenCalled();
  });

  test('stays quiet when LOG_LEVEL is unset', async () => {
    const log = await loadLog(undefined);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    log.debug('a step');

    expect(spy).not.toHaveBeenCalled();
  });

  test('always logs warnings and errors', async () => {
    const log = await loadLog('info');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    log.warn('careful');
    log.error('broken');

    expect(warn).toHaveBeenCalledWith('[warn]', 'careful');
    expect(error).toHaveBeenCalledWith('[error]', 'broken');
  });
});
