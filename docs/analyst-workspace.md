# Browser-local analyst workspace (slices 1–2)

Slice 1 adds a requirement header, a typed append-only action log, and four
independent human grading axes to the existing browser-local case. Analyst data
is stored on the pins and in local browser storage, included in case bundles,
and included in Markdown exports. It does not change the evidence schema or
bundle version numbers.

This is an audit aid for human review, not a verdict engine. Analyst judgements
never alter a PROBE verdict, its evidence, or its provenance.

## Data model

The in-memory and persisted workspace has this exact top-level shape:

```js
{
  analystVersion: 1,
  requirement: null, // or the requirement object below
  actions: []        // oldest to newest; at most 1000
}
```

It is persisted as JSON in localStorage key `probe_case_analyst_v1`. The
requirement is `null` or:

```js
{
  decision: "string, at most 1000 characters",
  deadline: "YYYY-MM-DD" || null,
  stopCriteria: "string, at most 2000 characters",
  updatedAt: "ISO timestamp"
}
```

The deadline must be a real calendar date. A requirement whose decision,
deadline and stop criteria are all empty is treated as `null`.

Each action has this shape:

```js
{
  id: "local action ID, at most 200 characters",
  at: "ISO timestamp",
  type: "confirm" | "reject" | "exclude" | "include" | "annotate" |
        "grade" | "requirement" | "export" | "import" | "revert",
  targetPinId: "pin localId, at most 200 characters" || null,
  targetLabel: "source and handle snapshot, at most 300 characters",
  reason: "text, at most 1000 characters",
  field: "disposition" | "grade" | "requirement" || null,
  prev: "sanitised prior value" || null,
  next: "sanitised new value" || null,
  reverts: "action ID, at most 200 characters" || null
}
```

Action IDs and pin references are local correlation IDs, not account or server
identifiers. The `targetLabel` snapshot keeps the log understandable if a pin
is later removed or expires; for a pin it snapshots `SourceName @username`,
and is empty for case-level actions. `prev` and `next` are disposition enum
values when `field` is `disposition`; grade objects or `null` when it is
`grade`; requirement objects or `null` when it is `requirement`. They are both
`null` for `annotate`, `export` and `import`. A `revert` links to its original
action with `reverts`.

The pin stores analyst-specific state separately from verdict fields:

```js
pin.analystDisposition =
  "unreviewed" | "confirmed" | "rejected" | "excluded";

pin.analystGrade = null || {
  sourceReliability: "high" | "moderate" | "low" | "cannot_judge" || null,
  observationCredibility:
    "confirmed" | "probable" | "possible" | "doubtful" |
    "cannot_judge" || null,
  samePersonProbability:
    "almost_certainly_not" | "highly_unlikely" | "unlikely" |
    "realistic_possibility" | "likely" | "highly_likely" |
    "almost_certain" | "cannot_judge" || null,
  analyticalConfidence: "high" | "moderate" | "low" | "cannot_judge" || null,
  gradedAt: "ISO timestamp"
};
```

An ungraded axis is `null`; `cannot_judge` is an explicit human judgement and
is not the same as ungraded. A grade with all four axes unset is represented
as `null`. A grade has no total, average, rank, colour, or composite score.
Pins saved before this feature may omit both analyst properties and are read
as `unreviewed` and ungraded.

## Human-judgement invariants

- Grades, dispositions, requirement text and annotations are entered by a
  human. None is inferred from verdict status, confidence, reason codes,
  enrichment, evidence, provenance, or clues.
- Analyst state never decides or corrects a verdict. It must not mutate
  `pin.status`, `pin.confidence`, `pin.reasonCodes`, `pin.evidence`, or
  `pin.provenance`. Removing analyst state leaves those verdict fields
  unchanged.
- `found`, `not_found`, `unknown`, `blocked`, deleted and manual pins can all
  be graded and dispositioned. In particular, `unknown`, `blocked` and
  `not_found` remain distinct.
- The four axes remain separate in storage, UI, bundle and Markdown. No
  combined score, average or ranking is calculated.
- `excluded` is a review disposition, not deletion or verdict suppression.
  Excluded pins remain visible and are still exported.
