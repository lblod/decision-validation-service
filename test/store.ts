/*
 * Answers the service's SPARQL queries against an in-memory RDF dataset, so the
 * real queries in lib/resource.ts are exercised (not canned bindings).
 *
 * Usage:
 *   const store = rdf.dataset();
 *   store.addAll(rdf.dataset(rdf.parse(turtle)));
 *   queryHandler.current = runOnStore(store);
 */
import { QueryEngine } from '@comunica/query-sparql-rdfjs-lite';
import { Readable } from 'node:stream';
import type { DatasetCore, Term } from '@rdfjs/types';

function toBinding(term: Term) {
  switch (term.termType) {
    case 'NamedNode':
      return { type: 'uri', value: term.value };
    case 'BlankNode':
      return { type: 'bnode', value: term.value };
    case 'Literal':
      return {
        type: 'literal',
        value: term.value,
        ...(term.language && { 'xml:lang': term.language }),
      };
    default:
      return { type: 'uri', value: term.value };
  }
}

export function runOnStore(data: DatasetCore) {
  return async (query: string) => {
    const sources = [
      {
        match: (...args: Parameters<DatasetCore['match']>) =>
          Readable.from(data.match(...args)),
      },
    ];
    const engine = new QueryEngine();
    const bindings = await (
      await engine.queryBindings(query, { sources })
    ).toArray();
    return {
      results: {
        bindings: bindings.map((binding) =>
          Object.fromEntries(
            [...binding].map(([variable, term]) => [
              variable.value,
              toBinding(term),
            ]),
          ),
        ),
      },
    };
  };
}
