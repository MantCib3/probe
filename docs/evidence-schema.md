# Verdict evidence schema v2

The envelope is additive-only and versioned. Consumers must ignore unknown
future fields. Normalization preserves existing status, status confidence,
reason codes and evidence fields, then finalizes provenance after probe-engine
reason rewrites. It does not interpret clues or change a verdict.

## Fields

| Field | Meaning |
|---|---|
| `evidence.checkedAt` | Existing observation timestamp, unchanged |
| `evidence.method`, `statusCode`, `bodyHash`, `reasons` | Existing observation fields, unchanged |
| `evidence.schemaVersion` / `provenance.schemaVersion` | Envelope schema version, currently `2` |
| `evidence.classifierVersion` / `provenance.classifierVersion` | Decision-logic semver, initially `1.0.0` |
| `evidence.catalogueHash` / `provenance.catalogueHash` | Composite catalogue fingerprint described below, or `null` without context or prior value |
| `evidence.evidenceHash` / `provenance.evidenceHash` | SHA-256 of the canonical hash inputs below |
| `provenance.handle` | Exact username supplied by the caller, or result username, prior handle, or `null`; non-strings become `null` |
| `provenance.metadataHintsHash` | SHA-256 of raw `metadata-hints.json` bytes, or prior value, or `null` |
| `provenance.observedAt` | `evidence.checkedAt`, else context observation time, else `null` |
| `provenance.captureId` / `provenance.caseId` | Optional, nullable client/local-generated capture and local-case identifiers supplied in context or retained from prior provenance; not required for a verdict or stored by the server by this envelope |
| `provenance.source.sourceId` | Explicit context source ID, else result source ID, else prior provenance source ID, else `null` |
| `provenance.source.name` | Result `source`, else `name`, else prior provenance name, else `null` |
| `provenance.source.url` | First valid http(s) URL from context (`sourceUrl`/`profileUrl`/`url`), result (`url`/`profileUrl`), else prior provenance, credentials stripped, else `null`; always `null` for suppressed results |
| `provenance.source.host` | Hostname of `provenance.source.url`, else context/result/prior host, else `null` |
| `confidenceKind` | `uncalibrated_evidence_strength_bucket` beside every numeric result confidence |
| `evidenceStrengthBucket` / `evidenceStrengthReason` | Reason-code grade (`strong`, `moderate`, `weak`, `none`) and plain explanation, beside numeric confidence |
| `calibrationState` | `uncalibrated`, or `measured` when a gated nightly-control snapshot applies |
| `provenance.decision` | Snapshot of `status`, status-only `confidence`, its label, grade, calibration state and copied `reasonCodes` array |

Numeric `confidence` values are uncalibrated fixed evidence-strength buckets,
not measured probabilities. `confidenceKind` appears at the same object level
as every numeric result confidence, including `provenance.decision.confidence`.
The numeric `confidence` and `confidence` hash input remain unchanged;
`confidenceKind` is additive and is not a hash input. The value concerns this
source's status only. It does not show that accounts belong to the same person.
Evidence v2 and its `confidence` key remain unchanged. Exports state that they
record what a page showed at check time and do not establish who controlled an
account. Scan JSON carries `observationNote`; case bundles include the wording
in their informational `notes`; Markdown starts with the wording; CSV starts
with a `#` note line before its unchanged header and data rows. For
`not_found`, `unknown` and `blocked` results, these formats retain the result's
`reasonCodes` and, when available, `evidence.checkedAt` so the status, deciding
signal and check time remain visible. CSV readers should ignore the initial
`#` note line when reading the table; its columns are unchanged.

`buildProvenance` reads method, status code and body hash from evidence, with
nullish fallback to top-level fields (`method` or `detectionMethod` for method).
Missing decision status/status confidence become `null`; missing decision reason codes
become an empty array. An explicit context classifier version can identify a
replay; ordinary normalization uses the exported current version.

## Response-time grade and calibration

Result events, pins and raw JSON exports retain the top-level `confidence`
and its label for v2 compatibility. They carry
`evidenceStrengthBucket` (`strong`, `moderate`, `weak` or `none`),
`evidenceStrengthReason` and, only for a measured Found or Not found, a
`calibration` object with `value`, `intervalLow`, `intervalHigh`, `correct`,
`n`, `scope`, `windowStart`, `windowEnd`, `expiresAt`, `classifierVersion`,
`basis` and `sentence`. The grade, reason and state also accompany numeric
`provenance.decision.confidence`; the calibration object remains at result
level. A different legacy decision is never marked measured using the outer
result's calibration. These additive fields are outside the v2 hash inputs.
Cards and human-readable exports display grade and reason, not the numeric
bucket. Legacy local pins without a recorded grade use the same reason-code
mapping, never the number, with a conservative fallback if it is unavailable.
For a different historical decision, only its recorded source and signal are
used; when source-specific evidence is missing, its grade is explicitly marked
unavailable rather than borrowing a later observation's signal.
Later v3 is planned to remove the numeric field with versioned hashes and
dual-read support for v2, not in this bridge.

