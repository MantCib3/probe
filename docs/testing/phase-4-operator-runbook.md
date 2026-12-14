# Phase 4 operator runbook

## Status

B1 and B2 have an operator-confirmed, one-instance/one-round launcher. C has
a fixed-cap, one-candidate-step runner; it records results but does not
automatically admit or enable candidates. The existing
maintenance command is for enabled, already-admitted instances, not screening
or admission. Do not use it as a substitute.

Live checks are run by the operator, or by the operator's assistant (Muse) from a machine with probe-lab access, using the capture key from the operator secret store. The assistant sends live requests only within the caps in this runbook (B1 120 lifetime, B2 300 lifetime, C 600/1,500 per batch). After each run, the ledger is committed back to probe-lab so cap accounting stays single-sourced.
No catalog, public count, deployment, or paid-path change is authorized by this runbook.

The operator merged the separate nightly fix PR into lab `main`. The scheduler
PR was merged into the fix branch **after** the fix merged to `main`, so its
scheduler changes still need a follow-up PR from the fix branch into lab
`main`. The PROBE implementation PR was merged into staging. None of this is
evidence of a production deployment. The operator console, launcher, and
analyzer are separate tools; their mock tests do not demonstrate live readiness.

## Start the console

From a checkout containing these tools, with Node.js 24 or newer and existing
project dependencies installed. CI and deployment use Node.js 24.11.1:

```powershell
Set-Location 'C:\path\to\probe'
node scripts\engine-pilot-console.js
```

Select **1** for the offline test, **2** to analyze private logs, **3** to
see live-check readiness, **4** to check private setup, **5** to launch one
operator-confirmed B1/B2 round, or **6** for one Block C candidate step.

## Step 0: offline setup test

Preconditions: the code and dependencies are present. This does not require
deployment, admitted instances, real controls, or a real robots policy.

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
node scripts\engine-pilot-dry-run.js
```

Expected: mocked engine tests pass and a JSON summary reports `status:
"passed"`. The test creates temporary synthetic state and removes it. It does
not populate or validate the operator's real cache or prove that production
egress is ready. Output is printed to the console; no persistent run log is
written. Do not treat synthetic policy data as permission to contact a real
host.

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

It should report `supportedLiveSteps: ["B1", "B2", "C"]`; that identifies the
available code paths, not a finding that the operator's live prerequisites
are satisfied.

## Step B1: sanitized body capture

**Cap: 60 total B1 attempts, never refreshed.** Robots reads and attempts
ending in local failures count. The launcher imports the fixed 12 prior B1
attempts (11 ledger attempts plus one charged local failure) into its cap
accounting; this leaves at most 48 new B1 attempts. It also checks that the
four audited historical logs and prior B1 ledger are attested in the same
durable ledger. Do not use a different ledger, reset it, or change the batch
ID.

Preconditions:
- Run Step 0, including the offline preflight, with egress disabled.
- Have the exact four audited logs (396, 650, 650, and 199 records) and the
  prior B1 ledger in private storage. Reconcile/verify their provenance before
  importing. The importer refuses missing, changed, or mismatched history.
- Create or use the shared, durable private ledger, initialize it only if it
  does not already exist, and populate a fresh private robots cache from
  operator-verified policy data. The launcher itself does not fetch or refresh
  robots policy.
- Have private controls, a private manifest for one Phase 3a-passed instance,
  a 32-byte capture key, and private locations for observations, encrypted
  captures, pause marker, and launch lock. B1 uses the local free path.
- Confirm actual historical host load separately. The importer accounts for
  audited attempt records, but cannot prove there are no other logs or egress
  replicas.
- Historical logs may include public HTTP or HTTPS attempts; import records
  account for host load only and do not send requests. Live launcher transport
  remains HTTPS-only.

First import/reconcile history, with **egress off**. Substitute the actual
private paths; the filenames and audited record counts are validated:

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
node scripts\engine-pilot-import-history.js `
  --ledger 'C:\private\probe\engine-ledger.jsonl' `
  --attestation 'C:\private\probe\history-attestation.json' `
  --b1-ledger 'C:\private\probe\prior-b1-ledger.jsonl' `
  --phase2b-final 'C:\private\probe\phase-2b-final-request-log.json' `
  --phase2b-first 'C:\private\probe\phase-2b-request-log.json' `
  --phase2b-rerun 'C:\private\probe\phase-2b-rerun-request-log.json' `
  --phase3a 'C:\private\probe\phase-3a-request-log.json'
