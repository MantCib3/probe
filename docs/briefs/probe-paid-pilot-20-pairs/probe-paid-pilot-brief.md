# Brief: Paid pilot — does paid actually resolve unknowns? (20 pairs)

**Date:** 3 Dec 2026
**For:** Copilot. Written by Muse.
**Staging pinned at:** `d8726a1` (probe `staging`). Verify with `git ls-remote` before starting; stop if staging has moved.
**Status:** Approved by No 3 Dec 2026 — ready to start.

## Why this exists

We have spent the last two days setting up the test for whether paid works, and we have not yet run paid on a single pair. This pilot answers the question directly, small and fast, before any bigger benchmark.

The question: when paid tries to find an account free can't, does it actually find it?

## Goal

Run paid on **20 confirmed pairs** and report how many it resolves. That is the whole pilot. If it resolves most of them, paid works and the full benchmark is worth doing. If it resolves none, we learn that in an afternoon.

## The pilot set (20 pairs)

Pick 20 pairs from `confirmed-pairs.csv` (`C:\dev\probe\probe-benchmark\path-b-eligibility\confirmed-pairs.csv`) using these rules:
- `free_verdict` is `unknown` and `valid_test_case` is `yes`.
- Source disposition is `needs_unblocker` (the core paid case: Zyte unblocker over HTTP). Do not use `needs_api_key` sources (they need API keys, not Zyte) or `needs_headless_browser` sources (browser lane — a separate track) for this pilot.
- Spread across at least **8 different sources** (do not put all 20 on one source).
- Exclude the 1 `invalid_input` handle and the 9 `not_run` (hopeless) pairs.
- List the 20 pairs (handle, source) in the pilot report before running anything, so the set is fixed and auditable.

## Work

### Step 1 — Admit ONLY the pilot sources into paid (staging, minimal change)

Paid currently rejects these sources at two layers. Change ONLY what the pilot needs, ONLY for the pilot sources, on staging:
1. **Rate card** (`lib/billing/config.js:57`): create rate-card entries for the pilot sources ONLY (the ~8+ sources in the pilot set). Mode `http` (Zyte HTTP). Do not create entries for any other source. Do not change the rate card for the other 77 sources.
2. **Paid jobs API** (`lib/routes/billing.js:197`): admit the pilot sources ONLY. Do not open the jobs API to all undetectable sources.

Do NOT change the benchmark manifest (`lib/source-benchmark.js:42`) — that is for the formal Package F benchmark, not this pilot. Do NOT change free-search behaviour. Do NOT merge anything. Do NOT touch `main`.

If the minimal change turns out to require touching a shared rule (not just the pilot sources), stop and report that instead of widening the change. The pilot must stay small.

### Step 2 — Run paid on the 20 pairs

Run each of the 20 pairs through the real paid path (paid jobs API + billing + Zyte), not a manual fetch. Record for each pair:
- handle, source
- paid verdict (`found` / `not_found` / `unknown` / `blocked` / error)
- whether it matches ground truth (the handle is known to exist there — so `found` is a resolve, anything else is not)
- Zyte cost for that attempt (from the billing/Zyte usage records)

### Step 3 — Report

Write a short pilot report (markdown) with:
- The 20 pairs (handle, source) that were run.
- **Resolve count: X / 20** (how many paid found).
- The per-pair verdicts (a small table).
- Total Zyte cost for the 20 attempts.
- The code changes made (files + lines), so they can be reviewed and reverted if needed.
- A one-line recommendation: pilot says paid works / pilot says paid does not work / pilot is inconclusive (and why).

## Cost

Expected Zyte cost for 20 HTTP requests is a few cents at most (Zyte HTTP is $0.13–$1.27 per 1k requests). No's approval of this pilot covers that spend. Do NOT run any additional paid attempts beyond the 20 without asking first. If a single attempt comes back with an unexpectedly large charge, stop and report it.

## Inputs

- `confirmed-pairs.csv` — `C:\dev\probe\probe-benchmark\path-b-eligibility\confirmed-pairs.csv` (348 unknown, 1 invalid, 9 not_run).
- `probe-paid-77-sources.csv` — the 77 sources (disposition, scope).
- `eligibility-review.md` + `source-plan.csv` — `C:\dev\probe\probe-benchmark\path-b-eligibility\` (Copilot's Path B proposal; use its proposed changes as the starting point for Step 1, but apply ONLY the pilot-scoped subset).
- Staging checkout at `d8726a1` (`C:\dev\probe\random-new`).

## Constraints

- Staging branch `d8726a1` only. Verify with `git ls-remote` before starting; stop if staging has moved.
- **Only 20 paid attempts.** No more without No's approval.
- No merges, no PRs to `main`. The eligibility change is on staging, scoped to the pilot sources only.
- Do not touch the lab's ground-truth data. Do not copy usernames out of the lab.
- Do not run anything that overlaps the 20:04 nightly.
- Run git commands inside the relevant subfolder under `C:\dev\probe`, not at the root. The probe checkout is `C:\dev\probe\random-new`.

## Verification (before handing back)

- The 20 pairs are all `unknown` + `valid_test_case=yes` in `confirmed-pairs.csv`, all on `needs_unblocker` sources, across at least 8 sources.
- The rate card and jobs API changes admit ONLY the pilot sources (show the diff; confirm no other source was admitted).
- Each of the 20 paid attempts went through the real paid path (billing record exists for each), not a manual fetch.
- The resolve count is computed from the paid verdicts against ground truth (handle known to exist → `found` = resolved).
