# GitHub nightly — fix the review-sync failure (Part A + cross-check)

**For Copilot. Diagnose and fix the failed review-sync step in the 5 Dec GitHub nightly (run 47508108065). This is a diagnosis brief — read the run logs first, confirm the cause, then fix that cause. Do not apply a speculative fix.**

**Scope note: this brief covers Parts A and C only. Part B (verifying the laptop nightly's PR #8 fix on the next local run) is a separate follow-up brief, handed over after tonight's 20:04 run — do not attempt it here. The laptop run cannot be waited for in a single pass, and hand-running the nightly is forbidden.**

## Background

The GitHub nightly on 5 Dec (run 47508108065, state written 20:16 AEST) failed at the **review-sync** step (exit 1). The canary (`artifacts/canary/latest.txt` on the `nightly-state` branch, commit `67b7415`) says review-sync failed, and collect-candidates, full-campaign and blocker-census were all skipped ("Canonical review sync failed; avoiding campaign use of stale labels"). No fresh evidence was collected; the headline (97.94% / 85.52%) still rests on 30 Nov evidence.

The laptop nightly also runs review-sync (same code, same staging origin, same key — see Part C). The 5 Dec laptop run's observe was degraded, but that run predates the PR #8 merge; its review-sync outcome is part of the cross-check below.

## What review-sync does (verified from the code, probe-lab main `80ad909`)

- `src/run-all.js` calls it as a step: `await run('review-sync', ['src/review-sync.js'], { timeoutMs: 5 * 60000 })` — a **5-minute step timeout**. It runs **twice** in a full run: once before collect-candidates, and once at the end (only if the first passed, i.e. `reviewDataReady` is true).
- If it fails, `reviewDataReady` is false and `run-all.js` **skips** collect-candidates, full-campaign and blocker-census with "Canonical review sync failed; avoiding campaign use of stale labels." That is exactly what the 5 Dec canary shows.
- `src/review-sync.js` (`syncReviews`, 110 lines) does, in order:
  1. Requires `STAGING_PROBE_KEY` (a string of at least 32 bytes, else it throws "STAGING_PROBE_KEY is required for review sync").
  2. Requires a plain HTTPS staging origin (else it throws).
  3. Loads the local registry (`cases/candidates.json`) and the latest review plan (`src/review-plan.js` `loadLatest()`).
  4. POSTs the candidates to staging in batches (max 50 items / 1 MiB per batch) at `POST /api/staging-lab-review-sync`, Bearer-authenticated, one request per batch, each with a **30-second timeout** (`AbortSignal.timeout(30000)`) and `redirect: 'error'`.
  5. GETs the canonical records back in pages at `GET /api/staging-lab-review-export?after=&limit=100` until no `nextAfter`, same 30-second timeout, same auth.
  6. Merges the canonical records into the local registry (sets `local.review = remote.review`, adds new remote candidates), writes the review plan to `artifacts/review/latest.json` if one was returned, and saves the registry.
  7. Any failure (missing/short key, bad origin, non-OK response, invalid JSON, a page without `items`, an invalid candidate, a candidate over the 1 MiB batch limit) throws, and the CLI sets `process.exitCode = 1`.
- **PR #9 already added a 502 retry (merged 6 Dec 09:51 AEST, commit `8d81ed1`, main now `80ad909`).** `requestJson` retries when staging answers **HTTP 502 only**: up to 2 retries (3 attempts total), 1-second then 2-second delays, the failed body cancelled, a warn line per retry. The retry covers BOTH the POST and the GET (both go through `requestJson`). Any other status (503, 504, 4xx) and any timeout still fail immediately — there is no retry for those and no warm-up. Do NOT add a second 502 retry. If the logs show the 5 Dec failure was a 502, PR #9 may already be the fix — see the decision rules below.
- The workflow (`.github/workflows/nightly.yml`) runs `node src/run-all.js` with `STAGING_ORIGIN: https://probe-staging.onrender.com` and `STAGING_PROBE_KEY` from secrets. A "Verify required secrets are present" step runs before it, so a missing secret would fail there, not in review-sync. The job timeout is **360 minutes** — a 5-minute warm-up plus the 5-minute review-sync step fits easily inside it.

## Step order in `run-all.js` (matters for the cold-start call)

The steps run in this order: preflight (pull + deployed/local parity check) → staging-regression-tests → lab-regression-tests → **review-sync (first call)** → collect-candidates / full-campaign / nightly-observe → hosted-staging-sample → blocker-census → review-plan / robots-watch → review-sync (second call, only if the first passed) → canary-report.

Two consequences:
- **Observe runs AFTER review-sync**, so the fact that observe passed in the 5 Dec GitHub run does not prove staging was warm before review-sync. Do not use observe as cold-start evidence either way.
- **Staging IS contacted before review-sync** — the preflight parity check calls `GET /api/staging-health` (30-second timeout, Bearer key if present; `src/nightly-preflight.js`, `fetchDeployedIdentity` / `checkDeploymentParity`). Its record lands in `preflight.json` in the run directory: `match: true` means staging answered the health endpoint before review-sync ran; `match: null` means the deployed commit was unavailable (staging down, slow, or no key) and the run continued with a warning. Read `preflight.json` from the run artifact as part of the diagnosis — it is the cold-start evidence, not observe.

## Base pin

- Work on a new branch off probe-lab **`main` at `80ad909`** (verified 6 Dec 2026 — merge of PR #9, "review-sync: retry transient 502 responses"). Confirm the current tip with `git ls-remote` / `git log -1` before starting.
- **Mismatch rule — fix it, don't stop.** The brief's pin, line numbers, file paths and stated facts were verified on the day it was written; the code may have moved since. If something in this brief doesn't match what you find, fix the mismatch in your work and continue: re-pin to the current tip (re-read the mechanism files below at the new tip, confirm the mechanism is unchanged, record the new pin in your report), correct the line number or path, adapt to the change. Use the current code as the source of truth, and record exactly what differed and what you changed. A moved pin, a shifted line number, or a renamed file is never a reason to stop. Stop only if: (a) the code this brief depends on does not exist at all; (b) a security control the brief relies on (auth check, SSRF guard, redirect rule, key-length check) is gone or weakened; (c) the change alters what passes or fails (the bar itself); or (d) you lack the access to proceed (logs, secrets).
- **PR #8 ancestry check:** verify PR #8 is an ancestor of your working tip (`git merge-base --is-ancestor 35da9b0 <tip>`). PR #8 merged to main at `35da9b0` on 5 Dec; PR #6 merged after it and PR #9 after that, so `80ad909` contains it. If the check fails at your tip, re-pin to a tip that contains it; if no such tip exists, report that and stop.
- PR against probe-lab **main**. Copilot must not merge. The operator merges the PR.
- This brief covers the lab repo only. No probe-repo changes, no Render changes.

## Working directory

Work in the lab checkout on the laptop (`C:\dev\probe\source-accuracy-lab`; the probe checkout is `C:\dev\probe\random-new`). All paths below are relative to the lab repo root unless stated. The GitHub run's logs come via `gh`, not from the laptop.

## Part A — Read the logs first (do not fix before this)

1. Pull run 47508108065's logs: `gh run view 47508108065 --log --repo MantCib3/probe-lab`, or download the `probe-nightly-47508108065` artifact. The review-sync step log is the `*-review-sync.log` file in the run's `artifacts/runs/<stamp>/` directory; `summary.json` in the same directory lists every step with its status and note. **If the run artifact or the log was not uploaded on failure, say so explicitly** — that is itself a finding, not a reason to guess.
2. Read `preflight.json` from the same run directory and record the parity result (`match: true` / `false` / `null`) and its note.
3. State, from the logs, exactly which request failed and how: which **request index and batch/page number** (POST batch N of M, or GET page with `after=X`), how many requests succeeded before it, the staging status code (if any), the error message, and whether it was a timeout (30-second request timeout vs the 5-minute step timeout). The canary already shows collect-candidates was skipped, so the failing call was the **first** review-sync call — do not spend time re-establishing that.
4. Check the 5 Dec local run's `summary.json` on the laptop (`artifacts/runs/<5-Dec-stamp>/summary.json`) for its `review-sync` step status — this is needed for Part C. Do not assume it passed because the run "looked OK".

## Part A — Decision rules (do not skip these — the fix depends on what the logs show)

The retry + warm-up fix applies **only when the logs show a cold-start pattern**, defined as: the preflight record shows staging unavailable or slow (`match: null`, or the health request itself timed out) AND review-sync failed on a 502/503/504 or a 30-second request timeout — especially on its first request, before any successful staging call. A single isolated 503 with successful staging calls before or after it is **transient, not a cold start** — report it, do not fix it.

- **If the logs show the 5 Dec failure was a 502:** PR #9 (merged 6 Dec) already retries 502s — do NOT add another 502 retry. Check whether the retry would have covered the failing call (it covers both the POST and the GET, up to 2 retries): if yes, report that PR #9 is the likely fix and that tonight's run is the test of it — no code change in this brief for that cause. If the 502 came back after all 3 attempts (i.e. the retry existed in the run's code — it did not, PR #9 merged after 5 Dec — so this case cannot apply to the 5 Dec run), say so.
- **If the logs show the cold-start pattern (as defined above) on a status OTHER than 502 (503/504/timeout):** extend the existing retry in `src/review-sync.js` to those statuses — extend the same `requestJson` loop (same 2-retry / 1s-then-2s shape; do not build a second retry loop and do not change the 502 behaviour). Also add a warm-up poll of the staging health endpoint before the first review-sync call in `run-all.js`: poll **`GET /api/staging-health`** (Bearer-authenticated, same key) every 10 s, max 5 min; if staging never answers, fail early with exit 1 and a note that staging is unreachable. Apply BOTH.
  - **Idempotency check (required before adding POST retries):** a timed-out POST batch may already have been applied server-side. The sync endpoint is an upsert — verified at probe staging `a2fcf92`: `POST /api/staging-lab-review-sync` routes (server.js) to the lab-view handler (`lib/routes/lab-view.js`), which calls `reviewStore.upsert(input.candidates)`, and the store (`lib/routes/lab-review-store.js`) does `INSERT INTO probe_lab.review_candidates ... ON CONFLICT(id) DO UPDATE SET ...`. Re-applying the same batch overwrites with the same values, so a retry is safe. Re-confirm this by reading those three files at the current staging tip before adding the retry; if the endpoint is no longer an upsert, do NOT add POST retries — report that instead.
- **If the logs show the 5-minute step timeout:** raise the step timeout in `run-all.js` for review-sync (state the new value and why it is enough) and, if the logs show the time went on many batches or slow pages, reduce the per-call work (smaller batches or a longer per-request timeout — state the values). Do not raise the timeout without saying what the time was spent on.
- **If the logs show an auth failure (401/403) or a missing/short key:** do NOT change code. Report it — that is a secret/config issue for the operator, not a code fix. Stop.
- **If the logs show an invalid response or a data problem** (a page without `items`, an invalid candidate, a candidate over the 1 MiB batch limit): fix the handling if it is a code bug, or report the data problem (which candidate, what is wrong with it) and stop if it is a data problem. Do not silently drop or skip bad data.
- **If the logs show a different cause:** do NOT apply the warm-up/retry fix. Report the actual cause and stop.
- **If the logs are unavailable or inconclusive:** say so explicitly and stop — do not guess a cause.

## Part A — Fix (only the cause the logs showed)

- Implement the fix named by the decision rules above, in the lab repo only.
- Keep the sync semantics unchanged: same endpoints, same batch limits (50 items / 1 MiB), same merge rule (canonical `review` overwrites local, new remote candidates are added), same registry save. Do not change what review-sync syncs.
- Do not weaken the origin check, the key-length check, or the `redirect: 'error'` rule.
- Count and log every retry on the existing stderr line, so a future canary shows it.

---

## Part C — Cross-check (isolate staging vs runner, and check for contention)

Before reporting, compare the two nightlies' review-sync outcomes and state which it is:

- **Both review-syncs failed** (GitHub 5 Dec + laptop 5 Dec): the cause is staging-side or in the shared code. The fix belongs in `src/review-sync.js` or is a staging issue to report.
- **Only GitHub's failed:** the cause is GitHub-specific (runner, secret, network path). Do not change shared code for a runner-specific cause — report it.
- **Only the laptop's failed:** the cause is laptop-specific (DPAPI secret, local checkout, local network). Do not change shared code for a laptop-specific cause — report it.
- **Neither failed on the latest runs:** the 5 Dec GitHub failure was transient or already fixed by a merged change — say which, with the log evidence, and do not add a fix for a failure that no longer reproduces. (A retry/warm-up is still justified only if the 5 Dec logs show the cold-start pattern defined above; a single transient 503 with no pattern is reported, not fixed. Note PR #9's 502 retry is already in: if the 5 Dec logs show a 502, that retry is the likely fix and tonight's run is its test.)

**Concurrency check (both nightlies POST to the same staging store at nearly the same time):** the laptop run starts 20:04 and the GitHub run is scheduled 20:04 (cron `4 10 * * *` UTC). Extract both runs' review-sync start and finish times — GitHub's from its `summary.json` (steps carry `startedAt`), the laptop's from `artifacts/runs/<5-Dec-stamp>/summary.json` — and state whether the two review-sync calls overlapped. If they overlapped AND the failure was a timeout, 5xx, or a conflict, contention is a candidate cause: report it with the overlap evidence. Do not change the schedule in this brief — staggering the two nightlies is an operator decision; propose the stagger (which run moves, and by how much) in the report and stop there for that cause.

---

## Tests

- Add tests for any fix in the lab test suite (`test/`): a simulated staging 503-then-200 recovers via retry (if retry was extended to 503); three 503s in a row throws; an unreachable staging fails early at warm-up (if warm-up was added); a 401 is NOT retried; **a response that parsed but failed validation is NOT retried**; **the retry count appears on the stderr line**. PR #9 already added the 502 retry tests (3 tests in `test/review-sync.test.js` — transient 502 recovers, persistent 502 throws) — do not re-add them; extend them only if the retry changes. If the fix was a timeout raise, add a test that the new timeout is the value stated in the report.
- `npm test` must pass with the new tests. The lab test command is `npm test` (`node --test --test-concurrency=1 "test/**/*.test.js"`).

## Verification (before reporting done)

- Run `npm test` from the lab checkout and report the result (all pass, or the failures with their cause).
- If a retry or warm-up was added, run a dry-run or offline check that exercises it (state the command and the result). A live review-sync run is NOT required to call this done — it writes to the registry and to staging, so it needs a separate go-ahead.
- Report: the log evidence (run 47508108065, the failing request index/batch, the status/error, the preflight parity record), the cause as confirmed by the logs, the fix applied (or the report-and-stop, with the reason), the Part C isolation verdict (including the concurrency overlap check), the new tests, and the `npm test` result.

## Done-bar

- The failure mode the logs showed is fixed (or reported, with the reason, if it is a secret/config/data/runner-specific/contention problem).
- `npm test` passes with the new tests.
- A live review-sync re-run is NOT required to call it done.
- Part B is NOT part of this brief. It is a separate follow-up brief, handed over after tonight's 20:04 run.

## Constraints

- No probe-repo changes, no Render changes.
- No live review-sync run, and no staging writes, without a separate go-ahead. Review-sync pushes candidates to staging and pulls canonical records down — a live run mutates state.
- Copilot must not merge. One commit per logical change; commit messages name what changed.
- No real handles in the report or the repo.
