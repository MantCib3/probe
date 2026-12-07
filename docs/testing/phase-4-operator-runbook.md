# Phase 4 operator runbook

## Status

This runbook does **not** yet provide executable B1, B2, or C live launchers.
The existing maintenance command is for enabled, already-admitted instances,
not screening or admission. Do not use it as a substitute. Its daily cap
resets at UTC midnight; it is not a permanent per-batch cap.

The operator runs any future live checks from their own infrastructure. The
assistant sends no live requests. No catalog, public count, deployment, or
paid-path change is authorized by this runbook.

The operator merged the separate nightly fix PR into lab `main`. The scheduler
PR was merged into the fix branch **after** the fix merged to `main`, so its
scheduler changes still need a follow-up PR from the fix branch into lab
`main`. The PROBE implementation PR was merged into staging. None of this is
evidence of a production deployment. The operator console and analyzer
described below are new, separate work.

## Start the console

From a checkout containing these tools, with Node.js 22 or newer and existing
project dependencies installed:

```powershell
Set-Location 'C:\path\to\probe'
node scripts\engine-pilot-console.js
```

Select **1** for the offline test, **2** to analyze private logs, **3** to
see live-check readiness, or **4** to check private setup. There is deliberately no live-start option until
the safety gaps below are implemented.

## Step 0: offline setup test

Preconditions: the code and dependencies are present. This does not require
deployment, admitted instances, real controls, or a real robots policy.

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
node scripts\engine-pilot-dry-run.js
```

Expected: mocked engine tests pass and a JSON summary reports `status:
"passed"`. The test creates a **temporary synthetic** ledger and robots cache,
then removes them. It does not populate or validate the operator's real cache
or prove that production egress is ready. Test output is printed to the
console; no persistent run log is written. Do not treat synthetic policy data
as permission to contact a real host.

For a **new** private ledger, choose a durable, access-restricted directory
outside all worktrees. Never replace or reset an existing ledger:

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '300'
node scripts\engine-ledger-init.js
```

Expected: `Engine ledger initialized.` or `Engine ledger already exists; it
was not changed.` The ledger command writes only the specified ledger. The
daily value shown is an example, not authorization or a B2 lifetime cap.
Initializing a new ledger does **not** import previous requests: a fresh file
cannot enforce the rolling host limit against older Phase 2b, 3a, or B1 work.
Do not begin live work until all relevant historical attempts are accounted
for in a shared durable ledger or another verified, coordinated guard.

To check an existing private ledger, cached policies, and planned paths without
network access, create a private JSON manifest outside the worktree using this
shape. Replace the illustrative values with the actual opaque instance IDs,
origins and request paths; paths can contain handles and must stay private.

```json
{
  "schemaVersion": 1,
  "instances": [
    { "id": "instance-one", "baseUrl": "https://example.invalid", "paths": ["/u/example.json"] }
  ]
}
```

With the same environment variables set above, select console option **4** or
run:

```powershell
node scripts\engine-pilot-preflight.js 'C:\private\probe\preflight-manifest.json'
```

The command reads the existing ledger and cache without changing them, requires
egress off and a positive daily limit, rejects pending ledger entries, and
checks that every listed path is allowed by a fresh origin-bound policy. Its
success output contains counts only. Errors can include private paths or
instance IDs; sanitize them before sharing. A successful preflight does **not**
establish that historical requests are complete, that DNS resolves publicly,
or that any live launcher is ready.

## Step B1: sanitized body capture

**Not runnable with a supported launcher yet.** The required total cap is
60 attempts, including robots reads and local failures, and it is never
refreshed. Only Phase 3a-passed instances are eligible. Prior B1 records
contain 11 ledger attempts and one charged local failure; these must be
preserved and reviewed before any continuation. This accounting alone does
not establish that every historical per-host attempt was included.

The prior capture produced partial sanitized observations, not the complete
set of required source-derived fixtures or a validated resolution of the
previous XenForo false negative. In particular, do not treat its direct
profile result as validating a fallback for that earlier case. There is no
supported B1 command, expected complete output, or complete log schema yet.
Stop until a reviewed launcher can reserve and reconcile the remaining budget,
including history, before sending.

## Step B2: production-egress canary