- Analyst text is untrusted input. Storage, import and export reconstruct
  allowlisted fields, drop unknown keys, and apply the existing control
  stripping and output escaping.
- The log is append-only. Actions are not edited or deleted; a correction is
  represented by a new action.

## Local storage and limits

Analyst state is browser-local JSON in localStorage under
`probe_case_analyst_v1`; it is not stored on a server and requires no network
request. `probe_case_analyst_v1_backup` is reserved for preserving unreadable
stored data. No IndexedDB version or store change is required: grade and
disposition fields persist with each pin through the existing `pinStore`.

The serialized analyst state is capped at **512 KiB**, and the action log is
capped at **1000 actions**. A save that exceeds either cap fails without
truncating the live log; the caller rolls back the attempted mutation and
shows a warning to export the case bundle first. A localStorage write failure
also returns failure and asks the operator to export the case.
These limits are `ANALYST_MAX_STORAGE_BYTES = 512 * 1024` and
`ANALYST_MAX_ACTIONS = 1000`; `ANALYST_STORAGE_KEY` is
`'probe_case_analyst_v1'`.

Before saving, the browser reconciles the current stored action list with the
in-memory list by action ID, retaining both tabs' distinct actions. If both
tabs changed the requirement from the same saved value to different values,
the later save is refused with a warning instead of replacing the other tab's
requirement. This is a localStorage read/merge/write safeguard; it does not
provide a cross-tab transaction.

If existing state cannot be parsed or sanitised, its raw value is copied to
`probe_case_analyst_v1_backup` only if that backup key is absent. The app warns
that it preserved the unreadable log and starts with an empty in-memory
workspace. It must not overwrite the original stored value until the first
successful analyst mutation.

State is reconstructed through the single sanitisation path:

- `sanitiseAnalystGrade(value)` returns a valid grade or `null`.
- `sanitiseAnalystRequirement(value)` returns a valid requirement or `null`.
- `sanitiseAnalystAction(value)` returns a valid action or `null`.
- `sanitiseAnalystState(value)` returns
  `{analystVersion: 1, requirement, actions}`.

`ANALYST_AXES`, `ANALYST_ACTION_TYPES` and `ANALYST_DISPOSITIONS` are the
frozen closed-enum definitions used by the UI and sanitizers. Invalid enum
values are not accepted.

These are used for storage load, bundle build and parse, and Markdown export.
The state sanitiser drops invalid actions, keeps the first occurrence of a
duplicate ID, sorts by timestamp stably, and retains only the newest 1000
entries as a defensive backstop. The live save and bundle import paths check
limits before mutation, so this backstop does not silently truncate live
history.

`loadAnalystState()` returns the sanitized state and never throws.
`saveAnalystState()` returns `true` on success and `false` on a size or
storage failure.

## Mutations and revert

Only the analyst mutation helpers write analyst state:

- `recordAnalystAction({type, pin, reason, field, prev, next, reverts})`
  creates a locally identified, timestamped action, appends it and saves.
  Success returns the action; save failure removes the appended action and
  returns `null`, so the caller can roll back its state change.
- `setPinDisposition(pin, disposition, reason)` accepts only a disposition
  enum and is a no-op if unchanged. `confirmed`, `rejected`, `excluded` and
  `unreviewed` map to action types `confirm`, `reject`, `exclude` and `include`.
- `setPinGradeAxis(pin, axis, value)` accepts only an axis and its enum value,
  updates one axis and `gradedAt`, and records the before/after grade.
- `saveRequirement({decision, deadline, stopCriteria})` sanitises the header,
  does nothing if unchanged, and logs its before/after values.
- `annotatePin(pin, text)` records a non-empty annotation in the action
  reason; `pin` may be `null` for a case-level note. It does not mutate a pin.
- `revertAnalystAction(actionId, reason)` records an inverse action; it never
  erases or edits the original.

Confirm, reject, exclude and annotate require a non-empty human-provided
reason. Cancelling or submitting empty text makes no change and logs nothing.
Grading requires no prompt. Revert reason is optional; cancelling the prompt
aborts the revert.