The existing first-reason-code mapping in `client/evidence-grade.js` is shared by
scan, lab, recursive, intel and paid result boundaries:

| Branch | Grade | Examples |
|---|---|---|
| Explicit account identity or missing-account response | strong | `engine_json_identity_match`, `http_404`, `site_error_message` |
| Redirect, generic body or title evidence | moderate | `site_redirect_found`, `body_guard_username_match`, `body_not_found_pattern` |
| Status-only or non-unique display-name evidence | weak | `site_status_code_200`, `site_expected_status`, `stackexchange_exact_display_name` |
| Undecided / blocked / manual | none | `stackexchange_multiple_exact_matches`, blocked, skipped |

The Threads profile-marker exception is strong; unknown decided reason codes
fall back to weak. The numeric value does not select the grade.

Calibration is read from `lib/calibration-snapshot.json` (schema version 1,
aggregate counts only). `lib/calibration.js` tries `source_reason`, then
`reason_pooled`, and requires `sufficient`, `n` of at least 30 / 100, interval
width of at most 0.25 / 0.20, an unexpired entry and the current classifier
version. The committed snapshot is empty, so every result shows the grade only.

## Hash inputs and exclusions

Exactly these keys are hashed: `status`, `confidence`, `reasonCodes`, `method`,
`statusCode`, `bodyHash`, `sourceId`, `handle`, `classifierVersion`, `catalogueHash`.
The hash helper represents missing inputs as `null`. Object keys are sorted
recursively (lexicographically), array order is preserved and undefined object
properties / array entries are dropped. Non-finite numbers and functions are
rejected, as are symbols and bigint values; inputs must be acyclic JSON data.

`metadataHintsHash` is excluded because hints affect enrichment, not classifier
decisions. Timestamps (`checkedAt`, `observedAt`), `captureId`, `caseId`, source display
names, URLs, clues, enrichment, entity links and arbitrary extra fields are
deliberately excluded. The same evidence hashes identically inside or outside
a local case or capture bundle. Reason-code
array order is significant. The existing `bodyHash` is SHA-256 of the first
2048 characters, not a full-response digest. A matching evidence hash proves
matching hash inputs, not truth of a claim or completeness of a captured page.
Retain authorized control fixtures and response evidence separately to replay
classification; this envelope is not a response archive or signature.

The composite is `sha256(canonicalJson({engineCatalog: engineCatalogSha256,
sites: catalogSha256}))`. `catalogSha256` hashes raw `sites.json` bytes;
`engineCatalogSha256` hashes the engine templates and sites sources separated by
a NUL byte. Metadata hints have their own fingerprint and are not part of this
composite.

The scan and lab boundaries pass the current fingerprints, username and source ID into
`normalizeResult`; normalization recomputes
the envelope even for already-classified results. Attachment returns new result
and evidence objects without mutation and is idempotent for the same context.
Intel routes pass the same fingerprint to email, phone and domain pivot builders;
their `sourceId` and `handle` remain `null`: these pivots are not catalogue
sources and email, phone and domain targets must never be hashed as handles.
Callers without context or prior provenance still use `null`.

On re-normalization, explicit context values (including `null`) win for
catalogue, metadata hints, handle, capture, case and source IDs. Otherwise prior provenance is retained;
catalogue hash also falls back to the prior evidence field. The current result's
source ID and username precede their prior provenance counterparts. Decision, evidence hash,
observation time and classifier version are recomputed, not carried forward.

`/version.json` exposes `classifierVersion`, `evidenceSchemaVersion` and
`catalogueHash`, retaining the separate `catalogSha256` and adding
`engineCatalogSha256` and `metadataHintsSha256`. Its
`classifierSha256` identifies runtime code separately from semantic version.

## Version policy

Evidence v2, [clue v1](clue-schema.md), and [partner API v1](partner-api-envelope.md)
are frozen. Their contracts are additive-only; any hash-input change requires
a schema bump. V1 fixtures and
bundles remain readable: imported pin provenance and old hashes are preserved,
not recomputed or silently upgraded. New bundles use evidence schema v2 even
when they contain older pins.

Bump `CLASSIFIER_VERSION` on **any classifier decision-logic change**. Use semver
to communicate compatibility; do not silently reuse a version for changed
decision semantics. Catalogue-only changes are identified by `catalogueHash`,
not a classifier-version bump. Bump `EVIDENCE_SCHEMA_VERSION` if the envelope or
canonical hash contract changes; preserve old fixtures/readers for replay. The
hash input list is closed: adding any input requires a schema-version bump.
This initial additive envelope does not change classifier decision logic.

