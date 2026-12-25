# Browser-local analyst workspace (slices 1–3)

Slice 1 adds a requirement header, a typed append-only action log, and three
independent human grading axes to the existing browser-local case. Analyst data
is stored on the pins and in local browser storage, included in case bundles,
and included in Markdown exports. It does not change the evidence schema or
bundle version numbers.

This is an audit aid for human review, not a verdict engine. Analyst judgements
never alter a PROBE verdict, its evidence, or its provenance.

Slice 3 adds browser-local next-probe recommendations, human-assigned
independence clusters, and handling markings. The combined workspace writes
`analystVersion: 3`; versions 1 and 2 migrate by adding empty slice-3 fields.
Bundle and schema versions remain 1. Older readers drop the new slice-3 fields,
including local-only markings, on read/re-export; this downgrade is lossy.

## Data model

The in-memory and persisted workspace has this exact top-level shape:

```js
{
  analystVersion: 3,
  requirement: null, // or the requirement object below
  actions: [],       // oldest to newest; at most 1000
  ach: {},           // slice-2 worksheet
  caseHandling: null,
  caseHandlingNote: "",
  clusters: [],
  nextProbeTasks: [],
  nextProbeDismissals: [],
  clusterSuggestionDismissals: []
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
  field: "disposition" | "grade" | "requirement" | "cluster" |
         "handling" | "case_handling" | "next_probe" || null,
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
  analyticalConfidence: "high" | "moderate" | "low" | "cannot_judge" || null,
  gradedAt: "ISO timestamp"
};
```

An ungraded axis is `null`; `cannot_judge` is an explicit human judgement and
is not the same as ungraded. A grade with all three axes unset is represented
as `null`. A grade has no total, average, rank, colour, or composite score.
The `analyticalConfidence` axis is a human assessment rating, not a source
status-confidence value. Source status confidence applies to one source only
and does not show that accounts belong to the same person.
Legacy same-person probability grades and same-person hypotheses are ignored
when workspace data is normalised or exported.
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
- The three axes remain separate in storage, UI, bundle and Markdown. No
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
capped at **1000 actions**. Slice-3 lists are capped at 100 clusters, 200
tasks, 200 recommendation dismissals, and 200 suggestion dismissals. A
mutation or import that exceeds a list cap is refused rather than silently
evicting existing records. A save that exceeds either storage cap fails without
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
- `sanitiseAnalystState(value)` returns the allowlisted v3 workspace while
  preserving all requirement, action, and ACH data from earlier slices.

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
include top-level `analyst` at version 3, even when empty. Pins include
`analystDisposition` only when it is not
`unreviewed`, and `analystGrade` only when a valid grade is present. Existing
pre-slice pins without these fields remain unreviewed and ungraded. Analyst
grades and dispositions do not change verdict fields.

Bundles accept an absent `analyst` field for compatibility with pre-slice
bundles. A present field may have analyst version 1, 2, or 3; more than 1000 incoming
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
hypothesis notes, assumptions and sensitivity entries. Slice-1 entries migrate
to an empty worksheet. The worksheet is working notes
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

Cross-tab saves include ACH within the complete analyst baseline described
above. Clearing or importing resets the baseline. Older pre-slice-3 readers can
drop later additions; do not use them to re-export a newer workspace.

Structural limits are 200 pin rows, 1,200 rating cells, 200 diagnosticity
entries, six hypothesis notes, 50 assumptions and 50 sensitivity entries.
Pin IDs and entry IDs are at most 128 characters. Text is trimmed before the
1,000/2,000-character caps. The existing 512 KiB analyst-state budget and
1,000-action cap remain unchanged.

Screenshots, response bodies, clues, clue state, clue scoring, entity links,
server sessions and arbitrary unknown fields are not included. Slice 1 neither
creates nor retains clue records and makes no clue, identity or verdict claim.

## Slice 3: recommendations, clusters, and handling

Next-probe recommendations are computed only from current `results[]` entries
with `unknown` or `blocked` status and current `manualResults[]`, deduped by
source key. A pinned source, an active dismissal, or an open task for the
current normalised username excludes it. Manual-only sources have no separate
browser flag, so there is no manual-only bonus or special base reason; the real
unknown/blocked status and reason are retained. The candidate pool is empty
until there is a scan and username. No catalogue lookup or network activity is
used. Ranking may use candidate status/category and human pin disposition,
grade-presence, and ACH coverage; it never uses clues, confidence, enrichment,
or a composite score. The current ACH shape supports branch 2: when any human
rating exists and the candidate category has no rated pin, a reason notes the
coverage gap. Empty ACH silently disables that reason. Internal points are
ordering-only and are not persisted, exported, or displayed. Ties use category,
name, then source key in code-unit order; the UI shows at most ten candidates.
Tasking creates an analyst task, not a pin or evidence; dismissals persist by
username/source key until restored or cleared.

