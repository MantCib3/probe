# Verdict evidence schema v1

The envelope is additive. Normalization preserves existing status, confidence,
reason codes and evidence fields, then finalizes provenance after probe-engine
reason rewrites. It does not interpret clues or change a verdict.

## Fields

| Field | Meaning |
|---|---|
| `evidence.checkedAt` | Existing observation timestamp, unchanged |
| `evidence.method`, `statusCode`, `bodyHash`, `reasons` | Existing observation fields, unchanged |
| `evidence.schemaVersion` / `provenance.schemaVersion` | Envelope schema version, currently `1` |
| `evidence.classifierVersion` / `provenance.classifierVersion` | Decision-logic semver, initially `1.0.0` |
| `evidence.catalogueHash` / `provenance.catalogueHash` | SHA-256 of raw catalogue source, or `null` without context |
| `evidence.evidenceHash` / `provenance.evidenceHash` | SHA-256 of the canonical hash inputs below |
| `provenance.observedAt` | `evidence.checkedAt`, else context observation time, else `null` |
| `provenance.source.sourceId` | Result source ID, else context source ID, else `null` |
| `provenance.source.name` | Result `source`, else `name`, else `null` |
| `provenance.decision` | Snapshot of `status`, `confidence`, copied `reasonCodes` array |

`buildProvenance` reads method, status code and body hash from evidence, with
nullish fallback to top-level fields (`method` or `detectionMethod` for method).
Missing decision status/confidence become `null`; missing decision reason codes
become an empty array. An explicit context classifier version can identify a
replay; ordinary normalization uses the exported current version.

## Hash inputs and exclusions

Exactly these keys are hashed: `status`, `confidence`, `reasonCodes`, `method`,
`statusCode`, `bodyHash`, `sourceId`, `classifierVersion`, `catalogueHash`.
The hash helper represents missing inputs as `null`. Object keys are sorted
recursively (lexicographically), array order is preserved and undefined object
properties / array entries are dropped. Non-finite numbers and functions are
rejected, as are symbols and bigint values; inputs must be acyclic JSON data.

Timestamps (`checkedAt`, `observedAt`), source display names, URLs, clues,
enrichment and arbitrary extra fields are deliberately excluded. Reason-code
array order is significant. The existing `bodyHash` is SHA-256 of the first
2048 characters, not a full-response digest. A matching evidence hash proves
matching hash inputs, not truth of a claim or completeness of a captured page.
Retain authorized control fixtures and response evidence separately to replay
classification; this envelope is not a response archive or signature.

The scan and lab boundaries pass the current catalogue fingerprint into
`normalizeResult(result, { catalogueHash, sourceId })`; normalization recomputes
the envelope even for already-classified results. Attachment returns new result
and evidence objects without mutation and is idempotent for the same context.
The intel helper has no catalogue fingerprint dependency and remains a
single-argument caller with `catalogueHash: null`. Test callers also intentionally
exercise that supported fallback.

`/version.json` exposes `classifierVersion`, `evidenceSchemaVersion` and
`catalogueHash`, retaining `catalogSha256` as the compatible alias. Its
`classifierSha256` identifies runtime code separately from semantic version.

## Version policy

Bump `CLASSIFIER_VERSION` on **any classifier decision-logic change**. Use semver
to communicate compatibility; do not silently reuse a version for changed
decision semantics. Catalogue-only changes are identified by `catalogueHash`,
not a classifier-version bump. Bump `EVIDENCE_SCHEMA_VERSION` if the envelope or
canonical hash contract changes; preserve old fixtures/readers for replay.
This initial additive envelope does not change classifier decision logic.

## Worked offline fixture

For a fixture named `Example`, source ID `fixture-source`, status `not_found`,
confidence `0.98`, reason codes `["http_404"]`, method `http`, HTTP status `404`,
`bodyHash: null`, catalogue hash of 64 `a` characters, and `checkedAt` below:

```json
{
  "schemaVersion": 1,
  "classifierVersion": "1.0.0",
  "catalogueHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "evidenceHash": "0c7f3de8d3ec1447fe2a173c09c7d901ca665aae106e2962700717ffffcfc7fa",
  "observedAt": "2026-10-02T00:00:00.000Z",
  "source": { "sourceId": "fixture-source", "name": "Example" },
  "decision": {
    "status": "not_found",
    "confidence": 0.98,
    "reasonCodes": ["http_404"]
  }
}
```

Changing only the observation timestamp must not change this evidence hash.

## Clue invariant

Clues/enrichment are non-verdict data: removing them must leave verdicts
**byte-identical** under `JSON.stringify(verdictProjection(result))`.
`stripClues` deep-clones JSON-like results and removes `clue`, `clues`,
`enrichment`, `profile`, `profileMetadata`, and `metadataHints` at any depth.
It preserves `evidence`, `provenance` and `reasonCodes`.

The offline invariant test covers found, not-found, unknown, blocked, deleted,
timeout and error results, rehashes stripped results and tests site-fixture
decorations through `classify`. It builds no clue system and does not depend on
enrichment being available.
