# Brief: run the PR #17 opt-in integration tests on the laptop (B1, B2, C)

## Context

- Repo: `MantCib3/probe`, branch `staging`. PR #17 ("engine: add B1/B2 operator launcher") merged 7 Dec 21:23; staging tip `6aca9a0`. Verify the tip before starting. If it has moved, record the new tip and continue only if the files below are unchanged (see the mismatch rule).
- The mocked test suite already passed on a clean checkout: dry run 75/75 with zero network requests, full suite 470 pass / 0 fail. What remains is the repository's own opt-in integration test file, `test/engine-pilot-live.test.js` — one test per step (B1, B2, C). Each test runs a single guarded round against an instance the operator selected, using the project's own launcher code.
- The operator has explicitly authorized this run. The test file itself enforces the opt-in: every test stays skipped unless `PROBE_ENGINE_RUN_LIVE_TESTS=1` and the exact confirmation string are both set.

## What the tests do

Each test issues public GET requests — no login, no credentials, no cookies — to a single instance the operator chose from the project's earlier verified list, after checking that instance's robots policy permits the path. Requests are spaced at least 1 second apart, hard-capped, and stop on any block or rate-limit response. Response bodies are stored encrypted in the operator's private directory. Nothing is written to the catalog, public counts, or any deployment.

## Task

1. Verify the checkout: staging at `6aca9a0` (or record the newer tip), dependencies installed, dry run passes with egress off.
2. Verify the private operator environment exists. List file names only, never print contents. If anything is missing, stop and report the missing name.
3. Run the test file three times, one step per run, in this order: B1, then B2, then C. Use the exact commands below.
4. Report back per step: pass/fail, the status printed, and the `report.json` contents (sanitized — see reporting rules).

## Preconditions — verify, do not create

- The private manifests (`b1-instance.json`, `b2-instance.json`, `c-manifest.json`) must already exist in `C:\private\probe\`. Each names one operator-selected instance that passed the project's earlier verification. If a manifest is missing, stop and report which one. Do not choose or invent an instance.
- The shared private ledger must already exist and already contain the imported history. Never initialize a new ledger, never reset it, never change a batch ID.
- The capture key comes from the operator's secret store. Use it only as an environment variable for the test run. Never print it, write it to a file, or include it in any report.

## Step 0 — checkout check

```powershell
Set-Location 'C:\path\to\probe'
git checkout staging
git pull
git rev-parse --short HEAD
# expect 6aca9a0 (record it if newer)
npm ci
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
node scripts\engine-pilot-dry-run.js
# expect status: "passed", 75 mocked tests, networkRequests: 0
```

## Step B1 — one selected instance, local path

Cap: 60 total attempts, lifetime. 12 prior attempts are already counted, so at most 48 new. Robots reads and local failures count.

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '1'
$env:PROBE_ENGINE_NETWORK_PATH = 'local'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '60'
$env:PROBE_ENGINE_CONTROLS_PATH = 'C:\private\probe\controls.json'
$env:PROBE_ENGINE_OBSERVATIONS_PATH = 'C:\private\probe\b1-observations.jsonl'
$env:PROBE_ENGINE_CAPTURE_DIR = 'C:\private\probe\captures'
$env:PROBE_ENGINE_CAPTURE_KEY_BASE64 = '<load securely from operator secret store>'
$env:PROBE_ENGINE_PILOT_LOCK_PATH = 'C:\private\probe\b1-launch.lock'
$env:PROBE_ENGINE_PAUSE_FILE = 'C:\private\probe\b1.pause'
$env:PROBE_ENGINE_HISTORY_ATTESTATION_PATH = 'C:\private\probe\history-attestation.json'
$env:PROBE_ENGINE_RUN_LIVE_TESTS = '1'
$env:PROBE_ENGINE_LIVE_TEST_CONFIRMATION = 'I AUTHORIZE GUARDED PUBLIC GET TESTS'
$env:PROBE_ENGINE_LIVE_TEST_STEP = 'B1'
$env:PROBE_ENGINE_B1_LIVE_MANIFEST = 'C:\private\probe\b1-instance.json'
node --test test\engine-pilot-live.test.js
```

