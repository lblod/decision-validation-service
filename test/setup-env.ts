/*
 * The service reads its config once, when lib/env.ts is loaded, so the values
 * used by tests must be in place before any module under test is imported.
 * vitest.config.ts lists this file in setupFiles, which runs first.
 */
process.env.VALIDATION_BATCH_SIZE = '5';
// Small, so a few subjects exercise more than one lookup batch.
process.env.SUBJECT_LOOKUP_BATCH_SIZE = '2';
process.env.FETCH_MAX_ATTEMPTS = '2';
process.env.FETCH_RETRY_INTERVAL_MS = '0';
process.env.FETCH_TIMEOUT_MS = '1000';
process.env.CRON_PATTERN = '0 * * * *';
process.env.LOG_LEVEL = 'debug';
// The build check refuses a tag that is not the package version; this is it.
process.env.SERVICE_TAG = '0.0.1';
