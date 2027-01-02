# Local case bundle v1

This is the implemented browser-local case v1 shape. It exports and imports a
portable JSON bundle from the case notepad without searching, fetching, or
replaying anything. Server storage and a paid checkout are not part of this
format.

The bundle is a snapshot of the browser case: local titles, notes, pinned results
and capture metadata. It does not include response screenshots or a promise of
identity.

## V1 shape

```json
{
  "bundleVersion": 1,
  "schemaVersion": 1,
  "evidenceSchemaVersion": 2,
  "caseId": "case-local-generated-id",
  "title": "Case title",
  "notesText": "Plain-text case notes",
  "generatedAt": "2026-10-02T00:00:00.000Z",
  "pins": [],
  "captures": [],
  "analyst": {
    "analystVersion": 3,
    "requirement": null,
    "actions": [],
    "ach": {},
    "caseHandling": null,
    "caseHandlingNote": "",
    "clusters": [],
    "nextProbeTasks": [],
    "nextProbeDismissals": [],
    "clusterSuggestionDismissals": []
  },
  "notes": "Screenshots omitted. This export records what a page showed at the time of the check; it does not establish who controlled the account. Confidence in this source's status only. It does not show that accounts belong to the same person."
}
```

| Field | Meaning |
|---|---|
| `bundleVersion` | Case-bundle format version. This is currently `1`. |
| `schemaVersion` | Local bundle envelope version. This is currently `1`. |
| `evidenceSchemaVersion` | Verdict evidence schema version included for compatibility context. New exports use `2`; imports accept `1` or `2`. |
| `caseId` | Browser-generated local case identifier. It is not a server identifier or authentication value. |
| `title` | Sanitised case title. |
| `notesText` | Sanitised plain-text notes. |
| `generatedAt` | ISO timestamp at which the export was generated. |
| `pins` | Allowlisted local pin snapshots. Numeric `confidence` fields retain their same-level uncalibrated label, reason-code grade, reason and calibration state, including in provenance decisions. Legacy pins use the same reason-code mapping on export; a different historical decision with missing source-specific evidence is explicitly marked unavailable. |
| `captures` | Allowlisted capture metadata for pins/case URLs. |
| `analyst` | Optional additive analyst workspace object. New exports include version 3, including an empty workspace. |
| `notes` | Informational v1 string, not the note text store. It states that screenshots are omitted, records the page-at-check-time limitation, and qualifies status-confidence fields. |

Unknown fields are not part of v1 and are dropped during bundle construction
and import-style validation. Each read is allowlisted rather than passed through:
the exporter does not retain arbitrary result, capture or DOM fields. This is
additive in the sense that a future bundle version may add fields, but v1 readers
do not preserve or interpret unknown v1 fields.

The optional `analyst` field is an additive extension of bundle v1; the bundle
and envelope version numbers remain `1`. A reader from before the analyst
extension ignores and drops this field and pin analyst fields when it imports
and re-exports a bundle. That downgrade is lossy: analyst requirements, actions,
grades, dispositions, ACH, clusters, tasks, dismissals and handling markings are
not preserved by old readers. Absence of `analyst` is valid and means the bundle
came from a pre-extension reader.

## Local IDs

`caseId` is generated locally for the browser case. Pins have a local pin ID and
captures have a local capture ID; these IDs correlate browser records only. They
do not identify a server case, authenticate an owner, deduplicate on a server or
create remote access.

IDs may be missing or invalid in older browser records. A v1 reader/exporter
must generate a local ID when required and must not claim that an absent ID was
stored remotely. The implementation makes no server request for an ID or for
case resolution.

## Sanitisation

Case title and note text are sanitised before export. The title is capped at
200 characters and `notesText` is capped at 100000 characters. Rich note HTML is
reduced to the allowed note elements and attributes are removed; plain text is
derived without script, event-handler, stylesheet or untrusted markup payloads.
Pin and capture fields are reconstructed from allowlisted values only.
Rich notes remain formatted in browser storage, capped at 100 KiB; oversized
notes are not saved, and previously saved oversized notes require confirmation
before replacement.

URLs are retained only when safe: HTTP(S) values pass, while unsafe or malformed
values are withheld. Profile enrichment is allowlisted rather than copied
through: profile display fields, a safe picture URL, up to 100 safe profile
links and up to 100 linked-account objects may be retained. Unknown objects,
functions and future fields are dropped.