**Not runnable with a supported launcher yet.** The cap is 300 attempts total,
including robots reads and local failures, never refreshed. The proposed
plan reserves at least 30 of those attempts for diagnostics; the existing
ledger can enforce a configured reserve, but no B2 launcher configures or
enforces it end to end. Run only on the
operator's actual production-egress path, without deploying or enabling
anything just to bypass this requirement. Use fixed pilot-passed instances,
known positives and fresh negatives. Record HTTP 200, 404, 403, 429,
challenge, and network error by engine and egress path; compare with Phase 3a.
The proposed hold threshold is a free-path block rate above 15%.

The existing scheduler and maintenance script are not a canary launcher: they
operate only on admitted instances and impose a daily limit rather than this
total cap. There is no valid command or canary result file to give yet.

## Step C: first admission batch

**Not runnable with a supported launcher yet.** The available options, subject
to a new explicit operator "go C" and cap, are:

| Batch | Approximate candidates | Total attempt cap |
|---|---:|---:|
| Small | 25 | 600 |
| Full | 50 | 1,500 |

Use DiscourseJson found-only first, starting with the eight Phase 3a passes
and new random draws from the deduplicated pool. Use XenForo found-only unless
the fallback has been validated. Complete the B1 fixture and B2 canary gates
before this step. The current XenForo template is full mode, not a validated
found-only batch implementation.

For each candidate, screen robots, liveness, and identical-body wildcard
behavior, then run battery v1.0: five known positives including two
independently verified, three fixed high-entropy negative shapes, three rounds,
and a final positive re-check in each round. The batch launcher must record
each candidate's classification and every attempt, survive restarts without
refreshing the cap, and prevent incomplete results from being admitted. None
of these steps authorizes a public count change. There is no executable C
command or admission ledger yet.

## All live steps: operator responsibilities

Read and respect each host's robots policy before other requests; re-check the
destination's policy and network guard on robots redirects. Use only free,
public, unauthenticated paths; never bypass blocks or login walls. Wait at
least one second between requests to a host, keep each host and instance to
at most 35 attempts in any rolling 30 days, and leave at least one hour
between battery rounds. Stop on repeated 429s or blocks, at the applicable
total cap, or on missing, inconsistent, or unreconciled records. Count local
failures as well as requests, and do not reset a cap after a failure.

The existing guarded paths check fresh origin-bound robots policies, public
addresses, per-instance and per-host spacing and rolling limits **only for
attempts present in their shared ledger**. They also reserve ledger entries
before transport and enforce a configurable **daily** limit. Battery checks
hold redirects, use no credentials or retries, and enforce round spacing.
Robots retrieval permits at most one network-error retry. The ledger also has
an experimental lifetime batch reservation limit, but no live launcher uses
it yet. It depends on a stable batch ID, a shared ledger, and an accurate
prior-attempt count; it does not prevent a caller from selecting another ID
or ledger, import history, or log every failure before the ledger is opened.
Do not treat it as a complete B1/B2/C cap or authorization to begin.

## Analyze private logs

Use console option **2**, or run:

```powershell
node scripts\engine-pilot-report.js --ledger 'C:\private\probe\step-ledger.jsonl' --events 'C:\private\probe\extra-attempts.jsonl' --results 'C:\private\probe\candidate-results.json' --cap 300 --out 'C:\private\probe\report.json'
```

`--events` and `--results` may be omitted if unavailable; omitted information
is not inferred. The report file must not already exist. The tool reads the
entire supplied ledger and extra-attempt log. For ledger entries recorded with
the experimental batch reservation option, `--batch BATCH_ID` limits the cap
comparison and status counts to that batch while retaining the full ledger for
host-load reporting. Without `--batch`, provide step-specific records when
comparing a step cap. A report-only filtered ledger is **not** a replacement
for the full historical ledger used to enforce host limits.
Without an additional-attempt log, with a nonzero reserved prior count, or
with unreconciled ledger entries,
`withinCap` is null unless the recorded count already exceeds the cap. Even a
true result cannot prove every attempt was supplied. Nonzero prior counts
require separate reconciliation; the report cannot match them to individual
historical attempts. When accounting is incomplete, the total is a lower
bound and the remaining budget is unknown unless already exhausted. Batch
status counts do not include external history.
Keep private inputs out of source control and restrict access to them.

The optional `--observations` argument reads private JSONL observations that
are matched to completed attempts by `attemptId`. Its aggregate output contains
only allowlisted response classes, detection rules, field names and types,
cause candidates, and normalized software/CDN hints. Fingerprints, raw bodies,
URLs, and instance IDs are not copied into the report. An observation contains
`attemptId`, `networkPath` (`local`, `production`, or `unknown`), `pageKind`
(`primary`, `alternate`, or `other`), and `classification` with a recognized
`type` and `rule`. It may contain an `inventory` from the offline observation
helper, `totalMs`, and normalized `facts`; diagnostic attempts require an
allowlisted `diagnosticReason`. Missing observations are counted explicitly.
This is a report input format, not a live capture command: no launcher
currently creates this file. With `--batch` and a shared observation log, all
observations are validated against the shared ledger, but only that batch's
observations are aggregated.

