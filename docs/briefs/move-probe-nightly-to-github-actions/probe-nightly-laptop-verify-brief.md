# Laptop nightly — verify PR #8's fix on the next local run (follow-up brief)

**For Copilot. This is the follow-up to the GitHub review-sync brief (Part A + C). Do it AFTER the next scheduled local nightly run (6 Dec, 20:04). Do not start it before that run has completed, and do not hand-run the nightly to substitute for it.**

## Background

The laptop nightly's observe step was degraded on the 5 Dec run — but that run (20:04) predates the merge of probe-lab PR #8 (merged 20:12 AEST), so it ran without the fix. PR #8 diagnosed the 4 Dec observe degradation as two returned source-engine failures (Opencollective/john timeout, Trakt.tv/justin request error) — **not** a staging outage — and fixed it with one bounded retry for returned automatic-source `request_error` / `request_timeout` / `probe_timeout` failures (back-off ≥10 s, cap 5 extra requests/night), enabled via `NIGHTLY_OBSERVE_SOURCE_RETRY=1` in `nightly.ps1`, plus a clean `probe-nightly-staging` checkout tracking `origin/staging` instead of a stale developer branch.

The next local run (tonight, 6 Dec, 20:04) is the first test of that fix. This brief verifies it.

## Base pin

- Work on a new branch off probe-lab **`main` at `80ad909`** (verified 6 Dec 2026 — merge of PR #9, "review-sync: retry transient 502 responses"). Confirm the current tip with `git ls-remote` / `git log -1` before starting.
- **PR #9 note:** lab main now includes a 502 retry in `src/review-sync.js` (up to 2 retries, 1s/2s delays, both POST and GET). When you verify tonight's run, record whether the retry engaged (the warn line "Review sync received HTTP 502; retrying") and whether review-sync passed. If review-sync passes tonight, PR #9's retry is a candidate for the fix — but only the 5 Dec run logs (Part A) can say whether the failure was a 502 at all, so do not claim it fixed the cause from this run alone.
- **Mismatch rule — fix it, don't stop.** The brief's pin, line numbers, file paths and stated facts were verified on the day it was written; the code may have moved since. If something in this brief doesn't match what you find, fix the mismatch in your work and continue: re-pin to the current tip (re-read the mechanism files at the new tip, confirm the mechanism is unchanged, record the new pin in your report), correct the line number or path, adapt to the change. Use the current code as the source of truth, and record exactly what differed and what you changed. A moved pin, a shifted line number, or a renamed file is never a reason to stop. Stop only if: (a) the code this brief depends on does not exist at all; (b) a security control the brief relies on is gone or weakened; (c) the change alters what passes or fails (the bar itself); or (d) you lack the access to proceed (logs, secrets).
- **PR #8 ancestry check:** verify PR #8 is an ancestor of your working tip (`git merge-base --is-ancestor 35da9b0 <tip>`). If the check fails at your tip, re-pin to a tip that contains it; if no such tip exists, report that and stop.
- PR against probe-lab **main**. Copilot must not merge. The operator merges the PR.
- This brief covers the lab repo only. No probe-repo changes, no Render changes.

## Working directory

Work in the lab checkout on the laptop (`C:\dev\probe\source-accuracy-lab`; the probe checkout is `C:\dev\probe\random-new`). All paths below are relative to the lab repo root unless stated.

## Step 1 — Wait for the scheduled run, then read its output

The laptop run is driven by the "PROBE nightly tests" scheduled task, which runs `nightly.ps1` (sets `PROBE_REPO` to `probe-nightly-staging`, `NIGHTLY_OBSERVE_SOURCE_RETRY=1`, reads the DPAPI secrets, runs `node src/run-all.js`). **Do not start a run by hand.** Wait for the scheduled 20:04 run to complete, then read its output in the run directory `artifacts/runs/<stamp>/` on the laptop:

1. `summary.json` — the `steps` list (status of `review-sync`, `nightly-observe`, and every other step) and `summary.observation` (`requestErrors`, `retry`).
2. The observe step log (`*-nightly-observe.log`) and `nightly-observe.json` in the same run directory.
3. The preflight log — confirm the `probe-nightly-staging` checkout was at the remote staging tip (preflight pulls before running; a stale checkout is a failure mode, not a pass).
4. Also check the **6 Dec GitHub nightly's** review-sync step (via `gh run list` / the run artifact) — did it pass, and did the Part A fix (if one was applied) hold? Record the outcome; do not re-diagnose the GitHub run here.

## Step 2 — Decision rules

- **If observe passed (or completed with no request errors) and review-sync passed:** PR #8's fix is confirmed on the laptop. Report the run stamp, the observe counts, and the retry counts (how many retries fired, if any). No code change.
- **If observe is degraded again:** read the observe log and state exactly which sources failed, with which error kind (`request_error` / `request_timeout` / `probe_timeout` / other). Then:
  - **If the same two source errors as 4 Dec (Opencollective timeout, Trakt request error) recur and the retry did not engage** (no retry recorded in `summary.observation.retry`): find why the retry did not engage — check that `NIGHTLY_OBSERVE_SOURCE_RETRY=1` reached the observe process (it is set in `nightly.ps1`; confirm it is not overridden) and that the failures are of a retried kind. Fix the cause; do not add a second retry layer.
  - **If new sources fail, or the failures are of a kind the retry does not cover** (staging transport failure, malformed result, manual census): diagnose them the same way PR #8 diagnosed the 4 Dec pair — state the error, the source, and whether it is transient or systematic — then fix the cause if it is a code issue, or report it if it is a source or staging issue. Do not widen the retry to cover kinds PR #8 deliberately excluded without saying why.
  - **If the preflight shows the checkout was stale:** fix the checkout handling in `nightly.ps1` / the preflight (the clean `probe-nightly-staging` checkout must track `origin/staging`; state what was wrong and what changed).
- **If review-sync failed on the laptop too:** apply the GitHub review-sync brief's decision rules to the local log (same rules, same fix location — including the cold-start pattern test and the idempotency check). Do not write a second, different fix for the same failure — one fix covers both runners.
- **If the scheduled run did not happen** (PC off, task disabled, no run directory for tonight): say so explicitly with what you checked, and stop — do not hand-run the nightly to substitute for it.

## Step 3 — Fix

- Only the cause the logs showed. One commit per logical change; commit messages name what changed.

## Tests

- Add tests for any fix in the lab test suite (`test/`): if the fix was to the observe retry engagement, add a test that the retry engages for a returned `request_timeout` when `NIGHTLY_OBSERVE_SOURCE_RETRY=1` is set; if the fix was a timeout raise, add a test that the new timeout is the value stated in the report. **A response that parsed but failed validation is NOT retried; the retry count appears on the stderr line** — cover these if the fix touches retry behaviour.
- `npm test` must pass with the new tests. The lab test command is `npm test` (`node --test --test-concurrency=1 "test/**/*.test.js"`).

## Verification (before reporting done)

- Run `npm test` from the lab checkout and report the result (all pass, or the failures with their cause).
- Report: the run stamp, the observe and review-sync outcomes (with request-error and retry counts), the 6 Dec GitHub run's review-sync outcome, the cause as confirmed by the logs (if anything failed), the fix applied (or the report-and-stop, with the reason), the new tests, and the `npm test` result.

## Done-bar

- The 6 Dec local run's outcome is verified and reported (PR #8 confirmed, or the failure mode fixed/reported).
- `npm test` passes with the new tests.
- A live review-sync re-run is NOT required to call it done.

## Constraints

- No probe-repo changes, no Render changes.
- No live review-sync run, and no staging writes, without a separate go-ahead.
- Do not hand-run the nightly to substitute for the scheduled run. This brief waits for the scheduled 20:04 run.
- Copilot must not merge. One commit per logical change; commit messages name what changed.
- No real handles in the report or the repo.