```

Expected output includes `status: "passed"`, `networkRequests: 0`, and
`records: 1906`; it writes the imported attempts to the private ledger and
attestation. Keep both private.

Set the following environment for the launcher, using real private paths.
`PROBE_ENGINE_CAPTURE_KEY_BASE64` must come from the operator's secret store;
never put the key in a manifest, command history, or pasted report. Set the
daily cap to no more than the step cap; it is an additional UTC-day guard, not
the lifetime cap.

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '1'
$env:PROBE_ENGINE_NETWORK_PATH = 'local'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '120'
$env:PROBE_ENGINE_CONTROLS_PATH = 'C:\private\probe\controls.json'
$env:PROBE_ENGINE_OBSERVATIONS_PATH = 'C:\private\probe\b1-observations.jsonl'
$env:PROBE_ENGINE_CAPTURE_DIR = 'C:\private\probe\captures'
$env:PROBE_ENGINE_CAPTURE_KEY_BASE64 = '<load securely from operator secret store>'
$env:PROBE_ENGINE_PILOT_LOCK_PATH = 'C:\private\probe\b1-launch.lock'
$env:PROBE_ENGINE_PAUSE_FILE = 'C:\private\probe\b1.pause'
$env:PROBE_ENGINE_HISTORY_ATTESTATION_PATH = 'C:\private\probe\history-attestation.json'
```

The candidate is not yet admitted, so the general
`scripts\engine-robots-refresh.js` command will not select it. Refresh its
robots policy from the private B1 manifest with this guarded command:

```powershell
node scripts\engine-pilot-robots-refresh.js --manifest 'C:\private\probe\b1-instance.json'
```

It uses the shared ledger and asks for `RUN B1 ROBOTS` before sending requests.
The ledger enforces the applicable limits for each attempt; it does not reserve
capacity for a later round. Redirects and local failures count against the
same limits. Run it immediately before B1; the cache expires after 24 hours.

The private manifest must contain `schemaVersion: 1` and one `instance`
object matching the engine catalog, with `phase3aPassed: true`. Run one
instance per manifest. Confirm that controls, paths, and robots policy are
correct, then start:

```powershell
node scripts\engine-pilot-run.js --step B1 --manifest 'C:\private\probe\b1-instance.json'
```

At the interactive prompt type exactly `RUN B1` only after verifying the
selected instance and actual route. Expected JSON reports `step: "B1"`,
`networkPath: "local"`, `egressPath: "free"`, completion status, and recorded
checks. The command appends attempt/outcome records to the private ledger and
observations JSONL; raw body prefixes are encrypted in the private capture
directory. A failure after reservation remains charged. Missing capture or
inconsistent evidence stops the round. Stop at 60 lifetime attempts, on pause,
or on a host block/rate-limit signal; do not retry or restart to refresh the
cap. The prior XenForo false-negative is not thereby resolved, and no
unvalidated fallback is enabled.

## Step B2: production-egress canary

**Cap: 300 total B2 attempts, never refreshed; 30 are reserved from ordinary
rounds for diagnostics.** Robots reads and local failures count. The current
launcher enforces the reserve but does not implement a diagnostic executor,
so do not spend the reserved 30 with this launcher or treat them as generally
available. Use only a Phase 3a-passed instance with reviewed, current B1
fixture evidence and known controls.

Use the Step 0 and private-history preconditions from B1. Before starting,
configure all the same paths and key, but set
`PROBE_ENGINE_NETWORK_PATH = 'production'`,
`PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '300'`, and use B2-specific observation,
lock, and pause paths (for example `b2-observations.jsonl`,
`b2-launch.lock`, `b2.pause`). This variable is an operator-supplied label:
the program does **not** verify the actual network route. The operator must
verify that traffic truly uses the intended production egress before
confirming.

```powershell
node scripts\engine-pilot-run.js --step B2 --manifest 'C:\private\probe\b2-instance.json'
```

