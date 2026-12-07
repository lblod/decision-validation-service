import { warn } from './log.js';

// One term of a delta-notifier triple: `type` and `value` in the plain format,
// `@id` in the expanded one.
type DeltaTerm = { type?: string; value?: string; '@id'?: string } | undefined;

type DeltaTriple = {
  subject?: DeltaTerm;
  predicate?: DeltaTerm;
  object?: DeltaTerm;
};

/* The subject of a triple when it is a resource: a URI in the plain format or
   the expanded one. A blank node is no resource this service has a report for,
   so it is left out.
*/
function subjectUri(triple: DeltaTriple | undefined): string | undefined {
  const subject = triple?.subject;
  const uri = subject?.value ?? subject?.['@id'];
  if (
    typeof uri !== 'string' ||
    subject?.type === 'bnode' ||
    uri.startsWith('_:')
  ) {
    return undefined;
  }
  return uri;
}

/* The subjects a delta message touches: the subject of every triple of its
   inserts and its deletes, as the shacl-data-validation-service reads them.
   A change is { inserts, deletes }, each a list of triples, as delta-notifier
   sends them to the /delta routes.
   Only the shape of the message is checked; other terms are ignored, as is a
   subject that is not a resource. A message that cannot be read is logged and
   yields nothing, so the delta still triggers a run.
   param:
   - message: the request body, as sent by delta-notifier
   returns:
   - the subject URIs, one list for the inserts and one for the deletes
*/
export function readDeltaSubjects(message: unknown): {
  inserts: string[];
  deletes: string[];
} {
  const empty = { inserts: [], deletes: [] };
  if (!Array.isArray(message)) {
    warn('delta: the request body is not an array of changes, ignoring it');
    return empty;
  }

  const inserts = new Set<string>();
  const deletes = new Set<string>();
  for (const change of message) {
    for (const kind of ['inserts', 'deletes'] as const) {
      const triples = change?.[kind];
      if (!Array.isArray(triples)) {
        warn(`delta: a change has no ${kind}, ignoring it`);
        continue;
      }
      for (const triple of triples as DeltaTriple[]) {
        const uri = subjectUri(triple);
        if (uri) {
          (kind === 'inserts' ? inserts : deletes).add(uri);
        }
      }
    }
  }
  return { inserts: [...inserts], deletes: [...deletes] };
}
