# PROBE nightly review-sync diagnosis brief

**For Copilot. Diagnose and fix the failed review-sync step in the 5 Dec GitHub nightly (run 47508108065). This is a diagnosis brief — read the run logs first, confirm the cause, then fix that cause. Do not apply a speculative fix.**

## Background

Tonight's GitHub nightly (run 47508108065, state written 20:16 AEST) failed at the **review-sync** step (exit 1). The canary (`artifacts/canary/latest.txt` on the `nightly-state` branch, commit `67b7415`) says:

- `[high] (tests): review-sync failed (exit 1).`
- `[medium] (tests): collect-candidates skipped. Canonical review sync failed; avoiding campaign use of stale labels.`
- `[medium] (tests): full-campaign skipped. Canonical review sync failed; avoiding campaign use of stale labels.`
- `[medium] (tests): blocker-census skipped. Canonical review sync failed; avoiding campaign use of stale labels.`

So no fresh evidence was collected tonight; the headline (97.94% / 85.52%) still rests on 30 Nov evidence. **This is a different failure from 4 Dec** (when the observe step degraded, exit 2). Tonight there is **no observe-degraded alert** — the observe step looks like it passed with PR #7's diagnostics in. The laptop nightly was running OK at the same time. The observe-diagnosis brief covers the observe step only; this brief covers review-sync.

## What review-sync does (verified from the code, probe-lab main `177981f`)

- `src/run-all.js` calls it as a step: `await run('review-sync', ['src/review-sync.js'], { timeoutMs: 5 * 60000 })` — a **5-minute step timeout**. It runs **twice** in a full run: once before collect-candidates, and once at the end (only if the first passed).
- If it fails, `reviewDataReady` is false and `run-all.js` **skips** collect-candidates, full-campaign and blocker-census with "Canonical review sync failed; avoiding campaign use of stale labels." That is exactly what tonight's canary shows.
- `src/review-sync.js` (`syncReviews`, 102 lines) does, in order:
  1. Requires `STAGING_PROBE_KEY` (a string of at least 32 bytes, else it throws "STAGING_PROBE_KEY is required for review sync").
  2. Requires a plain HTTPS staging origin (else it throws).
  3. Loads the local registry (`cases/candidates.json`) and the latest review plan (`src/review-plan.js` `loadLatest()`).
  4. POSTs the candidates to staging in batches (max 50 items / 1 MiB per batch) at `POST /api/staging-lab-review-sync`, Bearer-authenticated, one request per batch, each with a **30-second timeout** (`AbortSignal.timeout(30000)`) and `redirect: 'error'`.
  5. GETs the canonical records back in pages at `GET /api/staging-lab-review-export?after=&limit=100` until no `nextAfter`, same 30-second timeout, same auth.
  6. Merges the canonical records into the local registry (sets `local.review = remote.review`, adds new remote candidates), writes the review plan to `artifacts/review/latest.json` if one was returned, and saves the registry.
  7. Any failure (missing/short key, bad origin, non-OK response, invalid JSON, a page without `items`, an invalid candidate, a candidate over the 1 MiB batch limit) throws, and the CLI sets `process.exitCode = 1`.
- The workflow (`.github/workflows/nightly.yml`) runs `node src/run-all.js` with `STAGING_ORIGIN: https://probe-staging.onrender.com` and `STAGING_PROBE_KEY` from secrets. A "Verify required secrets are present" step runs before it, so a missing secret would fail there, not in review-sync.

## Base pin