Captured account IDs are included in pinned profile enrichment with their
source namespace, field path, stability classification and capture time when
available. They are opaque platform data, not proof of a person's identity.
Older readers may discard the additional provenance. Rechecks use the local
case and current scan only; no case or comparison is stored on the server.

This sanitisation is for safer local export/import, not an authenticity,
encryption or identity guarantee. Markdown rendering strips control characters,
escapes Markdown syntax and emits only safe HTTP(S) links. CSV rendering quotes
and escapes fields and prefixes spreadsheet-formula-leading text to prevent
formulas. JSON remains structured data, never executable content. Capture/link
previews display only safe HTTP(S) links and use `noopener noreferrer`;
unsafe URL-like text is withheld or shown as text.

The JSON may contain personal information; it is stored wherever the browser
or operator chooses and must be handled as untrusted data on import.

## Analyst ACH extension

The optional `analyst` object was version `2` in slice 2 and adds an additive
`ach` worksheet. Slice 3 writes version `3` and retains bundle and envelope
versions `1`. ACH includes sparse
ratings, diagnosticity, hypothesis notes, assumptions and sensitivity entries.
It never changes evidence or verdict fields.

Imports regenerate pin IDs and remap ratings, diagnosticity, assumption basis
pin IDs, sensitivity target IDs and ACH action payloads. Unmapped or orphan pin
references follow slice-1 null/unlinked behavior. ACH imports merge locally:
rating and diagnosticity conflicts keep the local value and are counted,
hypothesis notes keep local text, assumptions/sensitivity are deduplicated and
id collisions are regenerated with references fixed. The complete merged state
must satisfy action, byte-size and ACH structural caps before any mutation;
failed imports leave pins, captures, analyst state and storage unchanged.

`ach_cleared.before` snapshots are remapped with the same pin-ID and entry-ID
rules. Older readers ignore additive fields they do not know; a pre-slice-3
read/re-export can therefore downgrade and drop later fields.

## Analyst slice-3 fields

The version-3 analyst object adds case handling and note, up to 100 cluster
registry entries, up to 200 manual-check tasks, up to 200 recommendation
dismissals, and up to 200 cluster-suggestion dismissals. Pins may include
`analystCluster: {id,label}`, `analystHandling`, and
`analystHandlingNote`; null or absent means unclustered/unmarked. Handling
codes are `shareable`, `share_with_conditions`, and `local_only`; markings are
not encryption. `local_only` is most restrictive, followed by conditions,
shareable, and unmarked.

Redacted bundle exports carry `analyst.redaction` with
`excludedLocalOnlyCount` and `redactedAt`. The marker describes the exported
file and is not retained in the receiving analyst state. Redaction excludes
local-only pins, linked captures, actions targeting those pins or labels, their
ACH pin references, empty clusters, and matching tasks/dismissals. Free-text
title, notes, requirement, hypothesis and action reason fields are not scrubbed.
Import of a marked bundle displays that it is incomplete. Redacted export is
unavailable when the case itself is marked `local_only`.

Imports regenerate pin IDs and remap cluster refs and cluster action snapshots.
Cluster ID collisions with different labels are regenerated; same-label
clusters with different IDs remain distinct. Tasks merge by ID and latest
update, dismissals by key and latest dismissal/restore timestamp. Case handling
merges by most-restrictive-wins and cannot be lowered by import. The 100/200
list caps and the existing 512 KiB / 1000-action caps are checked before import
mutation. Cross-tab analyst state uses a whole-state baseline conflict refusal;
pin-level markings use existing persistence and are visible in another tab on
reload, not through live synchronization.

## Import and limits

An imported file is first bounded by the complete JSON size limit of
**10 MiB**. After parsing and allowlisting, v1 accepts at most **2000 pins**
and **2000 captures**. Imports over these limits are rejected. Title and note text remain subject to
their 200-character and 100000-character caps.

Import merges the bundle's pinned-result and capture lists into the current
browser case, fills missing local IDs locally and does not replace server or
account state. Imported `title` and `notesText` follow the case fields; `notes`
is informational and does not contain note text. Imported notes are appended as
plain text without replacing existing formatting.

When `analyst` is present, it must be version 1, 2, or 3. Its action list may contain at
most **1000** entries; a larger list or unsupported analyst version rejects the
bundle. During import, pin IDs are regenerated as fresh browser-local IDs.
Action `targetPinId` references are remapped to those new IDs; references to
pins absent from the imported bundle are kept as unlinked actions with a null
`targetPinId` and their saved target label. Analyst actions merge by action ID
with the current log. If the deduplicated merged log would exceed **1000**
actions, the whole import is aborted before pins, captures or analyst state are
changed. An imported requirement is adopted only when the current case has no
requirement. Existing analyst actions are never replaced by imported history.