The manifest must mark the instance `phase3aPassed: true`; B2 also requires
`b1FixturesValidated: true` and valid, current fixture evidence in the
private controls file. The evidence must include either a source-derived
soft-404 or `sourceDerivedHard404`: a sanitized capture of a real B1 negative
response with `statusCode: 404` and `status: "unknown"` or `"not_found"`,
plus the observed positive contrast `positiveStatusCode: 200` and
`positiveStatus: "found"`. The absence record needs `sourceDerived: true`,
`sanitized: true`, the sanitized capture's 64-hex `sha256`, and a `capturedAt`
no more than 35 days old and not in the future. Do not fabricate evidence.
`blockedResponses` and `redirect` may be omitted if unobserved; when supplied
they must satisfy the validator. The 32 KB read limit and in-limit identity
marker offset remain required. Type exactly `RUN B2` only after confirming the route.
Expected JSON reports B2, production (as a label), free egress, result status,
and checks recorded. Attempts/outcomes and observations go to the private
ledger/JSONL, while captured bodies remain encrypted in the private capture
directory. Compare block rates by engine and egress path; the proposed hold
threshold is above 15%. Stop on pause, cap, repeated 429s, or missing or
inconsistent records. This canary does not deploy or enable the scheduler.

## Step C: first admission batch

**Fixed caps: 600 (small, up to 25 candidates) or 1,500 (full, up to 50).**
The cap is for all C attempts in the shared ledger batch and never refreshes.
Each candidate step performs a robots refresh (including redirects/retry),
one liveness request, two distinct negative controls for identical-200
detection, and at most one battery round per invocation. With one robots read,
screening takes four attempts and three battery rounds take 18; each candidate
uses 22 attempts normally. Robots redirects/retries and local failures count.
The ledger enforces the selected batch cap plus 100 attempts per instance/host
per rolling 30 days.

Preconditions:
- Complete B1 fixtures and B2 canary review; use only Phase 3a-passed
  candidates with reviewed B1 fixture evidence, five positives (two
  independently verified), three high-entropy negatives, and a separate edge
  probe in the private controls file.
- C currently accepts **DiscourseJson found-only only**. XenForo is rejected
  until a validated found-only fallback exists.
- Import/reconcile the same audited history described in B1. The manifest,
  candidate controls, robots cache, ledger, observations, encrypted captures,
  attestation, result log, launch lock, and pause marker must be private and
  outside worktrees. The capture key comes from the operator secret store.
- Use the reconciled shared ledger and the authorized production or GitHub
  Actions egress path. The network-path value is a label, not a network check.

Private manifest shape:

```json
{
  "schemaVersion": 1,
  "batch": "phase4-c-small",
  "candidates": [{
    "phase3aPassed": true,
    "b1FixturesValidated": true,
    "instance": {
      "id": "candidate-one",
      "engineId": "discourse-json",
      "baseUrl": "https://example.invalid",
      "state": "candidate",
      "approved": false,
      "automatic": false,
      "egressPath": "free"
    }
  }]
}
```

