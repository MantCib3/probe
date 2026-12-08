# Brief: diagnose and fix the degraded nightly observe step (4 Dec)

**For Copilot. Prepared by Muse 5 Dec 2026. Needs No's go-ahead before Copilot starts.**

## Background

The 4 Dec GitHub nightly (Actions run **47313875131**, nightly-state commit `9294ccd`) completed, but its observe step degraded: the canary at `artifacts/canary/latest.txt` on the nightly-state branch says

> [medium] (tests): nightly-observe degraded (exit 2). observer completed with request errors; inspect current observations

The headline accuracy/coverage (97.94% / 85.52%) look unchanged only because they rest on ageing 30 Nov evidence (evidence asOf 2026-11-30, max age 46.3 days). The "0 request errors" in the canary is the campaign phase. The observe phase had the errors, so **no fresh observations were collected on 4 Dec**. The next full campaign is Monday 7 Dec — it will run on stale evidence unless the observe step is fixed first.

This was the first nightly after PR #12 (real paid path) and PR #13 (Threads/Wellfound) merged at 19:13 AEST, just before the 20:04 run. Render redeployed staging on that merge.

## What is already established (verified by Muse, 5 Dec)

- The failure is confined to the observe step's live probes. Secrets were verified present at the start of the run, the campaign phase reported 0 errors, state persisted, and the canary was written. It is not a secrets problem and not a campaign problem.
- The observe step probes live through staging (`POST https://probe-staging.onrender.com/api/staging-probe`, `src/nightly-observe-cli.js`, `stagingProbe`). Every probe depends on staging responding. Each probe has a 50 s timeout and **no retry**; a non-OK response throws `staging-probe HTTP <status>`, and redirects are treated as errors (`redirect: 'error'`).
- Render free-tier cold starts are a known issue: the 3 Dec Cloudflare check showed the origin returning 46×503 + 17×504 in 24 h (about 1 in 7 requests).
- **Leading hypothesis (unverified):** staging was cold-starting or still settling after the 19:13 redeploy when the 20:04 observe ran, and the probes failed on 503/504/timeout with no retry. This is a hypothesis, not a finding — confirm or refute it from the logs.
- **What Muse could NOT establish from here:** which specific probes errored and with what status. That detail lives in the Actions run logs / the uploaded `probe-nightly-47313875131` artifact, which only the laptop (`gh` CLI) can read, or in the /lab DB.

## Working directory

All commands run from the lab checkout on the laptop: `C:\dev\probe\source-accuracy-lab` (the probe-lab repo). The probe checkout is `C:\dev\probe\random-new`.

## What to do

