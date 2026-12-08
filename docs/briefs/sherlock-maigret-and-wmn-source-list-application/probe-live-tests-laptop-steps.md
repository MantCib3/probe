# Run the PR #17 live tests (B1, B2, C) — laptop steps

Staging is at `6aca9a0` (PR #17 merged 7 Dec 21:23). The mocked side already passed on Muse's VM: dry run 75/75 with zero network requests, PR #17 tests 76/76, full suite 470 pass / 0 fail. The three live tests could not run there — they need the private operator setup, which only exists on this laptop. These steps run them here.

Order matters: **B1 first, then B2, then C.** B2 needs reviewed B1 fixture evidence. C needs B1 fixtures and the B2 canary review.

These tests send **real public GET requests** to real hosts. Each run is one battery round for one instance (B1/B2) or one candidate's current round (C). Caps are lifetime and never refresh. Do not reset the ledger, change the batch ID, or retry to refresh a cap.

## 0. Prep — get the merged code and confirm the checkout

```powershell
Set-Location 'C:\path\to\probe'
git checkout staging
git pull
git rev-parse --short HEAD
# expect 6aca9a0
npm ci
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
node scripts\engine-pilot-dry-run.js
# expect status: "passed", 75 mocked tests, networkRequests: 0
```

## 1. Private setup — check these exist before anything live

All under `C:\private\probe\` (outside every worktree), access-restricted:

- `engine-ledger.jsonl` — the shared durable ledger. Never replace or reset it.
- `robots-cache.json` — populated from operator-verified policy data.
- `controls.json` — private controls (positives, negatives, edge probe).
- `history-attestation.json` — attestation for the imported history.
- `captures\` — directory for encrypted body captures.
- Capture key — 32-byte key in the operator secret store, base64. Never put it in a manifest, command history, or a pasted report.

If the ledger and attestation do not exist yet, create them first with egress off (runbook Step 0 / B1). Do not start live work until the audited history is imported — a fresh ledger cannot enforce limits against older Phase 2b, 3a, or B1 work:

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '300'
node scripts\engine-ledger-init.js
# expect: Engine ledger initialized. (or: already exists; it was not changed)

node scripts\engine-pilot-import-history.js `
  --ledger 'C:\private\probe\engine-ledger.jsonl' `
  --attestation 'C:\private\probe\history-attestation.json' `
  --b1-ledger 'C:\private\probe\prior-b1-ledger.jsonl' `
  --phase2b-final 'C:\private\probe\phase-2b-final-request-log.json' `
  --phase2b-first 'C:\private\probe\phase-2b-request-log.json' `
  --phase2b-rerun 'C:\private\probe\phase-2b-rerun-request-log.json' `
  --phase3a 'C:\private\probe\phase-3a-request-log.json'
# expect: status: "passed", networkRequests: 0, records: 1906
```

Also run the offline preflight against a manifest before the first live run (egress off, same env as above):

```powershell
node scripts\engine-pilot-preflight.js 'C:\private\probe\preflight-manifest.json'
# expect supportedLiveSteps: ["B1", "B2"] and counts only
```

## 2. B1 — one Phase 3a-passed instance, local free path

**Cap: 60 total B1 attempts, lifetime.** The launcher already imports the 12 prior B1 attempts, so at most **48 new** attempts. Robots reads and local failures count.

Manifest `C:\private\probe\b1-instance.json` — one instance object, `phase3aPassed: true`, matching the engine catalog. (Corrected 7 Dec ~23:55: the earlier version of these steps showed an `instances` array — the launcher requires a single `instance` object and would have rejected the array shape.) Replace the values with the real instance (a Phase 3a pass — DiscourseJson or XenForo). Paths can contain handles and must stay private:

```json
{
  "schemaVersion": 1,
  "instance": {
    "id": "instance-one",
    "engineId": "discourse-json",
    "baseUrl": "https://example.invalid",
    "state": "candidate",
    "approved": false,
    "automatic": false,
    "egressPath": "free",
    "phase3aPassed": true
  }
}
```

Run it (all in the same PowerShell session — the test reads the whole private env). The test answers the `RUN B1` prompt itself; nothing to type:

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

Expected: the B1 test passes; the run reports `step: "B1"`, `networkPath: "local"`, `egressPath: "free"`, status `round_complete` (or `complete`). Attempts and outcomes go to the private ledger and observations JSONL; body prefixes are encrypted in the capture directory. Stop at 60 lifetime attempts, on pause, or on a host block / rate-limit signal.

## 3. B2 — production-egress canary, same instance

Only after B1 fixture evidence is reviewed. **Cap: 300 total B2 attempts, lifetime; 30 are reserved for diagnostics and are not available to ordinary rounds** (no diagnostic executor exists yet — do not spend them).

Same env as B1, except:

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

The B2 manifest must also mark the instance `b1FixturesValidated: true`, and the controls file must hold valid, current B1 fixture evidence. Verify traffic truly uses production egress before the run — `PROBE_ENGINE_NETWORK_PATH` is only a label, the code does not verify the route. Expected: `step: "B2"`, `networkPath: "production"`, `egressPath: "free"`. Compare block rates by engine and path; the proposed hold threshold is above 15%. Stop on pause, cap, repeated 429s, or missing/inconsistent records. This canary does not deploy or enable the scheduler.

## 4. C — one candidate step (DiscourseJson found-only only)

Only after B1 fixtures and the B2 canary review. XenForo is rejected until a validated found-only fallback exists. **Fixed caps: 600 (small, up to 25 candidates) or 1,500 (full, up to 50).** Each candidate normally uses 22 attempts (1 robots read + screening + up to 3 battery rounds). Leave at least one hour between battery rounds for the same candidate; repeat the command for that candidate only after the interval, until it reports `passed` or `failed`.

Manifest `C:\private\probe\c-manifest.json`:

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

For full, use `"batch": "phase4-c-full"`, daily cap `1500`, and `--batch full` equivalent below. Candidate discovery and random sampling from the deduplicated pool are the operator's job — this runner does not discover candidates. The candidate needs five positives (two independently verified), three high-entropy negatives, and a separate edge probe in the controls file.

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

Expected interim status is `round_complete`; after round three the result is `passed` or `failed`. The test asserts the run does not modify the catalog (`admissionUpdated: false`) — a passed candidate is recorded for review only; admission is separate. Stop at cap, on pause, repeated host blocks or rate limits, stale/disallowed robots policy, missing evidence, or ledger inconsistency. Never retry by changing batch ID, ledger, or manifest.

## 5. What to send back

Paste **only** the generated `report.json` contents, plus the step name, the cap, whether the run completed, and any non-identifying notes. Do **not** paste raw ledgers, controls, caches, request logs, response bodies, usernames, URLs, hostnames, IDs, host hashes, or private paths. Do not paste tool errors without first removing any private path or identifier.

If a test fails with `Set PROBE_ENGINE_B1_LIVE_MANIFEST ...` (or B2 / C batch), that means the private setup for that step is missing — it is a setup gap, not a code failure. Report which variable was missing.

## Safety notes

- Do not set the opt-in variables (`PROBE_ENGINE_RUN_LIVE_TESTS`, the confirmation string) in CI or shared shells. They are for one operator invocation at a time.
- Use only free, public, unauthenticated paths. Never bypass blocks or login walls.
- At least 1 second between requests to a host; at most 35 attempts per host/instance in any rolling 30 days; at least 1 hour between battery rounds.
- A failure after reservation stays charged against the cap. Missing capture or inconsistent evidence stops the round.
- These steps do not change the catalog, public counts, deployment, or paid path.

Sources: `docs/testing/phase-4-operator-runbook.md` (Step 0, B1, B2, C, "Opt-in live integration tests"), `test/engine-pilot-live.test.js`, `scripts/engine-pilot-run.js`, `lib/engine-pilot-admission.js` — all on staging `6aca9a0`.