For the full option use `"batch": "phase4-c-full"` and the full cap. Provide
at most 25 or 50 unique candidates respectively. Candidate discovery and
random sampling from the deduplicated pool remain the operator's
precondition; this runner does not discover candidates. A manifest can include
unready candidates with `b1FixturesValidated: false`, but the selected
candidate must have that flag set to `true` and current reviewed evidence in
its controls before any request. Run one candidate per command:

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '1'
$env:PROBE_ENGINE_NETWORK_PATH = 'production'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '600'
$env:PROBE_ENGINE_CONTROLS_PATH = 'C:\private\probe\controls.json'
$env:PROBE_ENGINE_OBSERVATIONS_PATH = 'C:\private\probe\c-observations.jsonl'
$env:PROBE_ENGINE_CAPTURE_DIR = 'C:\private\probe\captures'
$env:PROBE_ENGINE_CAPTURE_KEY_BASE64 = '<load securely from operator secret store>'
$env:PROBE_ENGINE_HISTORY_ATTESTATION_PATH = 'C:\private\probe\history-attestation.json'
$env:PROBE_ENGINE_C_ATTESTATION_PATH = 'C:\private\probe\c-manifest-attestation.json'
$env:PROBE_ENGINE_C_RESULTS_PATH = 'C:\private\probe\c-results.json'
$env:PROBE_ENGINE_C_LOCK_PATH = 'C:\private\probe\c-launch.lock'
$env:PROBE_ENGINE_PAUSE_FILE = 'C:\private\probe\c.pause'
node scripts\engine-pilot-admit.js --batch small --manifest 'C:\private\probe\c-manifest.json' --candidate 'candidate-one'
```

Type exactly `GO C SMALL (600)` at the prompt only after reviewing the
manifest and verifying actual egress. For full, use daily cap `1500`,
`--batch full`, manifest batch `phase4-c-full`, and exact confirmation
`GO C FULL (1500)`. The command writes attempts to the shared private ledger,
captures bodies encrypted, writes private observations and candidate results,
and pins the candidate set and batch in a private attestation. Readiness flags
may be updated as evidence is reviewed; candidate identities and batch cannot
change after attestation. It outputs only status/counts and does **not**
modify the catalog or public count.

The first invocation refreshes robots, screens liveness and identical-200
negative bodies, then runs battery round one. Repeat for that candidate only
after at least one hour for each subsequent round; the runner derives progress
from the ledger, observations, and captures and does not repeat completed
checks. Expected interim status is `round_complete`; after round three the
result is `passed` or `failed`. Stop at cap, on pause, repeated host blocks or
rate limits, stale/disallowed robots policy, missing evidence, or ledger
inconsistency. An operator may explicitly retry a `held` or `failed` candidate
in the same batch, ledger, and manifest; complete passing screening slots are
resumed, while failed, errored, or incomplete slots are requested again. No
automatic retries occur. A `passed` result is final and cannot be rerun or
overwritten. A passed candidate is recorded for review only; catalog admission
is separate.

| Batch | Approximate candidates | Total attempt cap |
|---|---:|---:|
| Small | 25 | 600 |
| Full | 50 | 1,500 |

Use DiscourseJson found-only first, starting with Phase 3a passes and random
draws selected by the operator from the deduplicated pool. Do not invoke the
B1/B2 script for C or repurpose its manifest.

## All live steps: operator responsibilities

Read and respect each host's robots policy before other requests; re-check the
destination's policy and network guard on robots redirects. Use only free,
public, unauthenticated paths; never bypass blocks or login walls. Wait at
least one second between requests to a host, keep each host and instance to
at most 100 attempts in any rolling 30 days, and leave at least one hour
between battery rounds. Stop on repeated 429s or blocks, at the applicable
total cap, or on missing, inconsistent, or unreconciled records. Count local
failures as well as requests, and do not reset a cap after a failure.

The guarded paths enforce cached origin-bound robots policy, public-address
checks, per-instance and per-host spacing/rolling limits only for attempts
present in the shared ledger. They reserve attempts before transport, enforce
a configurable daily cap, hold redirects, and use no credentials or retries.
The B1/B2 launcher additionally validates its fixed batch ID/cap, imported
history attestation, and one-round launch lock. These controls still cannot
prove that no attempts are missing from the operator's historical records or
another ledger/egress replica. `PROBE_ENGINE_NETWORK_PATH` is a label, not a
route check. Robots retrieval can make at most one network-error retry; count
all attempts. Keep rounds at least one hour apart and allow at least one
second between requests to a host. Do not exceed 100 attempts per instance or
host in any rolling 30 days.

The operator must personally ensure robots compliance, actual egress path,
public-only access, the no-login/no-paid/no-bypass rules, and complete
accounting across all machines and ledgers. The code gates fresh cached robots
policy and ledgered spacing/rolling/daily/batch caps; it cannot enforce those
rules for requests not made through this launcher or absent from its shared
ledger.

## Analyze private logs

Use console option **2**, or run:

```powershell
node scripts\engine-pilot-report.js --ledger 'C:\private\probe\step-ledger.jsonl' --events 'C:\private\probe\extra-attempts.jsonl' --results 'C:\private\probe\candidate-results.json' --observations 'C:\private\probe\b2-observations.jsonl' --cap 300 --out 'C:\private\probe\report.json'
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
The B1/B2 launcher creates this private observation file during a run. With
`--batch` and a shared observation log, all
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
The B1/B2 launcher configures the recorder for its battery requests. Cleanup
is not automatically scheduled. Until an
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

