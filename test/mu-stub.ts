/*
 * Test stub for the `mu` module, which the mu-javascript-template provides at
 * runtime and which isn't an npm package tests can resolve. The escape helpers
 * are copied from helpers/mu/sparql.js in mu-javascript-template.
 *
 * `query` is wired to a store that tests fill (see test/store.ts).
 */

export function sparqlEscapeString(value: string) {
  return '"""' + value.replace(/[\\"]/g, (match) => '\\' + match) + '"""';
}

export function sparqlEscapeUri(value: string) {
  return '<' + value.replace(/[\\"<>]/g, (match) => '\\' + match) + '>';
}

export function sparqlEscapeDateTime(value: Date) {
  return (
    '"' +
    value.toISOString().replace(/[\\"<>]/g, (match) => '\\' + match) +
    '"^^<http://www.w3.org/2001/XMLSchema#dateTime>'
  );
}

export function sparqlEscapeBool(value: boolean) {
  return `"${value}"^^<http://www.w3.org/2001/XMLSchema#boolean>`;
}

type SparqlResponse = {
  results: {
    bindings: Record<string, { type: string; value: string }>[];
  };
};

// Set by tests before requiring the code under test.
export const queryHandler: { current: (q: string) => Promise<SparqlResponse> } =
  {
    current: async () => ({ results: { bindings: [] } }),
  };

export async function query(q: string): Promise<SparqlResponse> {
  return queryHandler.current(q);
}

export function errorHandler(
  err: { status?: number; message?: string },
  _req: unknown,
  res: { status: (code: number) => { send: (body: unknown) => void } },
  _next: unknown,
) {
  res.status(err.status || 500).send({ message: err.message });
}