## Remaining operator items

- A real saved-case fixture and reproducible accuracy harness evidence.
- Partner launch, pricing and monitoring decisions.

## Spike findings / open questions

- **Pins, captures and exports:** existing local pins and captures predate bundle
  v1. The implemented case bundle shape is
  `{bundleVersion,schemaVersion,evidenceSchemaVersion,caseId,title,notesText,generatedAt,pins,captures,notes}`;
  it sanitises allowlisted fields, drops unknown fields, omits screenshots, limits
  imports to 10 MiB and at most 2000 pins and 2000 captures, merges imports into
  the local case and performs no fetch or replay. See
  [`docs/case-bundle.md`](case-bundle.md). The bundle retains allowlisted
  `evidence`/`provenance` identity and decision fields: schema and classifier
  versions, catalogue and evidence hashes, handle, metadata hints hash, observation time, method/status
  fields, reason codes, source ID/name/URL/host, decision snapshot and local capture/case
  IDs. `bodyHash`, full bodies, clues, arbitrary extra fields and entity links
  are omitted; allowlisted profile enrichment may be retained. Markdown, CSV
  and JSON scan exports remain separate formats.
  Synthetic v1/v2 bundle fixtures exercise round trips without rehashing pins.
  [OPERATOR CONFIRM: exercise a real saved-case fixture separately.]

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
  "schemaVersion": 2,
  "classifierVersion": "1.0.0",
  "catalogueHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "handle": null,
  "metadataHintsHash": null,
  "evidenceHash": "a21d95d8e8a03634aac0f5e653f070f9f79c524c16518e36c7247ecf0dc08f03",
  "observedAt": "2026-10-02T00:00:00.000Z",
  "captureId": null,
  "caseId": null,
  "source": { "sourceId": "fixture-source", "name": "Example", "url": null, "host": null },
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

Clues record an epistemic state and extraction method; `observed` corresponds
to captured page data, `extracted` to parsed data, and `inferred` to derived
data. Enrichment records per-field provenance separately. Neither enters
`evidenceHash` or `verdictProjection`.

Captured social usernames are displayed as handles, not invented profile URLs.
Mastodon profile fields retain their text, HTTPS URLs and the source-reported
field verification timestamp together; the timestamp does not verify a
particular URL or the person's identity. These remain clues only.

Keybase `keybaseProofs` is an observed `account_json` enrichment field from
the same lookup response. The one request selects `basics,proofs_summary`;
Keybase's [lookup API documentation](https://keybase.io/docs/api/1.0/call/user/lookup)
lists `proofs_summary` as a selectable `fields` value. The field stores at most
12 deduplicated public type/service, nametag, and HTTPS URL triples, with no
raw proof objects, signatures, or keys. They are public claims listed by
Keybase, captured as clues only; they do not establish that accounts belong to
the same person. Proof and service URLs are never fetched.
The shared profile-field registry contains 28 fields.

Staging scans can fetch all 49 configured follow-up mappings when fields are
missing. Each emitted field is tagged with its `follow_up` tier, capture URL,
timestamp, epistemic state, and identity/visibility verification labels.
Unverified fields are labelled rather than elevated to verdict evidence.
Gravatar `contactEmail` is emitted only when the matching profile marks it
public. Follow-up data remains outside `evidenceHash` and `verdictProjection`.
Profile and enrichment capture is suppressed for
`forum.breastcancernow.org` and `www.sextfun.com`, without changing verdicts.
See [enrichment cards](enrichment-cards.md#staging-scan-follow-ups) for
per-source fields, labels, and caps.

The standalone investigator-supplied Gravatar panel is not a scan result or an
evidence-envelope entry. Its unscored response records source `gravatar`,
method `investigator_supplied_email_hash`, observation time, upstream profile
and avatar statuses, and an ownership qualifier. It has no verdict, confidence
or reason codes. The address is hashed locally, and neither address nor hash
is stored or exported by the panel. The hash remains reproducible by anyone
who knows or guesses the address. Profile resolution requires the primary
email; an avatar may exist without a resolved profile. See
[enrichment cards](enrichment-cards.md#investigator-supplied-gravatar) for
the public-field allowlist, shared upstream limit, and separate raw-email
pivot caveat.

Entity-resolution links between results/accounts are human assertions, not
classifier or clue auto-merges. Each assertion must record `assertedBy: 'human'`,
a timestamp and a rationale. Entity links are non-verdict data: adding or
removing an assertion must not change any verdict. This describes the future
assertion contract; no entity-resolution system is implemented here.

The offline invariant test covers found, not-found, unknown, blocked, deleted,
timeout and error results, rehashes stripped results and tests site-fixture
decorations through `classify`. The clue primitive is a standalone library and
is not generated by scans or enrichment.
