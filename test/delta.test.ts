import { describe, expect, test, vi } from 'vitest';
import { readDeltaSubjects } from '../lib/delta';

const log = await import('../lib/log');

// A term as delta-notifier sends it: `value` in the plain format, `@id` in the
// expanded one.
type Term = { type?: string; value?: string; '@id'?: string };

type Triple = { subject: Term; predicate: Term; object: Term };

// A triple as delta-notifier sends it.
function triple(subject: string, predicate: string, object: string): Triple {
  return {
    subject: { type: 'uri', value: subject },
    predicate: { type: 'uri', value: predicate },
    object: { type: 'uri', value: object },
  };
}

// A change as delta-notifier sends it: the inserts and deletes of a delivery.
function change(inserts: Triple[], deletes: Triple[] = []) {
  return { inserts, deletes };
}

const AGENDA = 'http://example.org/agenda';
const ZITTING = 'http://example.org/zitting';
const NOTULEN = 'http://example.org/notulen';
const HAS_AGENDA = 'http://data.vlaanderen.be/ns/besluit#heeftAgenda';

describe('readDeltaSubjects', () => {
  test('lists the subjects of the inserts and the deletes', () => {
    const message = [
      change(
        [triple(ZITTING, HAS_AGENDA, AGENDA)],
        [triple(NOTULEN, 'http://example.org/p', 'http://example.org/o')],
      ),
    ];

    expect(readDeltaSubjects(message)).toEqual({
      inserts: [ZITTING],
      deletes: [NOTULEN],
    });
  });

  test('keeps a subject that appears several times only once', () => {
    const message = [
      change([
        triple(ZITTING, HAS_AGENDA, AGENDA),
        triple(ZITTING, 'http://example.org/p', 'http://example.org/o'),
      ]),
    ];

    expect(readDeltaSubjects(message).inserts).toEqual([ZITTING]);
  });

  test('ignores the other terms of a triple', () => {
    // Only the subject is a candidate for validation; the parent zitting is
    // the resource that points at the agenda, and the agenda is where it
    // points.
    const message = [change([triple(ZITTING, HAS_AGENDA, AGENDA)])];

    const { inserts } = readDeltaSubjects(message);
    expect(inserts).toEqual([ZITTING]);
    expect(inserts).not.toContain(AGENDA);
    expect(inserts).not.toContain(HAS_AGENDA);
  });

  test('collects the subjects of every change', () => {
    const message = [
      change([triple(AGENDA, 'http://example.org/p', 'http://example.org/o')]),
      change([triple(NOTULEN, 'http://example.org/p', 'http://example.org/o')]),
    ];

    expect(readDeltaSubjects(message).inserts).toEqual([AGENDA, NOTULEN]);
  });

  test('reads the expanded form with @id terms', () => {
    const message = [
      change([
        {
          subject: { '@id': AGENDA },
          predicate: { '@id': 'http://example.org/p' },
          object: { '@id': 'http://example.org/o' },
        },
      ]),
    ];

    expect(readDeltaSubjects(message).inserts).toEqual([AGENDA]);
  });

  test('skips a blank node subject, which is no resource', () => {
    // A blank node's value carries no `_:` prefix, but it is not a resource.
    const message = [
      change([
        {
          ...triple(AGENDA, 'http://example.org/p', 'http://example.org/o'),
          subject: { type: 'bnode', value: 'b0' },
        },
      ]),
    ];

    expect(readDeltaSubjects(message).inserts).toEqual([]);
  });

  test('yields nothing and warns when the body is not a change list', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    expect(readDeltaSubjects({ not: 'a delta' })).toEqual({
      inserts: [],
      deletes: [],
    });
    expect(warn).toHaveBeenCalledWith(
      'delta: the request body is not an array of changes, ignoring it',
    );
    warn.mockRestore();
  });

  test('skips a change without inserts or deletes', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    expect(readDeltaSubjects([{ inserts: 'nonsense' }])).toEqual({
      inserts: [],
      deletes: [],
    });
    expect(warn).toHaveBeenCalledWith(
      'delta: a change has no inserts, ignoring it',
    );
    warn.mockRestore();
  });
});
