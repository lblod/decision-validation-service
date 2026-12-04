# decision-validation-service

Validates a decision publication against the SHACL profile of its document type, and returns a report in the same shape the frontend validation tool consumes.

## How it works

Given a resource URI, the service:

1. Infers the document type (`Agenda`, `Besluitenlijst` or `Notulen`) from the triplestore, preferring the resource's `rdf:type` and falling back to an incoming `besluit:heeftAgenda` / `besluit:heeftBesluitenlijst` / `besluit:heeftNotulen` relation.
2. Reads the resource's `prov:wasDerivedFrom`, which points at the published RDFa.
3. Fetches and validates that RDFa against the shape matching the type, using [`@lblod/lib-decision-validation`](https://www.npmjs.com/package/@lblod/lib-decision-validation).
4. Returns `{ res, errors }`: the raw `ValidatedPublication` (`res`) plus the flattened `errors` list, exactly as the frontend builds it.

Type inference:

| Type | `rdf:type` | Relation |
|------|-----------|----------|
| Notulen | `.../BesluitDocumentType/8e791b27-7600-4577-b24e-c7c29e0eb773` | `besluit:heeftNotulen` |
| Besluitenlijst | `.../BesluitDocumentType/3fa67785-ffdc-4b30-8880-2b99d97b4dee` | `besluit:heeftBesluitenlijst` |
| Agenda | `.../BesluitDocumentType/13fefad6-a9d6-4025-83b5-e4cbee3a8965` | `besluit:heeftAgenda` |

## Endpoints

### `GET /status`

Returns `{ "status": "ok" }`.

### `GET /validate?uri=<resource-uri>`

Validates the publication the resource was derived from, and stores the
resulting report in the triplestore (see [Stored reports](#stored-reports)).

- `uri` (required): the resource to validate, URL-encoded.

Responses:

- `200` with `{ res, errors }` when the resource has a `prov:wasDerivedFrom` and a known type (or relation). The response shape is unchanged; storing the report is a side effect.
- `400` when `uri` is missing.
- `404` when the resource is not ours to validate: it does not exist, or it has no `prov:wasDerivedFrom`. A missing `prov:wasDerivedFrom` is treated as nonexistent.
- `422` when the resource has a `prov:wasDerivedFrom` but no known document type and no incoming relation.
- `500` when fetching or validating the publication fails, or when the report cannot be stored. Nothing is returned as `200` unless its report was written.

Example:

```bash
curl -G 'http://localhost:8082/validate' \
  --data-urlencode 'uri=https://lblod.zottegem.be/LBLODWeb/Home/Overzicht/<id>/GetPublication/?filename=Agenda_....html'
```

## Stored reports

Every successful validation writes one resource to the reports graph:

```turtle
<http://data.lblod.info/id/reports/<uuid>> a sh:ValidationReport ;
  mu:uuid "<uuid>" ;
  dct:subject <resource-that-was-validated> ;
  sh:conforms true^^xsd:boolean ;
  dct:created "2026-12-04T10:20:30.000Z"^^xsd:dateTime ;
  ext:libDecisionValidationJSON "<json of the report>" .
```

- `dct:subject` is the `uri` that was passed to `/validate`.
- `sh:conforms` is `true` when the flattened `errors` list is empty.
- `ext:libDecisionValidationJSON` holds the same `{ res, errors }` object the
  endpoint returns. The report's `res.shaclReport` is an RDF dataset, so it is
  stored as its Turtle serialisation rather than the dataset's internal JSON
  form. The JSON is written with `sparqlEscapeString`.

The graph defaults to `http://mu.semte.ch/graphs/validation-reports` and can
be overridden with the `REPORTS_GRAPH` environment variable. Reads (resource
type/`prov:wasDerivedFrom`) and the report write both go through
`@lblod/mu-auth-sudo`.

## Tests

The tests run offline: the triplestore is replaced by an in-memory RDF dataset
that answers the service's real SPARQL, and the validation library's network
calls are mocked. The shape blueprints are read from the package.

```bash
npm test
npm run test:types   # typecheck the tests (the build tsconfig excludes them)
```

- `test/resource.test.ts`: type inference against a dataset (type first, relation fallback, neither, missing `prov:wasDerivedFrom`).
- `test/validation.test.ts`: flattening of a `ValidatedPublication` into the frontend's `errors` list.
- `test/blueprints.test.ts`: the real library resolves each document type to a shape.
- `test/reports.test.ts`: the `ext:reportJson` serialisation (SHACL dataset as Turtle, ASCII escaping) and the graph/prefixes of the stored report.

Test support lives in `test/`: `mu-stub.ts` (replaces the `mu` module) and `store.ts` (answers SPARQL over a dataset).

## Dependency overrides

`package.json` has an `overrides` block that forces patched versions of a few transitive dependencies. These are security fixes for packages we don't depend on directly; all 27 of the original `npm audit` findings traced to two upstream chains:

- **Jest** (≈25 findings): `@lblod/lib-decision-validation` → `@lblod/lib-decision-shapes` → `ts-jest` → `jest`. This project uses Vitest, so Jest is upstream build tooling only. Forcing `glob`, `minimatch` and `esbuild` clears these.
- **`uuid@9`** (1 finding): `@comunica/expression-evaluator` pins `uuid: ^9.0.0`, which cannot reach the fixed `>=11.1.1`. The override is scoped to that package — the direct `uuid` dependency is unaffected. Comunica only calls `uuid.v4()`, which is unchanged in v11.

The overrides are a temporary shim around upstream. Remove them once `@lblod/lib-decision-shapes` moves `ts-jest` to `devDependencies` and `lib-decision-validation` upgrades Comunica.

## The `lru-cache` pin

`lru-cache@5.1.1` is a direct dependency on purpose, and must not be removed. The
`semtech/mu-javascript-template` image overrides the top-level `lru-cache` with
5.1.1. Comunica's `@comunica/actor-context-preprocess-query-source-identify`
(a dependency of the validation library) requires `^10`, where `LRUCache` is a
class; v5 exposes it as a plain function, so `new LRUCache()` crashed the service
on startup with `LRUCache is not a constructor`.

Declaring the same 5.1.1 at our top level makes the existing slot match what the
template provides, so npm nests each `>=10` consumer's copy under its own
package (`…/node_modules/lru-cache`), out of reach of the template's override.
The lockfile therefore has a top-level 5.1.1 plus nested 10.4.3/11.5.4 copies.

Remove this pin once the template stops overriding `lru-cache` (i.e. when the
Node 24 template ships a Comunica-compatible `lru-cache` at the top level).

## Patched dependency: `@lblod/mu-auth-sudo`

`patches/@lblod+mu-auth-sudo+1.1.0.patch` removes one line from the library:

```js
headers.append('Content-Length', formData.toString().length.toString());
```

`mu-auth-sudo` set `Content-Length` manually on its SPARQL POST. When the request
is dispatched by undici 8 (pulled in through Comunica's http actor), undici
rejects it with `InvalidArgumentError: invalid content-length header`
(`UND_ERR_INVALID_ARG`), surfacing as `TypeError: fetch failed`. The header is
redundant — undici derives the correct length from the body — so removing it is
safe.

The patch is applied by `postinstall: patch-package`. Remove it, the `patches/`
file and the `postinstall` hook once `@lblod/mu-auth-sudo` no longer sets the
header itself.