- Work on a new branch off probe-lab **`main` at `177981f`** (verified 6 Dec 2026 — merge of PR #6, "lab: retain eligible bodies privately"). Confirm with `git ls-remote` / `git log -1` before starting; stop if main has moved. PR #6 does not touch `src/review-sync.js` or the review-sync step in `run-all.js` — verified by reading both files at main `177981f`; the mechanism described above is unchanged.
- PR against probe-lab **main**. No merges.
- This brief covers the lab repo only. No probe-repo changes, no Render changes.

## Working directory

Work in the lab checkout on the laptop (`C:\dev\probe\source-accuracy-lab`; the probe checkout is `C:\dev\probe\random-new`). All paths below are relative to the lab repo root unless stated.

## Step 1 — Read the logs first (do not fix before this)

1. Pull run 47508108065's logs: `gh run view 47508108065 --log --repo MantCib3/probe-lab`, or download the `probe-nightly-47508108065` artifact. The review-sync step log is the `*-review-sync.log` file in the run's `artifacts/runs/<stamp>/` directory; `summary.json` in the same directory lists every step with its status and note.
2. Also check the laptop nightly's review-sync (the laptop run looked OK tonight): if its review-sync passed, the failure is GitHub-specific; if it also failed, it is a staging or code issue. Report which it is.
3. State, from the logs, exactly which call failed and how: the staging status code (if any), the error message, whether it was a timeout (30-second request timeout vs the 5-minute step timeout), and whether it was the first review-sync call (before collect-candidates) or the second (at the end).

**Decision rules (do not skip these — the fix depends on what the logs show):**
- **If the logs show a staging 503/504/timeout or a 30-second request timeout (cold start):** add a retry for the staging requests in `src/review-sync.js` (same pattern as the observe retry: max 3 attempts total, back-off 5 s then 10 s, retry ONLY on 502/503/504/timeout/network error, never on 4xx or on a response that parsed but failed validation). Also add a warm-up poll of the staging health endpoint before the first review-sync call in `run-all.js` (every 10 s, max 5 min; if staging never answers, fail early with exit 1 and a note that staging is unreachable). Apply BOTH.
- **If the logs show the 5-minute step timeout:** raise the step timeout in `run-all.js` for review-sync (state the new value and why it is enough) and, if the logs show the time went on many batches or slow pages, reduce the per-call work (smaller batches or a longer per-request timeout — state the values). Do not raise the timeout without saying what the time was spent on.
- **If the logs show an auth failure (401/403) or a missing/short key:** do NOT change code. Report it — that is a secret/config issue for the operator, not a code fix. Stop.
- **If the logs show an invalid response or a data problem** (a page without `items`, an invalid candidate, a candidate over the 1 MiB batch limit): fix the handling if it is a code bug, or report the data problem (which candidate, what is wrong with it) and stop if it is a data problem. Do not silently drop or skip bad data.
- **If the logs show a different cause:** do NOT apply the warm-up/retry fix. Report the actual cause and stop.
- **If the logs are unavailable or inconclusive:** say so explicitly and stop — do not guess a cause.

## Step 2 — Fix (only the cause the logs showed)

- Implement the fix named by the decision rules above, in the lab repo only.
- Keep the sync semantics unchanged: same endpoints, same batch limits (50 items / 1 MiB), same merge rule (canonical `review` overwrites local, new remote candidates are added), same registry save. Do not change what review-sync syncs.
- Do not weaken the origin check, the key-length check, or the `redirect: 'error'` rule.
- Count and log every retry on the existing stderr line, so a future canary shows it.

## Step 3 — Tests

- Add tests for the fix in the lab test suite (`test/`): a simulated staging 503-then-200 recovers via retry (if retry was added); three 503s in a row throws; an unreachable staging fails early at warm-up (if warm-up was added); a 401 is NOT retried. If the fix was a timeout raise, add a test that the new timeout is the value stated in the report.
- `npm test` must pass with the new tests. The lab test command is `npm test` (`node --test --test-concurrency=1 "test/**/*.test.js"`).

## Verification (before reporting done)

- Run `npm test` from the lab checkout and report the result (all pass, or the failures with their cause).
- If a retry or warm-up was added, run a dry-run or offline check that exercises it (state the command and the result). A live review-sync run is NOT required to call this done — it writes to the registry and to staging, so it needs a separate go-ahead.
- Report: the log evidence (run 47508108065, the failing call, the status/error), the cause as confirmed by the logs, the fix applied (or the report-and-stop, with the reason), the new tests, and the `npm test` result.

## Done-bar

- The failure mode the logs showed is fixed (or reported, with the reason, if it is a secret/config/data problem).
- `npm test` passes with the new tests.
- A live review-sync re-run is NOT required to call it done.

## Constraints

- No probe-repo changes, no Render changes, no changes to what review-sync syncs.
- No live review-sync run, and no staging writes, without a separate go-ahead. Review-sync pushes candidates to staging and pulls canonical records down — a live run mutates state.
- No merges by Copilot. One commit per logical change; commit messages name what changed.
- No real handles in the report or the repo.