Expected: the B1 test passes; status `round_complete` or `complete`; `networkPath: "local"`; `egressPath: "free"`. The test answers its own confirmation prompt — nothing to type. Stop at 60 lifetime attempts, on pause, or on a host block / rate-limit signal.

## Step B2 — same instance, production path

Only after the B1 evidence is reviewed. Cap: 300 total attempts, lifetime; 30 are reserved for diagnostics and are not available to ordinary rounds.

Same environment as B1, except:

```powershell
$env:PROBE_ENGINE_NETWORK_PATH = 'production'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '300'
$env:PROBE_ENGINE_OBSERVATIONS_PATH = 'C:\private\probe\b2-observations.jsonl'
$env:PROBE_ENGINE_PILOT_LOCK_PATH = 'C:\private\probe\b2-launch.lock'
$env:PROBE_ENGINE_PAUSE_FILE = 'C:\private\probe\b2.pause'
$env:PROBE_ENGINE_LIVE_TEST_STEP = 'B2'
$env:PROBE_ENGINE_B2_LIVE_MANIFEST = 'C:\private\probe\b2-instance.json'
node --test test\engine-pilot-live.test.js
```

The B2 manifest must also mark the instance `b1FixturesValidated: true`, and the controls file must hold valid, current B1 fixture evidence. `PROBE_ENGINE_NETWORK_PATH` is only a label — the operator must verify traffic truly uses the production route. Expected: `step: "B2"`, `networkPath: "production"`, `egressPath: "free"`. Stop on pause, cap, repeated 429s, or missing/inconsistent records.

## Step C — one candidate step, DiscourseJson found-only only

Only after the B1 fixtures and the B2 canary review. XenForo is rejected until a validated found-only fallback exists. Fixed caps: 600 (small, up to 25 candidates) or 1,500 (full, up to 50). Leave at least one hour between battery rounds for the same candidate; repeat for that candidate only after the interval, until it reports `passed` or `failed`.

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
$env:PROBE_ENGINE_RUN_LIVE_TESTS = '1'
$env:PROBE_ENGINE_LIVE_TEST_CONFIRMATION = 'I AUTHORIZE GUARDED PUBLIC GET TESTS'
$env:PROBE_ENGINE_LIVE_TEST_STEP = 'C'
$env:PROBE_ENGINE_C_LIVE_BATCH = 'small'
$env:PROBE_ENGINE_C_LIVE_MANIFEST = 'C:\private\probe\c-manifest.json'
$env:PROBE_ENGINE_C_LIVE_CANDIDATE = 'candidate-one'
node --test test\engine-pilot-live.test.js
```

Expected interim status is `round_complete`; after round three the result is `passed` or `failed`. The test asserts the run does not modify the catalog (`admissionUpdated: false`) — a passed candidate is recorded for review only. Stop at cap, on pause, repeated host blocks or rate limits, stale/disallowed robots policy, missing evidence, or ledger inconsistency. Never retry by changing batch ID, ledger, or manifest.

## If a run fails naming a missing variable

A failure like `Set PROBE_ENGINE_B1_LIVE_MANIFEST ...` means the private setup for that step is missing. That is a setup gap, not a code failure: stop and report the missing name.

## Mismatch rule

Fix mismatches and continue: re-pin to the current tip, correct a path, adapt to mechanism-preserving changes — and record exactly what differed and what was changed. Stop only if the code the brief depends on does not exist, a security control is gone or weakened (robots check, cap, encrypted capture, ledger check), the pass/fail bar changes, or access is lacking. Never guess a cause the logs do not show.

## Reporting rules

- Report only: step name, pass/fail, status, counts, and the `report.json` contents.
- Never include: the capture key, private file paths, hostnames, URLs, usernames, instance IDs, ledger contents, or raw error text containing any of those. Sanitize before reporting.
- Do not commit, push, open a PR, or modify any code, manifest, or ledger file. Do not run the launcher scripts directly — run only the test file, which answers its own confirmation prompts.
- Do not set the opt-in variables in CI or shared shells. They are for one operator-authorized invocation at a time.

Sources: `docs/testing/phase-4-operator-runbook.md` (Step 0, B1, B2, C, "Opt-in live integration tests"), `test/engine-pilot-live.test.js`, `scripts/engine-pilot-run.js`, `lib/engine-pilot-admission.js` — all on staging `6aca9a0`.