An imported pin is matched to an existing pin when their URLs and names match
and their usernames match or either username is empty. Without an imported URL,
name and username must both match. A match keeps the existing pin, including
its grade, disposition, cluster, and most restrictive handling, and remaps
imported worksheet references to it.
Different non-empty usernames on the same URL remain separate pins.

Pins may carry the allowlisted `analystDisposition`, `analystGrade`,
`analystCluster`, `analystHandling`, and `analystHandlingNote` fields.
These are human-entered analyst assessments and are independent of verdict
status, confidence, reason codes, evidence and provenance; import/export does
not convert one into another. See [Analyst workspace](analyst-workspace.md) for
the exact state shape, enums, action types, and revert rules.

Unknown top-level fields and unknown fields inside pins, captures, notes or
provenance are dropped. Allowlisted pins and captures are reconstructed rather
than copied through. Values outside the type, size and count rules are rejected
or omitted; import never performs a network request.

## Screenshots and captures

Screenshots are intentionally omitted from the case bundle. Capture objects in
the bundle contain allowlisted metadata and local capture identity only. A
screenshot byte/base64 payload is not part of v1 and must not be added implicitly.
Existing IndexedDB screenshot/export behaviour outside the bundle remains
separate.

Captures do not include an HTTP response archive or a result replay. Captures
may be metadata observations associated with a local case; they are not proof
of page completeness or account identity.

## Export and round trip behavior

The v1 exporter currently round-trips:

- browser-local case ID;
- case title and plain note text;
- locally pinned result snapshots;
- capture metadata and capture IDs;
- the versioned analyst requirement and bounded action log;
- allowlisted provenance and evidence fields for each retained pin;
- the local evidence schema version.

The retained provenance/evidence surface includes the evidence and provenance
schema and classifier versions, catalogue and evidence hashes, handle, metadata
hints hash, observation time,
method/status fields, reason codes, source ID/name/URL/host and the verdict
decision snapshot. `captureId` and `caseId` remain local correlation IDs.
Allowlisted profile enrichment is retained. A pin's allowlisted analyst
disposition is retained only when it is not `unreviewed`; its grade is retained
only when at least one of its four axes is set. New bundle snapshots include
the complete allowlisted analyst state (`analystVersion`, requirement and
actions), even when empty. Safe result/capture URLs and
allowlisted profile picture/profile-link/linked-account fields are retained.
Full response bodies, `bodyHash`, arbitrary extra fields, clue kinds outside
the archive/index allowlist, enrichment outside the profile allowlist and entity
links are not retained.

The v1 exporter does not round-trip screenshot bytes, old unrecognised pin
fields, unknown fields, full response bodies, server session state or
server-side case data. Markdown, CSV and current JSON scan exports use separate
formats and are not imports for this bundle format. Capture metadata previews
remain separate from JSON bundle content. The additive `archiveClues` and
`traceClues` pin fields retain up to 20 validated Wayback and indexed-activity
clues respectively, including provenance and explicit incomplete-coverage
labels; other clue records and clue state are omitted. Analyst actions and
grades do not score clues. An `export` analyst action is appended only after the bundle snapshot
has been built and downloaded successfully, so that action appears in the
next bundle export, never in the bundle that triggered it.

Existing saved pins and captures created before v1 may have different fields or
missing IDs. Conversion is best-effort and must remain loss-aware. No round-trip
compatibility is promised with older saved cases, CSV, markdown or other future
bundle versions until fixtures demonstrate it. Synthetic v1 and v2 bundles
round-trip allowlisted pin provenance without rehashing or upgrading it; new
exports declare evidence schema v2 even when containing v1 pins. Reopening a bundle
must not fetch any URL or rerun classification.

## No fetch or replay

Creating or reading a bundle performs no scan, no browser page fetch, no
`/api/check` request and no paid capture request. It does not prove any result
against the current source. Offline replay and signature/response archival
contracts are separate and are not implemented by this schema.

## Staging and payment status

The bundle is browser-local and staging/production-independent. It does not enable
a staging route or a production feature. Existing staging and production
configuration, secrets and paid controls remain separate.

Bundle creation or import is not a capture purchase, credit debit or checkout
event. No checkout, refund, supplier attempt or wallet settlement leg is proven
by a local bundle. A case/payment integration requires separate operator approval
and the existing paid-enable gate; this document does not overstate billing
control or imply live paid behavior.
