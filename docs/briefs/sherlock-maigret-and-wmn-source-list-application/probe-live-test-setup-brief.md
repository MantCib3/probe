# Brief: set up the private operator environment for the PR #17 live tests (B1, B2, C)

## Context

- Repo: `MantCib3/probe`, branch `staging`, tip `6aca9a0` (PR #17 merged 7 Dec 21:23 AEST). Verify the tip before starting. If it has moved, record the new tip and continue only if the files below are unchanged (see the mismatch rule).
- The mocked side already passed on a clean checkout: dry run 75/75 with zero network requests, PR #17 tests 76/76, full suite 470 pass / 0 fail. What remains is the repository's own opt-in integration test file, `test/engine-pilot-live.test.js` — one test per step (B1, B2, C).
- Copilot ran the live-test brief on 7 Dec 21:43 and stopped before Step 0, correctly: the workspace it was in is not a git checkout, and the private prerequisites do not exist yet — `b1-instance.json`, `b2-instance.json`, `c-manifest.json`, `engine-ledger.jsonl`, `controls.json`, `history-attestation.json`. It created or altered nothing. This brief creates exactly those prerequisites.
- This brief is setup only. It does NOT run the live tests. After this brief passes, the live tests run under the separate live-test brief (`~/workspace/your_files/probe-live-tests-copilot-brief.md`). Do not run `test/engine-pilot-live.test.js` or `scripts/engine-pilot-run.js` here.
- The operator has explicitly authorized this setup run. All work is on the operator's own laptop, in the operator's own private directory. Nothing is committed, pushed, or opened as a PR. No catalog, public-count, deployment, or paid-path change is authorized by this brief.

## What this setup produces

In `C:\private\probe\` (outside every worktree), access-restricted to the operator only:

| File | Made by |
|---|---|
| `engine-ledger.jsonl` | Step 2 — ledger init script |
| `history-attestation.json` | Step 3 — history import script (writes it) |
| `robots-cache.json` | Step 5 — one public robots.txt fetch per chosen instance |
| `controls.json` | Step 7 — built from the Phase 2b/3a battery records |
| `b1-instance.json`, `b2-instance.json` | Step 6 — one Phase 3a-passed instance |
| `c-manifest.json` | Step 8 — one DiscourseJson candidate, only if one is ready |
| `captures\` (directory) | Step 2 — created empty |
| Capture key (32 bytes, base64) | Step 4 — generated, stored in the operator secret store |

The four audited history logs and the prior B1 ledger must already exist on the laptop (Step 3 tells you where to look). If any input file cannot be found, stop and report its exact name. Do not invent, reconstruct, or fabricate any input.

## Step 0 — find the probe checkout (do this first)

The last run failed here: the workspace was not a git checkout. Do not run any git or npm command until the checkout is verified.

1. Locate the operator's probe checkout: search the usual locations (Desktop, Documents, the user home directory, other drives) for a directory named `probe` that contains a `.git` directory. If several exist, use the one whose `git remote get-url origin` is `MantCib3/probe` (or contains `MantCib3/probe`).
2. If no checkout exists, clone one: `git clone --branch staging https://github.com/MantCib3/probe.git C:\path\to\probe` (record the path you used) and continue from there.
3. Verify it:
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
   All paths in this brief are relative to this checkout unless stated otherwise. Record the checkout path in your report.

## Step 1 — create the private directory

```powershell
New-Item -ItemType Directory -Force -Path 'C:\private\probe'
New-Item -ItemType Directory -Force -Path 'C:\private\probe\captures'
```

Restrict it so only the operator account can read it (remove inherited access, grant the operator full control), then verify with `icacls 'C:\private\probe'` and record that only the operator has access. If the restriction cannot be applied, stop and report it — do not put private files in a shared directory.

## Step 2 — initialize the shared ledger (only if it does not exist)

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '300'
node scripts\engine-ledger-init.js
# expect: Engine ledger initialized.
```

If it prints `Engine ledger already exists; it was not changed`, that is fine — record it and continue. Never replace, reset, or delete an existing ledger. Initializing a new ledger does NOT import previous requests; Step 3 does that, and no live work starts until Step 3 has run.

## Step 3 — import the audited history (egress off)

The import needs five files, all outside every worktree. Locate them on the laptop first — they are the request logs and the prior B1 ledger from the Phase 2b/3a pilot work, in the operator's private storage or pilot working files. Copy (do not move) them into `C:\private\probe\` if they live elsewhere.

Required files, exact names and record counts (the importer validates both and refuses anything else):

| File | Records (`requests` array length) |
|---|---|
| `phase-2b-final-request-log.json` | 396 |
| `phase-2b-request-log.json` | 650 |
| `phase-2b-rerun-request-log.json` | 650 |
| `phase-3a-request-log.json` | 199 |
| `prior-b1-ledger.jsonl` | exactly 11 reconciled, unbatched attempts |

Before importing, verify each log yourself: it must be JSON with a `requests` array of exactly the length above, and every record must have a timestamp, host, HTTPS URL (GET or HEAD), method, purpose, and outcome. Verify the prior B1 ledger has exactly 11 attempts and no batch ID on any event. If any file is missing, has the wrong count, or fails these checks, STOP and report the exact filename — that is a setup gap, not a code failure. Do not invent or reconstruct a log.

If `history-attestation.json` already exists in `C:\private\probe\`, do NOT re-run the import — record it as already done and continue to Step 4.

Otherwise run, with egress off:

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
# expect: status: "passed", networkRequests: 0, records: 1906
```

This writes the imported attempts to the ledger and writes `history-attestation.json`. Keep both private.

## Step 4 — capture key (generate once, store in the secret store)

Generate a fresh 32-byte key and store it in the operator's secret store. Never write it to a file, a manifest, command history, or a report.

```powershell
$key = [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
# store $key in the operator secret store (for example Windows Credential Manager,
# generic credential named PROBE_ENGINE_CAPTURE_KEY), then clear the variable:
$key = $null
```

Confirm the entry exists by listing the credential name only (never print the value). Report only the entry name and that it was stored. If no secret store is available, STOP and report that — do not save the key in a file. The key is loaded as `PROBE_ENGINE_CAPTURE_KEY_BASE64` at run time, one invocation at a time.

## Step 5 — robots cache (one public fetch per chosen instance)

The launcher does not fetch robots policy itself: it reads `robots-cache.json` and refuses to run on a missing, stale, or invalid policy. A cached policy is valid for 24 hours only. Populate the cache on the same day the live tests will run; if they slip past expiry, re-fetch before running.

For each instance chosen in Step 6, fetch its `robots.txt` once with a plain HTTPS GET (one public-file request per instance; this is not a battery request), and record the fetch (host and time only) in your report. Parse the rules for the applicable group (`PROBE` if present, otherwise `*`) and write one policy entry per instance:

```json
{
  "schemaVersion": 1,
  "policies": [
    {
      "instanceId": "instance-one",
      "origin": "https://example.invalid",
      "redirected": false,
      "rules": [{ "allow": true, "path": "/" }],
      "checkedAt": "2026-12-07T12:00:00.000Z",
      "expiresAt": "2026-12-08T12:00:00.000Z"
    }
  ]
}
```

Rules are the parsed Allow/Disallow entries for the applicable group, in order. `checkedAt` is the fetch time, `expiresAt` is `checkedAt` plus 24 hours. `origin` must be the instance origin exactly. If a robots.txt redirects, record the redirect and stop for that instance — do not write a policy you cannot verify, and do not guess the rules.

## Step 6 — choose the B1/B2 instance and write its manifests

Pick ONE instance from the Phase 2b/3a pilot records: an instance that passed its own battery — a XenForo instance (full battery) or a DiscourseJson instance (found-only battery). Do not invent an instance and do not pick one that only passed screening. The instance must be in the engine catalog (`engine-templates.json`): `engineId` is `discourse-json` or `xenforo`.

Write `C:\private\probe\b1-instance.json` — one instance object, NOT an array:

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

Replace the values with the real instance. `id` must match `^[a-z0-9][a-z0-9._-]{0,79}$`. `baseUrl` is the origin only (no path, query, or port). Only `schemaVersion` and `instance` may appear as top-level keys.

Write `C:\private\probe\b2-instance.json` the same way, with `"b1FixturesValidated": true` added to the instance. Note: B2 cannot actually run until the B1 round has produced fixture evidence in `controls.json` (Step 7) — writing the file now does not make B2 ready.

## Step 7 — build controls.json from the pilot battery records

`controls.json` holds one entry per instance, keyed by instance id. Build the entry for the Step 6 instance from the SAME handles the Phase 2b/3a battery used for that instance, taken from the pilot working files on the laptop. Do not invent handles.

```json
{
  "schemaVersion": 1,
  "instances": {
    "instance-one": {
      "positiveControls": [
        { "id": "pos-1", "handle": "known-user-1", "path": "/u/known-user-1.json", "independentlyVerified": true }
      ],
      "negativeControls": [
        { "id": "neg-1", "handle": "high-entropy-1", "path": "/u/high-entropy-1.json", "kind": "high-entropy" }
      ],
      "edgeProbe": { "id": "edge-1", "handle": "edge-handle", "path": "/u/edge-handle.json" }
    }
  }
}
```

Rules the code enforces (`lib/engine-battery.js`, `lib/engine-catalog.js`, `scripts/engine-pilot-run.js`):

- Positive controls: at least 5, each `{id, handle, path}`; at least 2 of the first 5 with `independentlyVerified: true`.
- Negative controls: exactly 3, each `{id, handle, path, kind: "high-entropy"}`.
- Edge probe: one separate handle, `{id, handle, path}`, with an id and handle different from every other control.
- All ids unique; all handles unique (case-insensitive).
- Every control `path` must equal the engine template's check path with the handle substituted: DiscourseJson `/u/{handle}.json`; XenForo `/members/?username={handle}`. Each control's full URL must be on the same origin as the robots policy, and the path must be allowed by that policy.
- `fixtureEvidence`: leave it OUT for now. It is produced by the B1 round (source-derived soft-404, blocked responses, redirect, identity-marker offset) and is only valid for 35 days. B2 setup completes after B1 runs; do not fabricate fixture evidence.

## Step 8 — C manifest (only if a candidate is ready)

The C runner admits only validated DiscourseJson found-only candidates (`lib/engine-pilot-admission.js`). Candidate selection is the operator's job — this runner does not discover candidates. Write `C:\private\probe\c-manifest.json` only if there is a DiscourseJson instance that passed Phase 3a, has B1 fixture evidence in `controls.json`, and has its own controls entry:

```json
{
  "schemaVersion": 1,
  "batch": "phase4-c-small",
  "candidates": [
    {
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
    }
  ]
}
```

Candidate id must be at most 55 characters. Batch `phase4-c-small` caps at 600 attempts / 25 candidates; `phase4-c-full` caps at 1,500 / 50. If no candidate meets the bar yet, do NOT write the file — report C setup as pending operator selection and stop there for C. B1/B2 setup can still pass without it.

## Step 9 — verify with the offline preflight (egress off)

Build a preflight manifest listing the Step 6 instance and every control path, then run the preflight. This checks the ledger is reconciled and every planned path is allowed by a fresh cached policy. It makes no network requests.

```json
{
  "schemaVersion": 1,
  "instances": [
    { "id": "instance-one", "baseUrl": "https://example.invalid", "paths": ["/u/known-user-1.json"] }
  ]
}
```

```powershell
$env:PROBE_ENGINE_EGRESS_ENABLED = '0'
$env:PROBE_ENGINE_LEDGER_PATH = 'C:\private\probe\engine-ledger.jsonl'
$env:PROBE_ENGINE_ROBOTS_CACHE_PATH = 'C:\private\probe\robots-cache.json'
$env:PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '300'
node scripts\engine-pilot-preflight.js 'C:\private\probe\preflight-manifest.json'
# expect: status: "passed", networkRequests: 0, ledgerReconciled: true,
#   supportedLiveSteps: ["B1", "B2"]
```

If preflight fails naming a missing or stale policy, re-do Step 5 for that instance (a fresh fetch, within 24 hours of the run). If it fails on the ledger, stop — do not edit the ledger by hand.

## If anything is missing

Stop and report the exact name of the missing item. The expected stop points are:

- No probe checkout found and the clone failed (Step 0).
- Any of the five history files missing or with the wrong record count (Step 3).
- No secret store for the capture key (Step 4).
- No Phase 3a-passed instance in the pilot records (Step 6).
- No battery handles for the chosen instance in the pilot records (Step 7).
- No C candidate meeting the bar (Step 8 — B1/B2 can still pass).

A missing item is a setup gap, not a code failure. Do not work around it by inventing data, reusing another instance's handles, or copying a manifest from an example.

## Mismatch rule

Fix mismatches and continue: re-pin to the current tip, correct a path, adapt to mechanism-preserving changes — and record exactly what differed and what was changed. Stop only if the code this brief depends on does not exist, a security control is gone or weakened (robots check, caps, encrypted capture, ledger check, history attestation), the pass/fail bar changes, or access is lacking. Never guess a cause the logs do not show.

## Reporting rules

Report only: the checkout path and tip, file names created (not contents), ledger status, history import result (`records: 1906`), capture-key entry name, robots fetch times, the chosen instance's engine and battery pass, control counts, preflight result, and any missing item by name.

Never include: the capture key, handles, URLs, hostnames, paths, instance IDs, ledger contents, robots rules, or raw error text containing any of those. Sanitize before reporting.

Do not commit, push, open a PR, or modify any code. Do not run the live tests — that is the separate live-test brief, which runs only after this setup passes.

## Sources (all read from staging `6aca9a0` before writing this brief)

- `docs/testing/phase-4-operator-runbook.md` (Step 0, B1, B2, C)
- `scripts/engine-pilot-run.js` (`loadPrivateSetup`, `validateHistory`, manifest shape)
- `lib/engine-pilot-admission.js` (`validateManifest`, C batch rules)
- `lib/engine-pilot-history.js` (required logs, counts, prior B1 ledger rule)
- `lib/engine-battery.js` (`validateControls`, `createBatteryPlan`)
- `lib/engine-catalog.js` (`validateRegistry`, `validFixtureEvidence`, 35-day fixture age)
- `lib/engine-robots.js` (cache schema, 24-hour policy age)
- `lib/engine-maintenance-runner.js` (`loadControls`)
- `scripts/engine-pilot-preflight.js` (offline verification)
- `scripts/engine-ledger-init.js`, `scripts/engine-pilot-import-history.js`
- `engine-templates.json` (DiscourseJson `/u/{username}.json`, XenForo `/members/?username={username}`)
- `test/engine-pilot-live.test.js` (opt-in only; not run by this brief)

## Correction this brief carries

The laptop steps written 7 Dec 21:30 showed the B1 manifest as `{schemaVersion: 1, instances: [...]}`. That shape is wrong: `scripts/engine-pilot-run.js` requires a single `instance` object (`manifest.instance`, top-level keys only `schemaVersion` and `instance`). A manifest in the old shape would have failed with "Private manifest needs a Phase 3a-passed instance". The laptop steps file has been corrected to the single-instance shape, and the preflight expectation corrected to `supportedLiveSteps: ["B1", "B2"]` as the code actually reports it.