The offline capture-store helper encrypts body prefixes of at most 32 KiB
using AES-256-GCM and refuses worktree locations. It requires a separate
32-byte key and deletes only its own expired records. With
`PROBE_ENGINE_CAPTURE_DIR` set to the absolute private directory and
`PROBE_ENGINE_CAPTURE_KEY_BASE64` supplied securely from the operator's secret
store, the cleanup command is:

```powershell
node scripts\engine-pilot-purge-captures.js
```

It prints the number removed and fails if it cannot authenticate a capture.
Optional recorder hooks exist in the guarded robots and battery transports,
but no live launcher configures them. Cleanup is not automatically scheduled. Until an
operator schedules and verifies regular cleanup, expired encrypted files may
remain on disk; do not treat this as a complete 30-day deletion solution.
Windows file mode bits alone do not establish a private ACL; protect the
storage directory and key with OS access controls. Never paste the key.

Candidate results use a JSON array, or an object with an `instances` or
`candidates` array. Each entry must have `engineId` (`discourse-json` or
`xenforo`) and `status` (`passed`, `failed`, `held`, or `not_reached`).
Failed or held entries also require `failureClass`: `robots`, `dead`,
`parked`, `wildcard`, `login_wall`, `insufficient_positives`, `marker_failure`,
`blocked`, `rate_limited`, `challenge`, `network_error`, `round_spacing`,
`fixture_failure`, or `other`. Do not put identifiers in those fields.
Additional-attempt JSONL can contain ledger-style `attempt` and `outcome`
events, plus `local_failure` events with a positive `attemptsCharged`.

The report includes attempt reconciliation, aggregate per-host loads,
status and block rates, candidate outcomes, 95% Clopper-Pearson intervals,
and descriptive forecasts for 226 and 950. It does not emit host keys,
handles, or instance identifiers. It cannot infer candidate outcomes from HTTP
status alone, missing request history, or absent local failures. It does not
produce a screening-inclusive forecast while candidates remain not reached.
Selected Phase 3a passes and non-random samples bias yields and forecasts;
they are not guarantees.

## Pause and disable

Set `PROBE_ENGINE_EGRESS_ENABLED` to `0` or remove it from every process and
deployment configuration, then restart those processes so the change takes
effect. For this PowerShell session:

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
```

Pause the lab scheduled task or workflow using its existing administration
controls if necessary. Turning off engine egress prevents its gated engine
refresh and maintenance steps; the rest of the lab nightly may still make
its normal requests. Stop an active run through its operator process or job
controls and check for pending ledger entries before restarting. Preserve
ledger, cache, state, and cap history. Do not delete locks until confirming
that no process holds them.

## What to send back

Review the generated `report.json` and paste **only its contents**, together
with the step name, cap, whether the run completed, and any non-identifying
notes. Do not paste raw ledgers, controls, caches, request logs, response
bodies, usernames, URLs, hostnames, IDs, host hashes, or private paths. Do
not paste tool errors without first removing any private path or identifier.
The analyzer intentionally rejects unrecognized engine and failure-class
values rather than copying arbitrary text into the report.

## Not built or demonstrated

- An operator-facing live B1/B2/C launcher and fully integrated per-batch cap.
- An end-to-end live launcher that configures and verifies one-pass capture,
  a diagnostics executor, and an automatic capture-retention job. The ledger's
  optional diagnostic reserve is not a complete phase-level safeguard.
- Complete request headers, timing, redirect-chain, TLS/certificate, metadata
  and username-rule capture. The offline taxonomy and aggregate analyzer are
  heuristics; they cannot establish every class or cause from arbitrary pages.
- Complete source-derived B1 fixtures, privacy inventory, and XenForo
  false-negative fallback validation.
- A production-egress B2 result.
- Candidate discovery, screening and restart-safe admission orchestration for C.
- Historical attempt import/reconciliation across all relevant phases and
  egress replicas. The global daily setting cannot prove this.
- A real-target robots cache populated by the offline test; only a synthetic
  cache was exercised.
- The battery implementation changed to accept pause checks, changing its
  script hash; any future admission evidence must match the new hash.
