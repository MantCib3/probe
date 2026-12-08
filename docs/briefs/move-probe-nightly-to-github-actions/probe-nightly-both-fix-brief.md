# Both nightlies — diagnose and fix (one brief)

**For Copilot. One brief covering both nightlies: the GitHub nightly's review-sync failure (5 Dec) and the laptop nightly's observe degradation. Diagnose from the logs first, fix the cause the logs show. Do not apply a speculative fix to either.**

## Background — what is known

**GitHub nightly, 5 Dec (run 47508108065, state written 20:16 AEST):** failed at the **review-sync** step (exit 1). The canary (`artifacts/canary/latest.txt` on the `nightly-state` branch, commit `67b7415`) says review-sync failed, and collect-candidates, full-campaign and blocker-census were all skipped ("Canonical review sync failed; avoiding campaign use of stale labels"). No fresh evidence was collected; the headline (97.94% / 85.52%) still rests on 30 Nov evidence. **There is no observe-degraded alert in that canary** — the observe step passed with PR #7's diagnostics in.

**Laptop nightly, 5 Dec (20:04 run):** observe was **degraded** again. That run predates the merge of probe-lab PR #8 (merged 20:12 AEST), so it ran without the fix. **No local run has happened since PR #8 merged** — the next local run (tonight, 6 Dec, 20:04) is the first test of the fix.

**PR #8 (merged 5 Dec 20:12 AEST, lab main `35da9b0`):** diagnosed the 4 Dec observe degradation as two returned source-engine failures (Opencollective/john timeout, Trakt.tv/justin request error) — **not** a staging outage. Fix: one bounded retry for returned automatic-source `request_error` / `request_timeout` / `probe_timeout` failures (back-off ≥10 s, cap 5 extra requests/night), enabled via `NIGHTLY_OBSERVE_SOURCE_RETRY=1` in both the GitHub workflow and `nightly.ps1`, plus the laptop nightly now uses a clean `probe-nightly-staging` checkout tracking `origin/staging` instead of a stale developer branch. The observe-diagnosis brief's cold-start hypothesis is refuted and that brief is superseded — do not use it.

**Both nightlies run the same `src/run-all.js`.** The only differences are the runner and the probe checkout: GitHub checks out `MantCib3/probe` at `staging` into `app/` (`PROBE_REPO: app`); the laptop uses `nightly.ps1`, which sets `PROBE_REPO` to the `probe-nightly-staging` sibling checkout and reads `STAGING_PROBE_KEY` / `RESEND_API_KEY` from DPAPI-encrypted files under `%LOCALAPPDATA%\PROBE\secrets\`. Both hit the same staging origin (`https://probe-staging.onrender.com`) with the same key. That shared shape is what makes the cross-check in Part C possible.

## Base pin

