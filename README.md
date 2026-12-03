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

Validates the publication the resource was derived from.

- `uri` (required): the resource to validate, URL-encoded.

Responses:

- `200` with `{ res, errors }` when the resource has a known type (or relation) and a `prov:wasDerivedFrom`.
- `400` when `uri` is missing.
- `422` when the resource cannot be validated: it has no known document type and no incoming relation, or no `prov:wasDerivedFrom`.
- `500` when fetching or validating the publication fails.

Example:

```bash
curl -G 'http://localhost:8082/validate' \
  --data-urlencode 'uri=https://lblod.zottegem.be/LBLODWeb/Home/Overzicht/<id>/GetPublication/?filename=Agenda_....html'
```
