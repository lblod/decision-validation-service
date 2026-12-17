/*
 * Answers the service's SPARQL queries against an in-memory RDF dataset, so the
 * real queries in lib/resource.ts are exercised (not canned bindings).
 *
 * The service reaches the store through a single source and its queries select
 * the graph themselves (`GRAPH <...> { ... }`). A match-only source maps every
 * quad it streams to the default graph, so it cannot answer GRAPH clauses.
 * Instead the store is given one source per named graph next to the default
 * one; each `match` receives the pattern's graph and only answers its own.
 *
 * Usage:
 *   const store = rdf.dataset(new Parser().parse(turtle));
 *   queryHandler.current = runOnStore(store, { 'graph-iri': reportsDataset });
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

/* A source for one graph. Comunica identifies a bare source as a plain RDF/JS
 * source for that graph, and queries it for the patterns that mention the
 * graph; patterns over other graphs are answered by that graph's source. */
function graphSource(iri: string | undefined, data: DatasetCore) {
  return {
    match: (
      subject: Term | null | undefined,
      predicate: Term | null | undefined,
      object: Term | null | undefined,
      graph: Term | null | undefined,
    ) => {
      if (graph?.termType === 'NamedNode' && graph.value !== iri) {
        return Readable.from([]);
      }
      return Readable.from(
        data.match(
          subject as Parameters<DatasetCore['match']>[0],
          predicate as Parameters<DatasetCore['match']>[1],
          object as Parameters<DatasetCore['match']>[2],
        ),
      );
    },
  };
}

export function runOnStore(
  data: DatasetCore,
  graphs: Record<string, DatasetCore> = {},
) {
  return async (query: string) => {
    const sources = [
      graphSource(undefined, data),
      ...Object.entries(graphs).map(([iri, graph]) => graphSource(iri, graph)),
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
