# decision-validation-service

Validates a decision publication against the SHACL profile of its document type, and returns a report in the same shape the frontend validation tool consumes.

## How it works

Given a resource URI, the service:

1. Infers the document type (`Agenda`, `Besluitenlijst` or `Notulen`) from the triplestore, preferring the resource's `rdf:type` and falling back to an incoming `besluit:heeftAgenda` / `besluit:heeftBesluitenlijst` / `besluit:heeftNotulen` relation.
2. Reads the resource's `prov:wasDerivedFrom`, which points at the published RDFa.
3. Fetches and validates that RDFa against the shape matching the type, using [`@lblod/lib-decision-validation`](https://www.npmjs.com/package/@lblod/lib-decision-validation).
4. Returns `{ res, errors }`: the raw `ValidatedPublication` (`res`) plus the flattened `errors` list, exactly as the frontend builds it.

Type inference:

| Type           | `rdf:type`                                                     | Relation                      |
| -------------- | -------------------------------------------------------------- | ----------------------------- |
| Notulen        | `.../BesluitDocumentType/8e791b27-7600-4577-b24e-c7c29e0eb773` | `besluit:heeftNotulen`        |
| Besluitenlijst | `.../BesluitDocumentType/3fa67785-ffdc-4b30-8880-2b99d97b4dee` | `besluit:heeftBesluitenlijst` |
| Agenda         | `.../BesluitDocumentType/13fefad6-a9d6-4025-83b5-e4cbee3a8965` | `besluit:heeftAgenda`         |

## What gets validated, and when

Besides the debug endpoint below, the service validates resources on its own:

- **On a cron** (`VALIDATION_CRON`), it validates every resource that has a
  `prov:wasDerivedFrom`, a known document type or a known relation, and no
  report in the reports graph yet. It handles at most `VALIDATION_BATCH_SIZE`
  resources per run.
- **On a delta** (`POST /delta`), it runs the same batch immediately. The
  delta message itself is ignored: it looks for every resource without a
  report, not just the ones in the delta.
- **On start** (`RUN_ON_START=true`), it runs one batch as soon as the service
  starts, instead of waiting for the first cron tick. It goes through the same
  path as a tick, so it never runs alongside a tick that already started.

The batch query looks for resources with `prov:wasDerivedFrom` and a known
type or relation that lack a report **from this service**. Every report the
service writes carries `prov:wasGeneratedBy` with `SERVICE_URI`, and only such
reports count as "already validated": a report written by another service in
the same graph does not exclude a resource. Resources without
`prov:wasDerivedFrom` are not included: there is nothing to fetch for them.
Every listed resource therefore has a known type; a listed resource without
one is a bug in the listing and fails that resource's validation with an
error, rather than being silently skipped.

#### Reusing a report for the same publication

Several resources can share one `prov:wasDerivedFrom` source: a zitting's
Agenda, Besluit and Notulen may all be derived from the same PDF. When a
resource's source already has a report from this service, the batch does not
fetch and validate that publication again. It writes a **pointer report** for
the resource instead:

```turtle
<http://data.lblod.info/id/reports/<uuid>> a sh:ValidationReport ;
  mu:uuid "<uuid>" ;
  dct:subject <resource-sharing-the-source> ;
  prov:wasDerivedFrom <the-shared-publication> ;
  prov:wasGeneratedBy <SERVICE_URI> ;
  sh:conforms false ;
  ext:fetchFailed true ;   # carried over when the reused report failed to fetch
  ext:reusesReport <the-report-that-holds-the-result> ;
  dct:created "2026-12-04T10:20:30.000Z"^^xsd:dateTime .
```

The pointer carries the reused report's `sh:conforms` and fetch-failure flag,
because those describe the shared publication, but it has **no**
`ext:libDecisionValidationJSON`, `sh:sourceShape` or `ext:validationDurationMs`
of its own. To read the result, follow `ext:reusesReport`. A fetch-failure
report is reused too, so a transient fetch problem is not retried for every
resource sharing the publication; `ext:fetchFailed` is only written on such a
pointer (the example above), and left out for a conforming reuse.

A pointer is never reused in turn, since it holds no result.

> **Note:** reuse within one batch is covered too. The batch keeps only the
> **URLs** of the publications it validated in that run, not their reports. The
> first resource of a source listed in a batch fetches and validates the
> publication; each later resource sharing it in the same batch gets a pointer
> report, with the report to point at read back from the store. A report
> offered by the listing (from an earlier run) is preferred over reading the
> store again; both describe the same publication.

Only one run happens at a time:

- A cron tick that fires during a run is skipped; the next tick will pick up
  what the current run did not reach.
- A delta that arrives during a run schedules one more run after it; deltas
  during that queued run coalesce into it.

> **Warning: the cron and delta runs validate each resource once, and never again.**
>
> Nothing is ever deleted or replaced. The batch query structurally cannot see
> a resource that already has a report, so a resource is validated by the cron
> and delta runs exactly once. As a result, a new publication for an already
> validated resource is never picked up automatically. By default the debug
> `/validate` endpoint re-validates without storing, so it does not add a
> report; with `STORE_ON_VALIDATE=true` it does store one, which freezes the
> resource just like a cron run.
>
> A fetch failure also freezes that resource for the cron and delta runs: its
> fetch-failure report counts as its report. The fetch retries
> (`FETCH_MAX_ATTEMPTS`) only run within that single attempt. A publication
> that is temporarily unreachable, or not published yet when the resource is
> first seen, is not retried by a later run, because the cron and delta runs
> never revisit a resource that has a report. Such a publication keeps its
> fetch-failure report until its report is deleted, after which the next run
> fetches it again.

> **Warning: resources without a known type are never validated, and a changed type is never re-checked.**
>
> The batch only includes resources that already have a known document type or
> a known incoming relation; resources with only a `prov:wasDerivedFrom` are
> excluded, because they cannot be checked against a shape and a report without
> a type would leave them stuck forever. Such a resource gets no report and is
> not an error: once its type arrives, a later run picks it up.
>
> If a resource is validated while it had a type that later changes (for
> example, the parent zitting's relation changes from `besluit:heeftNotulen` to
> `besluit:heeftAgenda`), it is not revisited: its report still reflects the old
> shape. It needs its report deleted so a later run checks it against the new
> one; `/validate` shows the result under the new type without storing it,
> unless `STORE_ON_VALIDATE` is set.
>
> The batch query excludes untyped resources, so they are never validated.
> Should one reach the batch anyway, its validation fails with an error rather
> than being skipped silently.

### Fetch errors

Fetching the publication is attempted up to `FETCH_MAX_ATTEMPTS` times, with
`FETCH_RETRY_INTERVAL_MS` between attempts. When every attempt fails, the
service still writes a report, stating the fetch failed: it is a
`sh:ValidationReport` with `sh:conforms false` and `ext:fetchFailed true`,
whose `ext:libDecisionValidationJSON` holds `{ res, errors }` with the error as
the only entry (no publication was parsed, so there is no `res.shaclReport`).
It is stored like any other report, so since the resource now has a report, it
is not picked up again.

Any other error (validation itself, storing the report) is logged and leaves
the resource without a report, so a later run tries again.

### Configuration

| Variable                  | Default                                                  | Meaning                                                                                                                                    |
| ------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `VALIDATION_CRON`         | `*/5 * * * *`                                            | When to validate a batch of resources without a report.                                                                                    |
| `VALIDATION_BATCH_SIZE`   | `100`                                                    | Maximum resources per run, and how many are processed at the same time.                                                                    |
| `FETCH_MAX_ATTEMPTS`      | `3`                                                      | Fetch attempts per publication before a fetch-failure report is written.                                                                   |
| `FETCH_RETRY_INTERVAL_MS` | `10000`                                                  | Wait between two fetch attempts.                                                                                                           |
| `REPORTS_GRAPH`           | `http://mu.semte.ch/graphs/validation-reports`           | Graph the reports are read from and written to.                                                                                            |
| `SERVICE_URI`             | `http://data.lblod.info/id/services/decision-validation` | Written as `prov:wasGeneratedBy` on every report; only reports with this URI count as "already validated".                                 |
| `RUN_ON_START`            | (unset)                                                  | Set to `true` to run one batch immediately on start, in addition to the cron.                                                              |
| `STORE_ON_VALIDATE`       | (unset)                                                  | Set to `true` to make the `/validate` endpoint store the report it returns. Off by default; a stored report counts as "already validated". |
| `LOG_LEVEL`               | (unset)                                                  | Set to `debug` to log the progress of every run. Warnings and errors are always logged.                                                    |

### Logging

Every line is prefixed with its level: `[debug]`, `[warn]` or `[error]`.
Warnings and errors are always written; `[debug]` lines only when
`LOG_LEVEL=debug`. A debug run shows what the service is doing:

```
[debug] looking for up to 100 resource(s) without a report
[debug] validating 2 resource(s)
[debug] [1/2] http://example.org/a
[debug] fetching http://example.org/a/publication.html (attempt 1/3)
[debug] stored report http://data.lblod.info/id/reports/<uuid> for http://example.org/a
[debug] [1/2] http://example.org/a: validated, report in 4.5s, heapUsed 85MB, external 12MB, rss 140MB
[debug] Validated 2 resource(s): 2 validated, 0 fetch failed, 0 reused, 0 failed.
```

Each stored report is logged with its URI once it has been written, so a
report can be looked up from the log. The per-resource line also gives how
long generating the report took: fetching the publication (with its retries)
and validating it. Storing the report is not part of it; the same value is
written to the report as `ext:validationDurationMs`. The batch query that
lists the resources is not part of it either, since it runs once for the whole
batch. A resource whose validation failed has no duration, because no report
was generated.

`/validate` logs the same duration for a single resource, and there it also
includes the resource lookup query:

```
[debug] report for http://example.org/a generated in 5.1s
```

Durations below a second are shown in milliseconds (`987ms`), longer ones in
seconds with one decimal (`4.5s`).

The scheduler's debug lines name what triggered a run (`cron` or `delta`),
whether a tick was skipped, and whether a delta queued a run after the
current one. `LOG_LEVEL` only affects this service's own logging; the
template's SPARQL logging is configured separately (`LOG_SPARQL_ALL`,
`LOG_SPARQL_QUERIES`, `LOG_SPARQL_UPDATES`).

