# Brief: quick Zyte browser-mode test on manual sources (before the trial ends)

**For Copilot. Approved by No 3 Dec 2026 — time-sensitive, Zyte free trial ends today.**

## Background

The pilot (HTTP mode, harness) resolved 7/15 positives (47%). Zyte also offers browser rendering (JavaScript), residential proxies, and proxy rotation — none of which the pilot tested. The goal is to find out, while Zyte is still free, whether browser mode resolves manual sources that HTTP mode cannot, so the manual count can be driven as low as possible.

This test covers **default browser rendering only**. Zyte API may handle proxy selection automatically in browser mode; a failure here does not mean "browser mode can't do it" (it may be a proxy issue). Residential proxies and rotation are not separately tested.

## What to test

Use Zyte's browser rendering (not the HTTP extraction used in the pilot) against a small, focused set of manual sources. All pairs must be verified positives from `confirmed-pairs.csv` (the same ground truth as the pilot) — do not invent handles, and do not run a manual fetch as a substitute. If a source has no verified positive in `confirmed-pairs.csv`, report it as untestable. Do not fall back to any other table.

**Set A — needs_headless_browser manual sources (5):** 1 verified positive pair per source. Sources: the 4 `needs_headless_browser` manual sources + the 1 `needs_headless_browser_unverified` (Society6).

**Set B — sources Zyte HTTP blocked in the pilot (3):** Anime-Planet, Bookcrossing, Fiverr. Use the same positive pairs the pilot used (rows 237/238, 36, 54). The question is whether browser mode gets through where HTTP got a 520.

**Controls (sequential):** run the positive first. Only run that source's control (1 format-valid random handle known not to exist, same method as the pilot controls) if the positive came back `found` — a control only matters to check for a false positive, and if the positive fails the control tells you nothing. A `found` on a control is a false positive and must be reported as such.

**Cap: 18 attempts total.** This covers 8 positives + 8 controls + 2 spare. A retry counts toward the cap. Do not exceed 18 without No's approval. Browser mode costs more than HTTP — keep the test small.

## How a verdict is produced

Fetch `browserHtml` via the Zyte API, then run the existing classifier on the returned HTML (the same `normalizeResult` / classifier logic the engine uses, with the source's catalog fields) to produce the verdict (`found` / `not_found` / `unknown` / `blocked`). Do not decide the verdict by hand or by a one-off string match. If the classifier cannot be run on the browser HTML, state that and report the raw outcome instead — do not invent a verdict.

**Block-page check:** a `not_found` on a positive may be a challenge or interstitial page, not a real answer. For every attempt, log whether the response looks like a challenge/interstitial page, and record the page size (bytes) and title. A blocked page must be recorded as `blocked`, never as `not_found`.

## How to run it

- Use the Zyte API browser rendering endpoint directly (a scripted check, not the pilot harness and not the jobs API — neither supports browser mode). Record the Zyte request parameters used (endpoint, rendering flag) so the test is reproducible.
- **Check the trial status FIRST.** It is 22:37 AEST; Zyte's expiry may be in UTC or US time and could already have lapsed or end soon. Confirm the trial is still active with a cheap status check before spending anything. If the trial has expired, stop and report it as blocked — do not use a paid key without No's approval.
- Confirm the Stats endpoint reports per-request cost for browser mode (check the Zyte docs); the pilot used Stats (org 1053513) for HTTP mode and it worked.
- Record per attempt: source, handle (keep the real handle in a local, uncommitted run log only — the report uses row/source labels), expected verdict, Zyte/browser HTTP status, paid verdict, match, page size, title, whether it looks like a challenge page, latency, and Zyte cost from Stats.

## Reporting

Per-source: does browser mode resolve it (positive `found` + control `not_found`)? Plus the total Zyte cost, the cost per resolved source, the latency per request, and the request count. **Report these as indicative, not conclusive** — a single sample per source cannot separate "unlocks" from luck, especially for sources that returned a flaky 520 over HTTP.

**Recommendation threshold:** browser mode is worth building the browser lane for if at least 3 of the 8 sources resolve cleanly (positive found, control not_found) at a cost per resolved source that fits the volume. State the threshold result explicitly.

## Constraints

- No merges, no changes to `main`, no changes to staging, no Render changes, no changes to paid/billing code. This is a read-only capability test, not a product change.
- Do not run during the 20:04 nightly window (already past tonight).
- If the trial has expired or Zyte returns an auth/billing error, stop and report it as blocked.
- Do not substitute a manual fetch for any Zyte attempt.