A revert is allowed only if the target action exists, changes a state field,
has not already been reverted, and is the **most recent state-changing action
for the same target and field**. It restores the prior disposition, grade or
requirement and appends a `revert` action referring to the original action.
This latest-only rule prevents out-of-order undo from making the audit history
misrepresent the current state. An action for an absent pin can still be
reverted in the log, but cannot change that removed pin. An annotation, export
or import action has no state field and cannot be reverted.

## Case bundle and Markdown behavior

New case bundle exports keep `bundleVersion: 1` and `schemaVersion: 1` and
include top-level `analyst: {analystVersion: 1, requirement, actions}`, even
when empty. Pins include `analystDisposition` only when it is not
`unreviewed`, and `analystGrade` only when a valid grade is present. Existing
pre-slice pins without these fields remain unreviewed and ungraded. Analyst
grades and dispositions do not change verdict fields.

Bundles accept an absent `analyst` field for compatibility with pre-slice
bundles. A present field must have `analystVersion: 1`; more than 1000 incoming
actions is rejected. Import generates fresh local IDs for pins and remaps
action `targetPinId` references from old to new pin IDs. If a referenced pin
is not in the imported bundle, the action is kept with `targetPinId: null` and
its saved target label. Actions merge by ID and timestamp into the existing
log. The imported requirement is adopted only when the current case has none.
If the deduplicated merged action log would exceed 1000 actions, the entire
import is aborted before any pins, captures or analyst state are changed.

Older bundle readers do not know the additive `analyst` and pin analyst
fields. They drop these unknown fields when reading and re-exporting, so a
round trip through an old reader loses the requirement, actions, grades and
dispositions. The bundle version is not bumped for this additive extension;
readers should treat unknown fields as lossy, not as preserved.

After a case bundle is successfully built and downloaded, an `export` action
is recorded locally. Because the snapshot is already complete, that action
does **not** appear in the bundle that triggered it; it appears in the next
bundle. A successful import similarly records an `import` action with the
counts merged. If either event cannot be logged, the export or import itself
still succeeds and a warning is shown.

Markdown includes the requirement when present, lists the analyst log oldest
to newest, and adds each set grade axis and disposition as separate pin
annotations. All text passes through Markdown escaping. CSV and JSON scan
exports are unchanged and are not case bundle formats.

## ACH worksheet

Slice 2 stores `analystState.ach` with sparse pin ratings, diagnosticity,
hypothesis notes, assumptions and sensitivity entries. `analystVersion` is `2`;
slice-1 entries migrate to an empty worksheet. The worksheet is working notes
and never modifies verdict, evidence, provenance, confidence or reason codes.

The six hypotheses remain in fixed canonical order. Ratings and diagnosticity
are human-entered only. Diagnosticity is not derived from ratings or grade axes.
The summary counts only current pins and shows inconsistent, strongly
inconsistent, consistent, neutral/not applicable and unrated counts in canonical
order. It has no score, ranking or leading-hypothesis language.

ACH mutations use exact append-only action types and before/after payloads.
Undo follows slice 1's stable per-field semantics: a change is revertible only
when no later unreverted action touches the same field key. A later action on
another field does not block undo. Requirement, disposition and grade undo
retain their existing slice-1 semantics.

Cross-tab saves use a combined requirement plus ACH baseline. A stored edit
from another tab is refused instead of overwritten. Clearing or importing
resets the baseline. An older slice-1 tab can still downgrade and drop ACH;
that limitation is documented for operators.

Structural limits are 200 pin rows, 1,200 rating cells, 200 diagnosticity
entries, six hypothesis notes, 50 assumptions and 50 sensitivity entries.
Pin IDs and entry IDs are at most 128 characters. Text is trimmed before the
1,000/2,000-character caps. The existing 512 KiB analyst-state budget and
1,000-action cap remain unchanged.

Screenshots, response bodies, clues, clue state, clue scoring, entity links,
server sessions and arbitrary unknown fields are not included. Slice 1 neither
creates nor retains clue records and makes no clue, identity or verdict claim.

## Deliberately out of scope

This slice does not include ACH hypotheses, same/different/impersonation
worksheets, independence clusters, next-probe recommendations, markings or
handling codes, branching or replay. It adds no server storage, routes, API
calls, paid behavior or evidence/clue/partner schema changes.