1. **Read the run logs first.** From the lab checkout, run `gh run view 47313875131 --log --repo MantCib3/probe-lab` (or `gh run view 47313875131 --log` inside the checkout). Find the observe step's request errors: which probes, which status codes / timeouts, and how many. The CLI logs each failed probe to stderr as a JSON line (`Nightly observe request error: {source, username, checkedAt, error, probeFailure}`) — use those lines, not the canary summary. Confirm or refute the cold-start hypothesis with the actual errors. Do not assert a cause from the canary alone. If the logs have expired, download the `probe-nightly-47313875131` artifact (`gh run download 47313875131 --repo MantCib3/probe-lab`); if that is also gone, say so and use the /lab DB observations plus PR #7's preserved failure details from the next run instead — do not guess.
2. **Fix the observe step so one bad night does not repeat it. Decision rules (do not ask No which fix — apply the rule that matches the logs):**
   - **If the logs show 503 / 504 / timeouts (cold start):** add BOTH of these, in `src/nightly-observe-cli.js` (the `stagingProbe` function and the run startup in `main()`):
     - **Warm-up:** before the observe run starts, poll staging until it answers 200 — GET the staging health endpoint (find the route in the probe repo's `server.js`; if there is no health route, GET the origin root). Poll every 10 s, max 5 min. If staging never answers, fail the run early (exit 1, canary notes staging unreachable) instead of running a degraded observe.
     - **Retry:** in `stagingProbe`, retry up to 3 attempts total, back-off 5 s then 10 s, retry ONLY on 502 / 503 / 504 / timeout / network error. Do NOT retry on 4xx, and do NOT retry when the response is OK but `payload.ok` is false. Count and log every retry on the existing stderr JSON error line. A retry that still fails throws exactly as before (`staging-probe HTTP <status>`).
   - **If the logs show a different cause** (4xx, a code error, a staging change from PR #12/#13): do NOT apply the warm-up/retry fix. Report the actual cause and stop — do not guess a fix.
   - **If the logs show a mix:** apply the warm-up/retry fix for the 503/504/timeout portion and report the other errors as a separate item.
   - Do not change what the observe step measures, the rotation/shard logic, or the lifecycle classification — only the `stagingProbe` call's resilience and the pre-run warm-up.
3. **Check the laptop nightly observe too.** Its observe was degraded on 2 and 3 Dec. The 2 Dec causes were diagnosed (247CTF transient; RuneScape, fixed by PR #11). Check the latest laptop run log in the lab checkout: is its observe still degraded, and if so, is it the same staging cause or a different one? Report it; fix it in this brief only if it is the same cause (503/504/timeout), otherwise report it as a separate item.
4. **Verify. Exact commands, from the lab checkout root:**
   - Dry-run: `node src/nightly-observe-cli.js --dry-run` (this flag exists — offline, stub probes, prints the plan). It needs `sites.json`: set `PROBE_REPO=C:\dev\probe\random-new` or pass `--sites C:\dev\probe\random-new\sites.json`. Pass bar: exit 0, prints the plan JSON, no errors.
   - Test suite: `npm test` (runs `node --test --test-concurrency=1 "test/**/*.test.js"`). Pass bar: all tests pass.
   - Add tests for the new behaviour: a simulated 503 then 200 recovers via retry; three 503s in a row throws; unreachable staging fails early at warm-up. Do not ship the fix without these tests.
   - If a live observe re-run is needed to prove the fix, say so and wait for a go-ahead — do not spend Zyte or run a live observe without one. The next scheduled nightly (20:04) is the live proof; report whether its canary still carries the [medium] observe alert. A live re-run is NOT required to call this done.

## Base pin

- Work in probe-lab, branch off `main`, expected tip **`0c534cd`** (merge of PR #7, 5 Dec 19:47 AEST). Confirm with `git log -1` before starting; stop if main has moved.
- Note: probe-lab PR #6 (full-page storage, lab side) is open as a draft against `main` but not merged, so it does not move main yet. If it merges before this work starts, re-confirm the tip.
- Note: probe-lab PR #7 ("observe: retain and log source request failure diagnostics", commit `cd88884`, "Preserve and log nightly observe source request failures") merged 5 Dec 19:47 AEST — that is why main is at `0c534cd`. That change preserves the failure details (status, statusCode, reason codes) on an observation result when a probe returns no valid verdict, and surfaces them as `observer_error`. It is a diagnostics change, not a retry/warm-up fix — the underlying cause of the 4 Dec degradation is still what this brief diagnoses. Tonight's 20:04 nightly runs with PR #7 in, so if observe degrades again the failure details should now be preserved and logged instead of opaque.
- PR against probe-lab `main`. No merges by Copilot; No merges.

## Constraints

- No changes to the probe repo (staging), no Render changes, no changes to the campaign or the classifier.
- Do not change what the observe step measures — only how it handles staging being unresponsive.
- No live observe run and no Zyte spend without a separate go-ahead.
- Report the actual errors from the logs (status codes, counts, which probes) — do not repeat the canary text as the diagnosis.

## Deliverable

- The fix on a feature branch, PR against probe-lab `main` (do not merge).
- A report: the exact errors from run 47313875131 (status codes, counts, which probes), whether the cold-start hypothesis held, what was changed (with the retry/warm-up parameters actually used), dry-run + `npm test` results (including the new retry/warm-up tests), and the state of the laptop nightly observe.
- **Done means:** a simulated staging 503/504/timeout is recovered by retry, unreachable staging fails early at warm-up instead of running degraded, the dry-run exits 0, and `npm test` passes with the new tests included. A live observe re-run is not required to call it done.
