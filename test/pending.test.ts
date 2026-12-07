import { describe, expect, test } from 'vitest';
import { PendingSubjects } from '../lib/pending';

describe('PendingSubjects', () => {
  test('keeps the subjects of every arrival', () => {
    const pending = new PendingSubjects();

    pending.add(['http://example.org/a']);
    pending.add(['http://example.org/b']);

    expect(pending.take()).toEqual([
      'http://example.org/a',
      'http://example.org/b',
    ]);
  });

  test('keeps a subject arriving twice only once', () => {
    const pending = new PendingSubjects();

    pending.add(['http://example.org/a', 'http://example.org/a']);

    expect(pending.take()).toEqual(['http://example.org/a']);
  });

  test('taking empties the set', () => {
    const pending = new PendingSubjects();
    pending.add(['http://example.org/a']);

    pending.take();

    expect(pending.size).toBe(0);
    expect(pending.take()).toEqual([]);
  });

  test('subjects added after a take wait for the next take', () => {
    const pending = new PendingSubjects();
    pending.add(['http://example.org/a']);
    const taken = pending.take();

    // A subject arriving during the run that took 'a' must not be lost.
    pending.add(['http://example.org/b']);

    expect(taken).toEqual(['http://example.org/a']);
    expect(pending.take()).toEqual(['http://example.org/b']);
  });
});