The pool is the full deduplicated current-scan pool after pin, dismissal, and
open-task exclusions; the UI displays no points and shows at most ten entries.
The ordering heuristic evaluates these reasons in order:

| Ordering points | Condition | Reason |
|---|---|---|
| +30 | Candidate status is `unknown` | Automatic check could not decide (unknown). A manual check may resolve it. |
| +30 | Candidate status is `blocked` | Automatic check was blocked. A manual check may resolve it. |
| +25 | Category has a confirmed pin | Category already has confirmed pin(s); this source could corroborate or contradict them. |
| +20 | Category has neither a `found` nor confirmed pin | No confirmed or found pin yet in category; this would open a new category. |
| +15 | Any ACH ratings exist, but no pin in this category has a rating | Open hypotheses have no rated evidence in category yet; a result here could help discriminate between them. |
| +10 | Category has a graded pin and no confirmed pin, with a `found` pin present | Category has graded pin(s) under review but none confirmed. |

Category equality is exact. The +25/+20/+10 category rules are mutually
exclusive; ACH contributes only when ratings exist and never creates candidates.
Ties sort by category, name, and source key using code-unit comparison. A manual
entry that duplicates a result entry wins its label/status; if statuses differ,
both status facts are noted. Manual-only status has no separate flag and gets no
extra bonus. The six-hypothesis ACH worksheet is always open, so the coverage
gap uses the sparse per-pin ratings directly.

Clusters are analyst-assigned possible-origin groups, not claims that pins are
the same person or account. A singleton cluster is how an analyst records an
independent origin. Summary counts distinguish pins from clusters and warn
about unclustered confirmed pins or confirmations concentrated in one cluster.
Shared-host, shared account ID, linked-account, and profile-link suggestions
are derived signals only; each requires explicit confirmation, and confirming
assigns cluster labels without merging pins. Empty clusters may be renamed but
are not deleted in this slice.

Suggestion bases use only existing pin data: exact lowercase URL hostname,
shared non-empty `profile.accountId` on the same source without displaying the ID, a verified
linked-account reference, or a profile link whose host and username path match
the other pin. A profile link that only points to a common host is insufficient.
Suggestions spanning existing clusters are flagged and require the analyst to
choose a destination. Suggestions are never stored; only dismissals persist.
Confirmation records each assignment but saves the analyst changes together; a
refused save leaves the cluster registry and pin assignments unchanged.

Handling is `shareable`, `share_with_conditions`, or `local_only`; null means
unmarked and is not clearance to share. Restrictiveness is local-only, then
conditions, then shareable, then unmarked. Markings are handling instructions,
not encryption. Full bundle and Markdown exports pass through an inline
checkpoint when local-only or conditions markings apply. A redacted export
removes local-only pins, associated captures, pin-targeted actions, ACH pin
references, empty clusters, and matching tasks/dismissals; the bundle records
an excluded-item count and timestamp. Requirement text, notes, hypothesis and
other free text are not scrubbed and may mention excluded items; review before
sharing. A case marked local-only cannot be redacted. CSV and scan JSON exports
are not handling-checked case exports.
Capture exclusion checks URL, pin ID and capture ID keys as well as capture
metadata. The checkpoint appears only when an export is attempted.

Recommendation task/dismissal, cluster, and handling actions are append-only;
reverts restore the latest state for a field. Cluster create/rename actions are
not revertible; rename back or unassign pins instead. Clearing saved analyst
work also clears slice-3 lists and markings but leaves case title and notes.

| Slice-3 list | Maximum |
|---|---:|
| Cluster registry | 100 |
| Manual-check tasks | 200 |
| Recommendation dismissals | 200 |
| Cluster-suggestion dismissals | 200 |

The existing 512 KiB serialized-state and 1000-action caps also apply.

## Deliberately out of scope

No server storage, routes, API calls, paid behavior, automatic source checking,
clue input, identity merging, composite score, branching/replay, or
evidence/clue/partner schema changes are part of these slices.
