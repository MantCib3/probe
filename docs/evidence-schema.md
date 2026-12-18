# Verdict evidence schema v1

The envelope is additive-only and versioned. Consumers must ignore unknown
future fields. Normalization preserves existing status, confidence,
reason codes and evidence fields, then finalizes provenance after probe-engine
reason rewrites. It does not interpret clues or change a verdict.

## Fields

| Field | Meaning |
|---|---|
| `evidence.checkedAt` | Existing observation timestamp, unchanged |
| `evidence.method`, `statusCode`, `bodyHash`, `reasons` | Existing observation fields, unchanged |
| `evidence.schemaVersion` / `provenance.schemaVersion` | Envelope schema version, currently `1` |
| `evidence.classifierVersion` / `provenance.classifierVersion` | Decision-logic semver, initially `1.0.0` |
| `evidence.catalogueHash` / `provenance.catalogueHash` | SHA-256 of raw `sites.json`, or `null` without context or prior value |
| `evidence.evidenceHash` / `provenance.evidenceHash` | SHA-256 of the canonical hash inputs below |
| `provenance.observedAt` | `evidence.checkedAt`, else context observation time, else `null` |
| `provenance.captureId` / `provenance.caseId` | Optional, nullable client/local-generated capture and local-case identifiers supplied in context or retained from prior provenance; not required for a verdict or stored by the server by this envelope |
| `provenance.source.sourceId` | Explicit context source ID, else result source ID, else prior provenance source ID, else `null` |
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

Timestamps (`checkedAt`, `observedAt`), `captureId`, `caseId`, source display
names, URLs, clues, enrichment, entity links and arbitrary extra fields are
deliberately excluded. The same evidence hashes identically inside or outside
a local case or capture bundle. Reason-code
array order is significant. The existing `bodyHash` is SHA-256 of the first
2048 characters, not a full-response digest. A matching evidence hash proves
matching hash inputs, not truth of a claim or completeness of a captured page.
Retain authorized control fixtures and response evidence separately to replay
classification; this envelope is not a response archive or signature.

The scan and lab boundaries pass the current catalogue fingerprint into
`normalizeResult(result, { catalogueHash, sourceId })`; normalization recomputes
the envelope even for already-classified results. Attachment returns new result
and evidence objects without mutation and is idempotent for the same context.
Intel routes pass the same fingerprint to email, phone and domain pivot builders;
their `sourceId` remains `null` because these pivots are not catalogue sources.
Callers without context or prior provenance still use `null`.

On re-normalization, explicit context values (including `null`) win for
catalogue, capture, case and source IDs. Otherwise prior provenance is retained;
catalogue hash also falls back to the prior evidence field. The current result's
source ID precedes the prior provenance source ID. Decision, evidence hash,
observation time and classifier version are recomputed, not carried forward.

`/version.json` exposes `classifierVersion`, `evidenceSchemaVersion` and
`catalogueHash`, retaining `catalogSha256` as the compatible alias. Its
`classifierSha256` identifies runtime code separately from semantic version.

## Version policy

Schema v1 is spike-validated, **not frozen**: it may be revised before any
external/API commitment. Coordinate compatibility and preserve evidence needed
to replay any spike data when revising it.

Bump `CLASSIFIER_VERSION` on **any classifier decision-logic change**. Use semver
to communicate compatibility; do not silently reuse a version for changed
decision semantics. Catalogue-only changes are identified by `catalogueHash`,
not a classifier-version bump. Bump `EVIDENCE_SCHEMA_VERSION` if the envelope or
canonical hash contract changes; preserve old fixtures/readers for replay. The
hash input list is closed: adding any input requires a schema-version bump.
This initial additive envelope does not change classifier decision logic.

## Freeze blockers (not yet frozen)

- Public verdict-API envelope and verdict-enum mapping are partner-gated.
- Per-field enrichment provenance, the Clue shape/`createClue`, and local-case
  IndexedDB v2 remain unimplemented.
- The catalogue hash covers only `sites.json`, not engine templates, instances,
  or metadata hints; changing hash inputs requires a schema-version decision.
- Handle is not among the hash inputs.
- Pin/export round trips and per-result overhead need the operator confirmations
  below.

## Spike findings / open questions

- **Per-result overhead:** v1 repeats version, catalogue and hash fields in
  evidence and provenance; size depends on identifiers and result content.
  [OPERATOR CONFIRM: measure serialized bytes per result and aggregate impact
  on representative scans before committing to an external contract.]
- **Pins, captures and exports:** existing local pins and captures predate bundle
  v1. The implemented case bundle shape is
  `{bundleVersion,schemaVersion,evidenceSchemaVersion,caseId,title,notesText,generatedAt,pins,captures,notes}`;
  it sanitises allowlisted fields, drops unknown fields, omits screenshots, limits
  imports to 10 MiB and at most 2000 pins and 2000 captures, merges imports into
  the local case and performs no fetch or replay. See
  [`docs/case-bundle.md`](case-bundle.md). The bundle retains allowlisted
  `evidence`/`provenance` identity and decision fields: schema and classifier
  versions, catalogue and evidence hashes, observation time, method/status
  fields, reason codes, source ID/name, decision snapshot and local capture/case
  IDs. `bodyHash`, full bodies, clues, arbitrary extra fields and entity links
  are omitted; allowlisted profile enrichment may be retained. Markdown, CSV
  and JSON scan exports remain separate formats.
  Round-trip compatibility with old/new pins, captures, those exports and older
  saved cases is not established merely by scan tests. [OPERATOR CONFIRM:
  exercise old/new fixture round trips and document exactly what title, notes,
  pin, capture metadata, provenance and evidence fields are retained or omitted.]

Monitoring fields are reserved/not-yet-defined; this schema does not define or
implement monitoring.

## Accuracy publication requirement

Accuracy figures may only come from a reproducible harness run; never hand-enter
a metric without its retained run and evidence. Record harness run ID/date,
control-set version, classifierVersion, catalogueHash, classifierSha256 and
the exact command and manifest that produced the numbers. The existing
`probe-lab/nightly.ps1` nightly tests invoke `node src/run-all.js` in the
separate lab; this repository also has the guarded staging controls runner
`tools/run-guarded-controls.js`. Neither reference asserts that a particular
run or report exists. [OPERATOR CONFIRM: select the harness and retain the
corresponding command, manifest, controls, run artifacts and results.]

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
  "captureId": null,
  "caseId": null,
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
`enrichment`, `profile`, `profileMetadata`, `metadataHints`, and `entityLinks` at any depth.
It preserves `evidence`, `provenance` and `reasonCodes`.

Clue/enrichment fields must record their origin and extraction schema:
`captured` means verbatim from a page, `extracted` means parsed from it, and
`inferred` means derived rather than directly observed. These are vocabulary
requirements for future enrichment, not a new field implementation; where an
extraction schema does not apply to a derived value, its schema must identify
the derivation used. None enters `evidenceHash` or `verdictProjection`.

Entity-resolution links between results/accounts are human assertions, not
classifier or clue auto-merges. Each assertion must record `assertedBy: 'human'`,
a timestamp and a rationale. Entity links are non-verdict data: adding or
removing an assertion must not change any verdict. This describes the future
assertion contract; no entity-resolution system is implemented here.

The offline invariant test covers found, not-found, unknown, blocked, deleted,
timeout and error results, rehashes stripped results and tests site-fixture
decorations through `classify`. It builds no clue system and does not depend on
enrichment being available.