- Work on a new branch off probe-lab **`main` at `177981f`** (verified 6 Dec 2026 — merge of PR #6, "lab: retain eligible bodies privately"). Confirm with `git ls-remote` / `git log -1` before starting; stop if main has moved. PR #6 does not touch `src/review-sync.js`, `src/nightly-observe.js`, `src/nightly-observe-cli.js` or the review-sync / observe steps in `run-all.js` — verified by reading those files at main `177981f`; the mechanisms described below are unchanged.
- PR against probe-lab **main**. No merges.
- This brief covers the lab repo only. No probe-repo changes, no Render changes.

## Working directory

Work in the lab checkout on the laptop (`C:\dev\probe\source-accuracy-lab`; the probe checkout is `C:\dev\probe\random-new`). All paths below are relative to the lab repo root unless stated. The GitHub run's logs come via `gh`, not from the laptop.

---

## Part A — GitHub nightly: review-sync failure (run 47508108065)

### A1. What review-sync does (verified from the code, probe-lab main `177981f`)

- `src/run-all.js` calls it as a step: `await run('review-sync', ['src/review-sync.js'], { timeoutMs: 5 * 60000 })` — a **5-minute step timeout**. It runs **twice** in a full run: once before collect-candidates, and once at the end (only if the first passed, i.e. `reviewDataReady` is true).
- If it fails, `reviewDataReady` is false and `run-all.js` **skips** collect-candidates, full-campaign and blocker-census with "Canonical review sync failed; avoiding campaign use of stale labels." That is exactly what the 5 Dec canary shows.
- `src/review-sync.js` (`syncReviews`, 102 lines) does, in order:
  1. Requires `STAGING_PROBE_KEY` (a string of at least 32 bytes, else it throws "STAGING_PROBE_KEY is required for review sync").
  2. Requires a plain HTTPS staging origin (else it throws).
  3. Loads the local registry (`cases/candidates.json`) and the latest review plan (`src/review-plan.js` `loadLatest()`).
  4. POSTs the candidates to staging in batches (max 50 items / 1 MiB per batch) at `POST /api/staging-lab-review-sync`, Bearer-authenticated, one request per batch, each with a **30-second timeout** (`AbortSignal.timeout(30000)`) and `redirect: 'error'`.
  5. GETs the canonical records back in pages at `GET /api/staging-lab-review-export?after=&limit=100` until no `nextAfter`, same 30-second timeout, same auth.
  6. Merges the canonical records into the local registry (sets `local.review = remote.review`, adds new remote candidates), writes the review plan to `artifacts/review/latest.json` if one was returned, and saves the registry.
  7. Any failure (missing/short key, bad origin, non-OK response, invalid JSON, a page without `items`, an invalid candidate, a candidate over the 1 MiB batch limit) throws, and the CLI sets `process.exitCode = 1`.
- The workflow (`.github/workflows/nightly.yml`) runs `node src/run-all.js` with `STAGING_ORIGIN: https://probe-staging.onrender.com` and `STAGING_PROBE_KEY` from secrets. A "Verify required secrets are present" step runs before it, so a missing secret would fail there, not in review-sync.

### A2. Read the logs first (do not fix before this)

1. Pull run 47508108065's logs: `gh run view 47508108065 --log --repo MantCib3/probe-lab`, or download the `probe-nightly-47508108065` artifact. The review-sync step log is the `*-review-sync.log` file in the run's `artifacts/runs/<stamp>/` directory; `summary.json` in the same directory lists every step with its status and note.
2. State, from the logs, exactly which call failed and how: the staging status code (if any), the error message, whether it was a timeout (30-second request timeout vs the 5-minute step timeout), and whether it was the first review-sync call (before collect-candidates) or the second (at the end).
3. Also check whether the **6 Dec GitHub nightly** (tonight, 20:04) has run yet and what its review-sync step did — if it passed, say so; a transient failure still needs the cause named from run 47508108065's logs, but a second consecutive failure changes the urgency. Do not wait for tonight's run to start Part A; the 5 Dec logs are available now.

### A3. Decision rules (do not skip these — the fix depends on what the logs show)

- **If the logs show a staging 503/504/timeout or a 30-second request timeout (cold start):** add a retry for the staging requests in `src/review-sync.js` (same pattern as the observe retry: max 3 attempts total, back-off 5 s then 10 s, retry ONLY on 502/503/504/timeout/network error, never on 4xx or on a response that parsed but failed validation). Also add a warm-up poll of the staging health endpoint before the first review-sync call in `run-all.js` (every 10 s, max 5 min; if staging never answers, fail early with exit 1 and a note that staging is unreachable). Apply BOTH.
- **If the logs show the 5-minute step timeout:** raise the step timeout in `run-all.js` for review-sync (state the new value and why it is enough) and, if the logs show the time went on many batches or slow pages, reduce the per-call work (smaller batches or a longer per-request timeout — state the values). Do not raise the timeout without saying what the time was spent on.
- **If the logs show an auth failure (401/403) or a missing/short key:** do NOT change code. Report it — that is a secret/config issue for the operator, not a code fix. Stop.
- **If the logs show an invalid response or a data problem** (a page without `items`, an invalid candidate, a candidate over the 1 MiB batch limit): fix the handling if it is a code bug, or report the data problem (which candidate, what is wrong with it) and stop if it is a data problem. Do not silently drop or skip bad data.
- **If the logs show a different cause:** do NOT apply the warm-up/retry fix. Report the actual cause and stop.
- **If the logs are unavailable or inconclusive:** say so explicitly and stop — do not guess a cause.

### A4. Fix (only the cause the logs showed)

- Implement the fix named by the decision rules above, in the lab repo only.
- Keep the sync semantics unchanged: same endpoints, same batch limits (50 items / 1 MiB), same merge rule (canonical `review` overwrites local, new remote candidates are added), same registry save. Do not change what review-sync syncs.
- Do not weaken the origin check, the key-length check, or the `redirect: 'error'` rule.
- Count and log every retry on the existing stderr line, so a future canary shows it.

---

## Part B — Laptop nightly: verify PR #8's fix on the next local run

### B1. What to check (after the next local run, tonight 6 Dec 20:04)

The laptop run is driven by the "PROBE nightly tests" scheduled task, which runs `nightly.ps1` (sets `PROBE_REPO` to `probe-nightly-staging`, `NIGHTLY_OBSERVE_SOURCE_RETRY=1`, reads the DPAPI secrets, runs `node src/run-all.js`). Do not start a run by hand to test this — wait for the scheduled 20:04 run, then read its output in the run directory `artifacts/runs/<stamp>/` on the laptop:

1. `summary.json` — the `steps` list (status of `review-sync`, `nightly-observe`, and every other step) and `summary.observation` (`requestErrors`, `retry`).
2. The observe step log (`*-nightly-observe.log`) and `nightly-observe.json` in the same run directory.
3. The preflight log — confirm the `probe-nightly-staging` checkout was at the remote staging tip (preflight pulls before running; a stale checkout is a failure mode, not a pass).

### B2. Decision rules

- **If observe passed (or completed with no request errors) and review-sync passed:** PR #8's fix is confirmed on the laptop. Report the run stamp, the observe counts, and the retry counts (how many retries fired, if any). No code change in Part B.
- **If observe is degraded again:** read the observe log and state exactly which sources failed, with which error kind (`request_error` / `request_timeout` / `probe_timeout` / other). Then:
  - **If the same two source errors as 4 Dec (Opencollective timeout, Trakt request error) recur and the retry did not engage** (no retry recorded in `summary.observation.retry`): find why the retry did not engage — check that `NIGHTLY_OBSERVE_SOURCE_RETRY=1` reached the observe process (it is set in `nightly.ps1`; confirm it is not overridden) and that the failures are of a retried kind. Fix the cause; do not add a second retry layer.
  - **If new sources fail, or the failures are of a kind the retry does not cover** (staging transport failure, malformed result, manual census): diagnose them the same way PR #8 diagnosed the 4 Dec pair — state the error, the source, and whether it is transient or systematic — then fix the cause if it is a code issue, or report it if it is a source or staging issue. Do not widen the retry to cover kinds PR #8 deliberately excluded without saying why.
  - **If the preflight shows the checkout was stale:** fix the checkout handling in `nightly.ps1` / the preflight (the clean `probe-nightly-staging` checkout must track `origin/staging`; state what was wrong and what changed).
- **If review-sync failed on the laptop too:** apply Part A's decision rules to the local log (same rules, same fix location). Do not write a second, different fix for the same failure — one fix covers both runners.
- **If the scheduled run did not happen** (PC off, task disabled, no run directory for tonight): say so explicitly with what you checked, and stop Part B — do not hand-run the nightly to substitute for it.

### B3. Fix

- Only the cause the logs showed. One commit per logical change; commit messages name what changed.

---

## Part C — Cross-check (isolate staging vs runner)

Before reporting, compare the two nightlies' review-sync outcomes and state which it is:

- **Both review-syncs failed** (GitHub 5 Dec + laptop 5 Dec or tonight): the cause is staging-side or in the shared code. The fix belongs in `src/review-sync.js` or is a staging issue to report.
- **Only GitHub's failed:** the cause is GitHub-specific (runner, secret, network path). Do not change shared code for a runner-specific cause — report it.
- **Only the laptop's failed:** the cause is laptop-specific (DPAPI secret, local checkout, local network). Do not change shared code for a laptop-specific cause — report it.
- **Neither failed on the latest runs:** the 5 Dec GitHub failure was transient or already fixed by a merged change — say which, with the log evidence, and do not add a fix for a failure that no longer reproduces. (A retry/warm-up is still justified only if the 5 Dec logs show a timeout/cold-start pattern; a single transient 503 with no pattern is reported, not fixed.)

To make this comparison, Part A step A2 and Part B step B1 must each record the 5 Dec local run's review-sync status explicitly — check `artifacts/runs/<5-Dec-stamp>/summary.json` on the laptop for its `review-sync` step. Do not assume it passed because the run "looked OK".

---

## Step 4 — Tests

- Add tests for any fix in the lab test suite (`test/`): a simulated staging 503-then-200 recovers via retry (if retry was added); three 503s in a row throws; an unreachable staging fails early at warm-up (if warm-up was added); a 401 is NOT retried. If the fix was a timeout raise, add a test that the new timeout is the value stated in the report. If the fix was to the observe retry engagement, add a test that the retry engages for a returned `request_timeout` when `NIGHTLY_OBSERVE_SOURCE_RETRY=1` is set.
- `npm test` must pass with the new tests. The lab test command is `npm test` (`node --test --test-concurrency=1 "test/**/*.test.js"`).

## Verification (before reporting done)

- Run `npm test` from the lab checkout and report the result (all pass, or the failures with their cause).
- If a retry or warm-up was added, run a dry-run or offline check that exercises it (state the command and the result). A live review-sync run is NOT required to call this done — it writes to the registry and to staging, so it needs a separate go-ahead.
- Report, per part: the log evidence (run id / run stamp, the failing call, the status/error), the cause as confirmed by the logs, the fix applied (or the report-and-stop, with the reason), the new tests, and the `npm test` result. Plus the Part C isolation verdict.

## Done-bar

- The failure mode each part's logs showed is fixed (or reported, with the reason, if it is a secret/config/data/runner-specific problem).
- `npm test` passes with the new tests.
- A live review-sync re-run is NOT required to call it done.

## Constraints

- No probe-repo changes, no Render changes.
- No live review-sync run, and no staging writes, without a separate go-ahead. Review-sync pushes candidates to staging and pulls canonical records down — a live run mutates state.
- Do not hand-run the nightly to substitute for the scheduled run. Part B waits for the scheduled 20:04 run.
- No merges by Copilot. One commit per logical change; commit messages name what changed.
- No real handles in the report or the repo.