The integer variables must be integers; `FETCH_MAX_ATTEMPTS` must be at least
1 and `VALIDATION_BATCH_SIZE` at least 1. The service refuses to start
otherwise.

## Endpoints

### `GET /status`

Returns `{ "status": "ok" }`.

### `GET /validate?uri=<resource-uri>`

Validates the publication the resource was derived from. It returns the report
and, by default, does not store it: the cron and delta runs write the reports
(see [Stored reports](#stored-reports)). With `STORE_ON_VALIDATE=true` the
endpoint also stores the report, which marks the resource as already validated
for the cron.

- `uri` (required): the resource to validate, URL-encoded.
- `includeShapes` (optional): when `true`, the report's `res.shaclReport` is
  included as the SHACL report's Turtle serialisation. It is left out by
  default, and never stored.
- `includeExamples` (optional): when `true`, the report keeps the per-property
  `example` HTML. It is left out by default because it is large (about 100 KB
  for a Notulen report) and only serves as a UI hint. It is never stored.

Responses:

- `200` with `{ res, errors }` when the resource has a `prov:wasDerivedFrom` and a known type (or relation).
- `400` when `uri` is missing.
- `404` when the resource is not ours to validate: it does not exist, or it has no `prov:wasDerivedFrom`. A missing `prov:wasDerivedFrom` is treated as nonexistent.
- `422` when the resource has a `prov:wasDerivedFrom` but no known document type and no incoming relation.
- `500` when fetching (after the retries), validating the publication or storing the report fails.

Without `STORE_ON_VALIDATE` the endpoint has no side effects, so calling it
repeatedly is safe. With it, each call appends a report, like a cron run. A
publication that could not be fetched fails the request in either case.

> [!WARNING]
> **Warning: with `STORE_ON_VALIDATE=true`, every call writes a new report.**
>
> There is no deduplication: calling the endpoint twice for the same resource
> leaves two reports, and the first one already marks the resource as
> validated, so the cron never revisits it. Leave the flag off for debugging,
> and enable it only when deliberately seeding reports; one call per resource
> is enough.

Example:

```bash
curl -G 'http://localhost:8082/validate' \
  --data-urlencode 'uri=https://lblod.zottegem.be/LBLODWeb/Home/Overzicht/<id>/GetPublication/?filename=Agenda_....html' \
  --data-urlencode 'includeShapes=true'
```

## Stored reports

Every successful validation writes one resource to the reports graph:

```turtle
<http://data.lblod.info/id/reports/<uuid>> a sh:ValidationReport ;
  mu:uuid "<uuid>" ;
  dct:subject <resource-that-was-validated> ;
  prov:wasDerivedFrom <the-publication-it-was-derived-from> ;
  prov:wasGeneratedBy <http://data.lblod.info/id/services/decision-validation> ;
  sh:conforms true^^xsd:boolean ;
  sh:sourceShape <https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape>,
                 <https://data.vlaanderen.be/shacl/besluit-publicatie#ZittingShape> ;
  ext:validationDurationMs 4520^^xsd:integer ;
  dct:created "2026-12-04T10:20:30.000Z"^^xsd:dateTime ;
  ext:libDecisionValidationJSON "<json of the report>" .
```

- `prov:wasGeneratedBy` is the service's own `SERVICE_URI`. It is what the
  batch looks for: only a report from this service means the resource has
  been validated.
- `prov:wasDerivedFrom` is the publication the resource was validated from,
  i.e. the resource's own `prov:wasDerivedFrom`. It is what lets another
  resource sharing that publication reuse the result (see
  [Reusing a report for the same publication](#reusing-a-report-for-the-same-publication)).
- `sh:sourceShape` links the report to every distinct shape its subjects were
  validated against, one triple per shape. A publication usually spans several
  shapes: the bundled Notulen example matches 11. A fetch-failure report has no
  shapes, so the predicate is left out.
- `ext:validationDurationMs` is how long generating the report took, in whole
  milliseconds: fetching the publication (including its retries) and
  validating it. Storing the report is not part of it, because the duration is
  written with the report. `/validate` additionally includes its resource
  lookup query. The value is the same one the debug log shows.

- `dct:subject` is the `uri` that was passed to `/validate`, and the resource
  the batch validated.
- `sh:conforms` is `true` when the flattened `errors` list is empty.
- `ext:fetchFailed true` marks a report written because the publication could
  not be fetched. It is left out of a report of a real validation.
- `ext:libDecisionValidationJSON` holds the report's `{ res, errors }` object,
  written with `sparqlEscapeString`. The SHACL report and the per-property
  `example` HTML are only returned by `/validate` when asked for; a stored
  report never includes them, so the JSON stays small.

The graph defaults to `http://mu.semte.ch/graphs/validation-reports` and can
be overridden with the `REPORTS_GRAPH` environment variable. The service's own
URI defaults to `http://data.lblod.info/id/services/decision-validation` and
can be overridden with `SERVICE_URI`. Reads (resource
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
- `test/reports.test.ts`: the `ext:reportJson` serialisation (SHACL dataset as Turtle, ASCII escaping), the graph/prefixes of the stored report, the source it records, and the pointer written for a reused report.
- `test/batch-query.test.ts`: which resources the cron picks up (known type/relation, no report from this service in the reports graph, limit, reports from another service ignored, a report of the same source offered for reuse including a fetch-failure one, a pointer report not offered).
- `test/batch.test.ts`: the batch itself: validates one resource at a time, writes a fetch-failure report, fails a resource listed without a document type, leaves a resource without a report when validation fails, keeps going after a failure, writes a pointer report instead of validating when the source was already validated, and reuses a report generated earlier in the same batch (reading it back from the store).
- `test/fetch-retry.test.ts`: at most `maxAttempts` fetches, an interval between attempts, the last error rethrown.
- `test/scheduler.test.ts`: one run at a time, cron ticks skipped, deltas queued and coalesced.
- `test/app-startup.test.ts`: `RUN_ON_START` requests one run on start, and only for the value `true`.

Test support lives in `test/`: `mu-stub.ts` (replaces the `mu` module) and `store.ts` (answers SPARQL over datasets, with named graphs for the reports).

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