To pause an active B1, B2, or C run, create the private pause-marker file
configured in `PROBE_ENGINE_PAUSE_FILE`. B1/B2 check between requests; C
checks between screening and battery requests:

```powershell
$env:PROBE_ENGINE_PAUSE_FILE = 'C:\private\probe\b1.pause'
New-Item -ItemType File -Path $env:PROBE_ENGINE_PAUSE_FILE
```

Confirm the process stopped and reconcile pending ledger entries. Remove the
pause marker only after the run is stopped and you intentionally want to
resume. Preserve the ledger and cap history.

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

## Opt-in live integration tests

`test/engine-pilot-live.test.js` contains one live integration test for each
supported step (B1, B2, C). They are skipped unless the operator sets both
`PROBE_ENGINE_RUN_LIVE_TESTS=1` and the exact
`PROBE_ENGINE_LIVE_TEST_CONFIRMATION` below. Select exactly one step per
invocation with `PROBE_ENGINE_LIVE_TEST_STEP`; the test uses the same private
ledger, caps, controls, captures, and operator fixtures as its launcher.
These tests send public GET requests when explicitly opted in. **The assistant
must not run them.**

Example operator invocation for B1 (after completing every B1 precondition):

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '1'
$env:PROBE_ENGINE_RUN_LIVE_TESTS = '1'
$env:PROBE_ENGINE_LIVE_TEST_CONFIRMATION = 'I AUTHORIZE GUARDED PUBLIC GET TESTS'
$env:PROBE_ENGINE_LIVE_TEST_STEP = 'B1'
$env:PROBE_ENGINE_B1_LIVE_MANIFEST = 'C:\private\probe\b1-instance.json'
node --test test\engine-pilot-live.test.js
```

For B2, set `PROBE_ENGINE_LIVE_TEST_STEP='B2'`,
`PROBE_ENGINE_B2_LIVE_MANIFEST` to its private manifest, and
`PROBE_ENGINE_NETWORK_PATH='production'`. For B1 use `local`. For C select
`PROBE_ENGINE_LIVE_TEST_STEP='C'`, set
`PROBE_ENGINE_NETWORK_PATH='production'`,
`PROBE_ENGINE_C_LIVE_BATCH='small'` or `'full'`,
`PROBE_ENGINE_C_LIVE_MANIFEST` and `PROBE_ENGINE_C_LIVE_CANDIDATE`, then run
the same command. C uses the fixed 600/1,500 attempt cap and its exact
interactive confirmation. It advances only one candidate's current battery
round; repeat after the one-hour interval until the candidate is complete.
Do not set the opt-in variables in CI or shared shells. Never paste private
manifests, paths, or credentials into reports.

## Not built or demonstrated

- Automated candidate discovery/random sampling from a deduplicated pool.
  The operator provides the private C candidate manifest. A passed result is
  not automatically written to the catalog or public count.
- Multi-candidate parallel orchestration. C is run one candidate and one
  round per invocation, preserving the cap and minimum spacing.
- A diagnostics executor for the B2 reserve. The 30-attempt reserve is
  withheld from ordinary B2 rounds; diagnostics remain unavailable.
- Automatic capture-retention scheduling. Operators must schedule and verify
  the 30-day cleanup job themselves.
- Complete request headers, timing, redirect-chain, TLS/certificate, metadata
  and username-rule capture. The offline taxonomy and aggregate analyzer are
  heuristics; they cannot establish every class or cause from arbitrary pages.
- Complete source-derived B1 fixtures, privacy inventory, and XenForo
  false-negative fallback validation.
- A production-egress B2 result.
- Candidate discovery/random sampling from a deduplicated pool; the operator
  supplies the private C candidate manifest.
- Complete historical accounting across unlisted sources and all egress
  replicas. The importer validates the four audited logs and prior B1 ledger;
  it cannot prove no other attempts exist.
- A populated real-target robots cache or live B1/B2 outcome. The offline
  tests use synthetic policy data and have made zero live requests.
- The battery implementation changed to accept pause checks, changing its
  script hash; any future admission evidence must match the new hash.
