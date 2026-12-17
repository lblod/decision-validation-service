# decision-validation-service

Validates a document containing RDFa annotations against the SHACL profile of its document type with [`@lblod/lib-decision-validation`](https://www.npmjs.com/package/@lblod/lib-decision-validation), and saves the result as a SHACL report (`sh:ValidationReport`), similar to `shacl-data-validation-service`.

## How it works

Given a resource URI, the service:

1. Infers the document type (`Agenda`, `Besluitenlijst` or `Notulen`) from the triplestore, preferring the resource's `rdf:type` and falling back to an incoming `besluit:heeftAgenda` / `besluit:heeftBesluitenlijst` / `besluit:heeftNotulen` relation.
2. Reads the resource's `prov:wasDerivedFrom`, which points at the published RDFa.
3. Fetches and validates that RDFa against the shape matching the type, using [`@lblod/lib-decision-validation`](https://www.npmjs.com/package/@lblod/lib-decision-validation).
4. Returns the minimized result that is stored (see [The stored minimized result](#the-stored-minimized-result)): every valid and failing occurrence with a link to it in the validation tool, not the full result the tool renders. `/validate` returns `{ res, minimizedResult }` instead when asked for, with `res` the raw `ValidatedPublication`.

Type inference:

| Type           | `rdf:type`                                                     | Relation                      |
| -------------- | -------------------------------------------------------------- | ----------------------------- |
| Notulen        | `.../BesluitDocumentType/8e791b27-7600-4577-b24e-c7c29e0eb773` | `besluit:heeftNotulen`        |
| Besluitenlijst | `.../BesluitDocumentType/3fa67785-ffdc-4b30-8880-2b99d97b4dee` | `besluit:heeftBesluitenlijst` |
| Agenda         | `.../BesluitDocumentType/13fefad6-a9d6-4025-83b5-e4cbee3a8965` | `besluit:heeftAgenda`         |

## What gets validated, and when

Besides the debug endpoint below, the service validates resources on its own:

- **On a cron** (`CRON_PATTERN`), it validates every resource that has a
  `prov:wasDerivedFrom`, a known document type or a known relation, and no
  report in the reports graph yet. It handles at most `VALIDATION_BATCH_SIZE`
  resources per run, newest first: the batch is ordered by the document's
  `dct:created` or, for a resource found through a relation, its zitting's
  `besluit:geplandeStart`. Resources without a date come after all dated ones,
  so the limit drops them first.
- **On a delta** (`POST /delta`), it records the subjects the delta inserted in
  a set, then runs. Every run first checks the subjects waiting in that set
  (see [Delta subjects](#delta-subjects)) and then runs the normal batch
  immediately.
- **On start** (`RUN_ON_START=true`), it runs one batch as soon as the service
  starts, instead of waiting for the first cron tick. It goes through the same
  path as a tick, so it never runs alongside a tick that already started.

#### Why not validate everything in one batch?

The delta check runs before the normal batch in the same run, so a recent change
is handled first: a resource whose delta just arrived is validated before the
run looks at older resources that have no report yet. Validating everything in
one go would put the delta behind up to `VALIDATION_BATCH_SIZE` resources, and
since publications are fetched one at a time (see [Logging](#logging)), a large
batch takes proportionally long. Deltas would then wait for the whole batch
instead of being at the front of it. The cron still catches up on everything
that has no report yet, `VALIDATION_BATCH_SIZE` resources per tick.

The batch query looks for resources with `prov:wasDerivedFrom` and a known
type or relation that lack a report **from this service**. Every report the
service writes carries `prov:wasGeneratedBy` with `SERVICE_URI`, and only such
reports count as "already validated": a report written by another service in
the same graph does not exclude a resource. Resources without
`prov:wasDerivedFrom` are not included: there is nothing to fetch for them.
Every listed resource therefore has a known type; a listed resource without
one is a bug in the listing and fails that resource's validation with an
error, rather than being silently skipped.

#### Delta subjects

`POST /delta` takes the subject of every triple the message inserts, discarding
the predicate and object and skipping blank nodes, and adds them to a set. The
deleted subjects are only counted in the log, not added: a subject a delta
deleted is gone from the store, so a lookup for it would find nothing. Deltas
rarely lead to a validation through their deletes, and skipping them keeps a
large delete delta from costing a query per lookup batch. A run first validates
the subjects that are waiting in the set, before it looks for every resource
without a report. The set is emptied at the start of the run, so a subject is
checked once per arrival.

A delta can carry a large set of URIs, and one `VALUES` clause holding all of
them can become too large for the triplestore. The set is therefore looked up
`SUBJECT_LOOKUP_BATCH_SIZE` subjects at a time (20 by default), one query after
another, and the resources that need a report are collected across the batches
before they are validated.

A waiting subject is validated only when it is one this service would validate:
it has a `prov:wasDerivedFrom`, a known type or relation, and no report from
this service. Anything else in the set — a publication URL, a zitting that
points at the agenda, a resource whose type has not arrived yet — is silently
skipped, because a delta names whatever it touched and that is not an error.
The subjects are fetched and validated one by one, like a batch; a publication
that already has a report from this service is reused instead of fetched again.

A subject that arrives while a run is in progress is added to the set as well.
A run takes the whole set before it does any store work, so a delta arriving
while the run starts is read by that run. If the run is already validating, the
delta queues a run after it, and that run checks the subject: nothing is
dropped.

Because every run checks the set first, a cron tick also picks up subjects whose
delta run was skipped: they are not left for a later batch. If the query reading
the set fails, its subjects are put back and the next run tries them again.
Checking the set costs one store query even when it is empty.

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
`FETCH_RETRY_INTERVAL_MS` between attempts. A single attempt is bounded by
`FETCH_TIMEOUT_MS`: the library's `fetchDocument` aborts a publication that does
not answer within it, also while the response body is read, and fails that
attempt, so the next one starts after the interval. Without the timeout a
publication that never answers would keep the fetch pending forever, and since
only one run happens at a time, that would stop the cron and every delta behind
it. The same timeout bounds the library's fetches of the LBLOD URIs it
dereferences to enrich a publication (bestuursorganen, bestuurseenheden) when
it validates. When every attempt fails, the service still writes a
report, stating the fetch failed: it is a `sh:ValidationReport` with
`sh:conforms false` and `ext:fetchFailed true`,
whose `ext:libDecisionValidationJSON` holds a minimized result with the error as the
only entry: `{ documentType, maturity: null, rules: {}, valid: [], errors:
[{ message }] }` (no publication was parsed, so there is nothing else to list).
It is stored like any other report, so since the resource now has a report, it
is not picked up again.

Any other error (validation itself, storing the report) is logged and leaves
the resource without a report, so a later run tries again.

### Configuration

| Variable                  | Default                                                  | Meaning                                                                                                                                    |
| ------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `CRON_PATTERN`            | `*/5 * * * *`                                            | When to validate a batch of resources without a report.                                                                                    |
| `VALIDATION_BATCH_SIZE`   | `100`                                                    | Maximum resources per run, and how many are processed at the same time.                                                                    |
| `SUBJECT_LOOKUP_BATCH_SIZE` | `20`                                                   | How many of a delta's subjects are looked up per query. Lower it if the triplestore rejects the lookup query as too large.                 |
| `FETCH_MAX_ATTEMPTS`      | `3`                                                      | Fetch attempts per publication before a fetch-failure report is written.                                                                   |
| `FETCH_RETRY_INTERVAL_MS` | `10000`                                                  | Wait between two fetch attempts.                                                                                                           |
| `FETCH_TIMEOUT_MS`        | `60000`                                                  | How long one fetch attempt may take before it is aborted and counted as failed.                                                            |
| `REPORTS_GRAPH`           | `http://mu.semte.ch/graphs/validation-reports`           | Graph the reports are read from and written to.                                                                                            |
| `SERVICE_TAG`             | the version in `package.json`                            | The tag of the image being deployed. Must equal the package version, or the service refuses to start; it is part of `SERVICE_URI`.         |
| `SERVICE_URI`             | `http://mu.semte.ch/services/decision-validation-service/<SERVICE_TAG>` | Written as `prov:wasGeneratedBy` on every report; only reports with this URI count as "already validated".                 |
| `RUN_ON_START`            | (unset)                                                  | Set to `true` to run one batch immediately on start, in addition to the cron.                                                              |
| `STORE_ON_VALIDATE`       | (unset)                                                  | Set to `true` to make the `/validate` endpoint store the report it returns. Off by default; a stored report counts as "already validated". |
| `LOG_LEVEL`               | (unset)                                                  | Set to `debug` to log the progress of every run. Warnings and errors are always logged.                                                    |

`SERVICE_TAG` is the build check: a deploy that sets it to something other than
the `package.json` version fails on start, so a mistyped or forgotten tag is
caught instead of a report being written under a tag that does not exist. Leave
it unset in development, where it defaults to the package version.

### Logging

Every line is prefixed with its level: `[debug]`, `[warn]` or `[error]`.
Warnings and errors are always written; `[debug]` lines only when
`LOG_LEVEL=debug`. A debug run shows what the service is doing:

```
[debug] delta: 2 inserted and 0 deleted subject(s), 2 waiting to be checked
[debug] checking 2 subject(s) from the delta first
[debug] validating 2 resource(s)
[debug] looking for up to 100 resource(s) without a report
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
current one. The delta subjects that are waiting are counted when a delta
arrives, so a subject that is added to the set can be traced from the log. `LOG_LEVEL` only affects this service's own logging; the
template's SPARQL logging is configured separately (`LOG_SPARQL_ALL`,
`LOG_SPARQL_QUERIES`, `LOG_SPARQL_UPDATES`).

The integer variables must be integers; `FETCH_MAX_ATTEMPTS` must be at least
1 and `VALIDATION_BATCH_SIZE` at least 1. The service refuses to start
otherwise.

## Endpoints

### `GET /status`

Returns `{ "status": "ok" }`.

### `GET /validate?uri=<resource-uri>`

Validates the publication the resource was derived from. It returns the
minimized result (see [The stored minimized result](#the-stored-minimized-result)),
not the full result frontend-validation-tool renders, and, by default, does
not store it: the cron and delta runs write the reports
(see [Stored reports](#stored-reports)). With `STORE_ON_VALIDATE=true` the
endpoint also stores the report, which marks the resource as already validated
for the cron.

- `uri` (required): the resource to validate, URL-encoded.
- `includeResult` (optional): when `true`, the response is
  `{ res, minimizedResult }` instead of only the minimized result. `res` is the full
  result, which repeats every subject with its nested values (9.7 MB for one
  Notulen), so it is left out by default. It is never stored.
- `includeShapes` (optional): when `true`, the report's `res.shaclReport` is
  included as the SHACL report's Turtle serialisation. It is left out by
  default, and never stored. Implies `includeResult`.
- `includeExamples` (optional): when `true`, the report keeps the per-property
  `example` HTML. It is left out by default because it is large (about 100 KB
  for a Notulen report) and only serves as a UI hint. It is never stored.
  Implies `includeResult`.

Responses:

- `200` with the minimized result (see [The stored minimized result](#the-stored-minimized-result)), the
  same object that is stored, when the resource has a `prov:wasDerivedFrom`
  and a known type (or relation); with `includeResult=true`,
  `{ res, minimizedResult }`.
- `400` when `uri` is missing.
- `404` when the resource is not ours to validate: it does not exist, or it has no `prov:wasDerivedFrom`. A missing `prov:wasDerivedFrom` is treated as nonexistent.
- `422` when the resource has a `prov:wasDerivedFrom` but no known document type and no incoming relation.
- `500` when fetching (after the retries), validating the publication or storing the report fails.

Without `STORE_ON_VALIDATE` the endpoint has no side effects, so calling it
repeatedly is safe. With it, each call appends a report, like a cron run. A
publication that could not be fetched fails the request in either case.

### `POST /delta`

Receives a delta-notifier message: an array of `{ inserts, deletes }` changes,
each a list of triples. The subject of every inserted triple is added to the set
that a run checks before its normal batch (see
[Delta subjects](#delta-subjects)), and a run is started or queued. The deleted
subjects are only counted, since a deleted subject is not something that can be
validated. It answers `200` regardless of what the subjects become: the work
happens on the run, whose progress is in the log.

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
  prov:wasGeneratedBy <http://mu.semte.ch/services/decision-validation-service/0.0.1> ;
  sh:conforms true^^xsd:boolean ;
  ext:validationDurationMs 4520^^xsd:integer ;
  dct:created "2026-12-04T10:20:30.000Z"^^xsd:dateTime ;
  ext:libDecisionValidationJSON "<the minimized result, as JSON>" .
```

- `prov:wasGeneratedBy` is the service's own `SERVICE_URI`, which ends in the
  `SERVICE_TAG` of the build that wrote the report, so provenance of a report
  can be traced to a version. It is what the batch looks for: only a report
  from this service means the resource has been validated.
- `prov:wasDerivedFrom` is the publication the resource was validated from,
  i.e. the resource's own `prov:wasDerivedFrom`. It is what lets another
  resource sharing that publication reuse the result (see
  [Reusing a report for the same publication](#reusing-a-report-for-the-same-publication)).
- `ext:validationDurationMs` is how long generating the report took, in whole
  milliseconds: fetching the publication (including its retries) and
  validating it. Storing the report is not part of it, because the duration is
  written with the report. `/validate` additionally includes its resource
  lookup query. The value is the same one the debug log shows.
- `dct:subject` is the `uri` that was passed to `/validate`, and the resource
  the batch validated.
- `sh:conforms` is `true` when the minimized result has no `errors`.
- `ext:fetchFailed true` marks a report written because the publication could
  not be fetched. It is left out of a report of a real validation.
- `ext:libDecisionValidationJSON` holds the report's minimized result (see
  [The stored minimized result](#the-stored-minimized-result)), written with
  `sparqlEscapeString`. It is not the `ValidatedPublication` that
  frontend-validation-tool renders: it only lists the occurrences and links
  to them, and the tool validates the publication again to show the details. The full result (`res`), the per-property `example`
  HTML and the SHACL report are never stored: `res` repeats every subject and
  its nested values in full, which made the literal grow with the
  publication's content (9.7 MB for one Notulen) and crashed sparql-parser on
  write. Every entry names its rule (or its class), so the shapes are not
  written as `sh:sourceShape` on the report.

### The stored minimized result

The minimized result lists every valid occurrence and every error, each with the
fragment of its block in
[frontend-validation-tool](https://github.com/lblod/frontend-validation-tool),
plus the rules they refer to. It grows with the number of
occurrences, not with the size of the publication's content (about 100 KB for
the Notulen that was 9.7 MB as `res`).

```json
{
  "documentType": "Notulen",
  "maturity": "Niveau 3",
  "rules": {
    "https://data.vlaanderen.be/shacl/besluit-publicatie#besluitenlijst-agendapunt-titel-validation": {
      "class": "http://data.vlaanderen.be/ns/besluit#Agendapunt",
      "className": "Agendapunt",
      "property": "titel",
      "path": "http://purl.org/dc/terms/title",
      "maturityLevel": "Niveau 1"
    },
    "https://data.vlaanderen.be/shacl/besluit-publicatie#notulen-stemming-heeft-voorstander-validation-sparql-1": {
      "shape": "…#notulen-stemming-heeft-voorstander-validation",
      "class": "http://data.vlaanderen.be/ns/besluit#Stemming",
      "className": "Stemming",
      "path": "http://data.vlaanderen.be/ns/besluit#heeftVoorstander",
      "maturityLevel": "Niveau 2",
      "message": "Aantal mandatarissen die voorstander zijn komt niet overeen met het opgegeven aantal voorstanders."
    }
  },
  "valid": [
    { "rule": "…#besluitenlijst-agendapunt-titel-validation", "url": "#validationBlock-3-1-6" },
    { "rule": "…#notulen-stemming-heeft-voorstander-validation-sparql-1", "url": "#validationBlock-6-1-5" }
  ],
  "errors": [
    { "message": "Waarde mag niet leeg zijn", "url": "#validationBlock-3-4-6", "rule": "…#besluitenlijst-agendapunt-titel-validation" },
    { "message": "Aantal mandatarissen die voorstander …", "url": "#validationBlock-6-5-5", "rule": "…#notulen-stemming-heeft-voorstander-validation-sparql-1" },
    { "message": "Klasse niet gevonden", "url": "#validationBlock-7", "class": "http://data.vlaanderen.be/ns/besluit#Besluit", "maturityLevel": "Niveau 2" }
  ]
}
```

- `rules`: every rule the publication was validated against, of two kinds:
  - a property shape: every property shape in the result, keyed by its URI
    (by class and path, separated by a space, for a shape that is a blank
    node), with its `class`, `className`, `property`, `path` and
    `maturityLevel` when it has one. It also lists shapes that end up in
    neither list, such as an optional property without a value.
  - a SPARQL constraint (`sh:sparql`) of a shape the publication was
    validated against: a listed property shape, or the node shape of a listed
    subject. It is the rule that has a `shape`: the shape that holds it. It
    also names its `class`, `path` (for a property shape), `maturityLevel`
    and `message`. Its level can differ from the level of the shape that
    holds it (the Notulen's heeftVoorstander, heeftTegenstander and
    heeftOnthouder are Niveau 1 property shapes with a Niveau 2 constraint).
    The key is always a URI: the constraint's own URI when it has one,
    otherwise the shape's URI followed by `-sparql-<n>`, n its position
    (1-based) among the shape's constraints ordered by message. A constraint
    of a shape without a URI is not listed. The constraints are read from the
    document type's shapes, because the library's results only name the
    shape. They are listed after the property shapes.
- `valid`: `{ rule, url }`, one entry per property of a subject that is
  valid, has a value and has no SPARQL results other than its shape's
  constraints', and one per block where a listed constraint was checked and
  gave no result: every listed subject of its node shape, and every property
  occurrence of its property shape, with or without values. A failing
  constraint does not keep its property shape out of `valid`: they are
  separate rules.
- `errors`: the errors frontend-validation-tool lists, one entry per entry in
  its list, so `errors.length` is the tool's "Aantal fouten". That is one entry
  per invalid property: an invalid cardinality (too many values, or an empty
  or missing value) or invalid values (`Ongeldige waarde`; the values
  themselves are not stored, the tool shows them at the error's block). Then one per SPARQL result on a
  property or on a subject, and the maturity-level errors: a class that was not
  found and an optional property no subject used (both only when the class has
  a block in the result; the unused property also names the property-shape
  rule listed for that class and path), and a mandataris that is not a URI from the
  mandatendatabank. A missing class or unused optional property is listed
  once, from the maturity-level report: the library also copies it onto the
  class as a SPARQL result, which is left out.
  An error about a property always names its property-shape `rule` (a
  blank-node shape by its class and path key). A SPARQL result with the shape
  and message of a listed constraint is `{ message, url, rule }`, the rule
  being the constraint, which holds its shape, class, path and level. Any
  other SPARQL result on a subject names the subject's `class`. An error
  carries `maturityLevel` when it has its own level; otherwise its rule's
  level applies. As in the tool's list, errors in a Document class that holds a
  conform document are left out, and so are the errors of a subject that only
  occurs nested (see below).

#### Linking to the validation tool

`url` is the fragment of the occurrence's block. The full link is

```
<validation tool>/validation-results?url=<encoded prov:wasDerivedFrom of the report>&documentType=<documentType><url>
```

The fragments follow how the tool renders the full result, with every index
1-based, in the order of `res.classes`:

- a class: `#validationBlock-C`
- a subject: `C-O`, or just `C` when the class holds a single subject (the tool
  then shows that subject in place of the class)
- a property of a subject: `<subject>-P`
- a subject nested in a property's values: `<property>-V`, where V counts
  every value, literals included

Every top-level subject is listed once, at its own block. A subject that is
only reachable as a nested value (a mandataris present at the zitting) is
listed once, at its first nested block, with its valid occurrences and rules
but without errors: the tool's error list only covers top-level subjects.

#### Percentage per maturity level

A consumer works out the share of rules passed per level from `rules` and
`errors` (`maturityLevelScores` in `lib/validation.ts` is the reference). The
rules of a level are:

- every rule in `rules` with that `maturityLevel`, property shape or
  constraint
- every error with that `maturityLevel` of its own that is not assigned to a
  listed rule (see below), counted once per class, rule, path and message

A listed rule passes unless an error is assigned to it, so a passing
constraint counts as a passed rule. An error is assigned to the `rule` it
names when that rule is listed and the error has no `maturityLevel` of its
own or the rule's level: an invalid property, a failing constraint, and an
unused optional property (the maturity-level report adds `Optionele
eigenschap werd nergens gebruikt.` at the shape's level when no subject uses
it; an optional property without a value on one subject is not an error).
Otherwise, an error with a `maturityLevel` of its own is a failed rule of that
level: a missing class, a mandataris, a SPARQL result without a listed
constraint, or an error whose level differs from its rule's. An error's own
level takes precedence over its rule's.

An error without any level counts toward no level. The percentage of level L
is `passed / rules` for L.

The graph defaults to `http://mu.semte.ch/graphs/validation-reports` and can
be overridden with the `REPORTS_GRAPH` environment variable. The service's own
URI defaults to
`http://mu.semte.ch/services/decision-validation-service/<SERVICE_TAG>` and
can be overridden with `SERVICE_URI`. Reads (resource
type/`prov:wasDerivedFrom`) and the report write both go through
`@lblod/mu-auth-sudo`.

## Tests

The tests run offline: the triplestore is replaced by an in-memory RDF dataset
that answers the service's real SPARQL, and the validation library's network
calls are mocked. The library owns the fetch timeout and covers it in its own
tests. The shape blueprints are read from the package.

```bash
npm test
npm run test:types   # typecheck the tests (the build tsconfig excludes them)
```

- `test/resource.test.ts`: type inference against a dataset (type first, relation fallback, neither, missing `prov:wasDerivedFrom`).
- `test/validation.test.ts`: the stored minimized result: the fragment of every valid and failing occurrence (a class with a single subject, a class with several, a nested-only subject at its value position), a top-level subject listed once even when nested elsewhere, an optional property without a value listed only as a rule, a blank-node shape keyed by class and path, a missing property and an empty value with the tool's message, the invalid values of a property as one `Ongeldige waarde` error without the values, SPARQL results one per message, the conform-document skip, no errors for a nested-only subject, the maturity-level errors (a missing class or unused optional property once, not again as the library's copy on the class, and not for a class without a block), the SPARQL constraints read from a blueprint (a node shape's and a property shape's, keyed by a valid URI, numbered in the order of their messages, a named constraint by its own URI, one on a blank-node shape left out), a constraint error naming only its constraint rule (found by shape and message), a passing constraint valid at its subject or property block (also without values), a property shape still valid when only its constraint fails but not on a result without a constraint, an unused optional property referring to its property-shape rule rather than a constraint with the same path, only the constraints of listed shapes (after the property-shape rules), and the rule counts per maturity level (a failing constraint failing its own level and not its shape's, a passing constraint counted as passed, a property error failing its shape, an error with its own level counted at that level, an error without a level counted nowhere). Also what `validateDocumentType` asks the library for and returns (`res` and the minimized result only, with the constraints of the document type).
- `test/blueprints.test.ts`: the real library resolves each document type to a shape; the Notulen shapes hold six Niveau 2 SPARQL constraints (on Zitting, BehandelingVanAgendapunt and Stemming, and on Stemming's heeftOnthouder, heeftTegenstander and heeftVoorstander), each keyed by a URI; Agenda and Besluitenlijst hold none.
- `test/reports.test.ts`: the `ext:libDecisionValidationJSON` serialisation (only the minimized result, never `res` or the SHACL report), the graph/prefixes of the stored report, the source it records, that no `sh:sourceShape` is written, and the pointer written for a reused report.
- `test/batch-query.test.ts`: which resources the cron picks up (known type/relation, no report from this service in the reports graph, limit, reports from another service ignored, a report of the same source offered for reuse including a fetch-failure one, a pointer report not offered) and in which order (newest `dct:created`/`geplandeStart` first, undated last, the newest kept under the limit, the delta listing left in its own order).
- `test/delta-subjects-query.test.ts`: the same query limited to a list of subjects (only listed subjects, its subjects in one `VALUES` clause, unknown subjects and subjects with a report left out, a report of the same source offered for reuse).
- `test/batch.test.ts`: the batch itself: validates one resource at a time, stores a report with errors in its minimized result as not conforming, writes a fetch-failure report, fails a resource listed without a document type, leaves a resource without a report when validation fails, keeps going after a failure, writes a pointer report instead of validating when the source was already validated, and reuses a report generated earlier in the same batch (reading it back from the store). Also the delta check: nothing without subjects, only the subjects that need a report, no failing of a subject without a type, and the subjects looked up `SUBJECT_LOOKUP_BATCH_SIZE` at a time.
- `test/delta.test.ts`: reading a delta message: the subjects of the inserts and deletes, deduplicated, predicates, objects and blank nodes left out, the expanded `@id` form, a body that is not a change list.
- `test/pending.test.ts`: the set of subjects waiting to be checked: every arrival kept, duplicates kept once, taking empties it, a subject arriving during a run waits for the next.
- `test/fetch-retry.test.ts`: the retry policy: the library's `fetchDocument` with the configured timeout, at most `maxAttempts` fetches, an interval between attempts, the last error rethrown, a timed-out attempt retried.
- `test/version.test.ts`: the service tag: it defaults to the package version, a mismatched tag refuses to load, and it is part of `SERVICE_URI`.
- `test/scheduler.test.ts`: one run at a time, cron ticks skipped, deltas queued and coalesced.
- `test/app-startup.test.ts`: `RUN_ON_START` requests one run on start, and only for the value `true`; a run checks the delta subjects before the batch, a delta is answered with `200`, a deleted subject is not checked, a subject arriving during a run is checked by the run after it, and a failed read puts its subjects back.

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
