# Brief: expand the paid rate card to the remaining needs_unblocker sources in the 77, plus the two blocked convert_free sources

**For Copilot. Approved by No 4 Dec 2026. Time-sensitive — the Zyte trial ends today and Zyte is still responding.**

## Background

The real paid path (PR #12, branch `feat/paid-real-path`) admits only the 13 pilot sources. Of the 77 hard sources, 44 are `needs_unblocker` — the ones Zyte over HTTP can actually attempt. The pilot covered 13. This work admits the rest, plus two `convert_free` sources that are blocked (see below), so paid covers 45 of the 77 (the other 32 cannot be covered by Zyte: API keys, login walls, browser mode which resolved 0/8, and the 7 hopeless sources).

## What to admit

Add these 32 sources to the rate card (all `http` mode, keyed on stable catalog IDs, not display names):

**30 `needs_unblocker` sources** — the ones in the 77-source table that are not already in the pilot 13:

7cup, ArtStation, Behance, Cloudflare, CodePen, CodeSandbox, Etsy, Gamespot, Genius, Greasy Fork, Kickstarter, Last.fm, LinkedIn, LoLProfile, Muck Rack, Newgrounds, PCPartPicker, PSN Profiles, Peerlist, PyPI, Quizlet, Redbubble, SteamGifts, TryHackMe, Voices.com, Weibo, diigo, shutterstock, sporcle, tripadvisor.

**2 `convert_free` sources, added by No 4 Dec** — these failed the free conversion because they are blocked on every request (local egress), so Zyte is the fix:

Poshmark, Scribd.

**Exclusions and flags (do not guess on these):**
- **Figma is excluded.** It is `needs_unblocker` in the table but terms-blocked, so do not admit it.
- **Last.fm and LinkedIn need a disposition check.** The 3 Dec nightly changed Last.fm to `needs_headless_browser_unverified` and LinkedIn to `needs_proxy_rotation`. Verify each against the current catalog before admitting; if the disposition no longer says `needs_unblocker`, leave it out and report why.
- **Poshmark and Scribd are `convert_free`, not `needs_unblocker`.** Do not apply the `needs_unblocker` disposition check to them; admit them if their Zyte verification passes (see below). If either still comes back `blocked` over Zyte, leave it out and report why.
- **peoople (Creator) is already in the pilot 13** — do not add it again.
- If any other listed `needs_unblocker` source's current catalog disposition is not `needs_unblocker`, leave it out and report why.

## Verification (while the trial lasts)

For each of the 32 sources, confirm it resolves over Zyte HTTP before admitting it:
- **Positive:** 1 verified positive pair from `confirmed-pairs.csv` for that source. If a source has no verified positive there, report it as untestable and do not admit it.
- **Control (sequential):** only run the source's control (1 format-valid random handle known not to exist) if the positive came back `found`. A `found` on a control is a false positive and must be reported; do not admit a source with a false positive.
- **Verdict:** run the existing classifier on the returned HTML to produce the verdict (`found` / `not_found` / `unknown` / `blocked`). Do not decide the verdict by hand.
- **Method:** use a scripted Zyte check (direct Zyte API + classifier), the same approach as the pilot/browser test — do not use the pilot harness and do not wait for the real path to be deployed. Record the Zyte request parameters so the test is reproducible.
- **Cap: 64 Zyte attempts total** (32 positives + up to 32 sequential controls). A retry counts toward the cap. Do not exceed 64 without No's approval. Zyte is still responding (confirmed by No 4 Dec); if it stops responding or returns an auth/billing error, stop and report it as blocked.
- **Block-page check:** a `not_found` on a positive may be a challenge/interstitial page. Log whether the response looks like a challenge page, and record page size and title. A blocked page must be recorded as `blocked`, never as `not_found`.

## Screenshot cost sample (added by No 4 Dec)

Screenshots are a paid feature (No, 4 Dec). Before pricing them, measure what one costs. Take a screenshot of **6 sources** via Zyte browser mode, as a cost sample only:
- Pick 6 sources from the 32 above that resolved over HTTP in the verification step (so the page is known to load). Use a verified positive profile URL for each.
- Capture the screenshot via Zyte browser mode (the same browser lane used in the 3 Dec browser test). Do not classify the screenshot and do not use it for a verdict — this is a cost measurement, not a detection test.
- **Cap: 6 screenshot attempts.** A retry counts toward the cap. Do not exceed 6 without No's approval.
- Record the Zyte cost per screenshot (from Zyte Stats) and compare it to the HTTP cost per request from the verification step. The browser test on 3 Dec ran at ~$0.003/request (about 13x the HTTP cost) — report whether screenshots cost the same as a browser request, more, or less. This tells us the price floor for the screenshot feature.
- If Zyte browser mode fails or returns an error for a screenshot, record that and stop the sample — do not retry to force it.

## Rate card change

- Admit the verified sources to the rate card (`lib/billing/config.js`) by stable catalog ID, `http` mode, with the same pricing rule as the 13 pilot sources (price must cover the Zyte cost plus Stripe fees — state the calculation; if the price does not cover cost, say so).
- Reject any source ID not on the rate card before any reservation or charge (already in PR #12 — do not weaken it).
- Work on the existing `feat/paid-real-path` branch (PR #12) so there is one coherent real-paid-path PR. Do not create a second PR.

## Reporting

Per source: admitted (with the positive/control verdicts) or not admitted (with the reason: untestable, false positive, disposition changed, terms, or Zyte failure). Plus the total Zyte cost, cost per resolved source, and the new paid coverage count (13 + admitted). Plus the screenshot sample: cost per screenshot and how it compares to the HTTP cost.

## Constraints

- Base is the `feat/paid-real-path` branch (PR #12), itself based on staging `2d2baf7`. Confirm staging with `git ls-remote` before starting; stop if staging has moved.
- No merges, no changes to `main`, no changes to free behaviour, no Render changes.
- Do not admit any source outside the 32 listed (plus the 13 already in PR #12). Do not add browser-mode, API-key, login-wall, or hopeless sources.
- Do not substitute a manual fetch for any Zyte attempt.

## Deliverable

- The rate-card expansion (and any verification-driven exclusions) on the `feat/paid-real-path` branch, as an update to PR #12 (do not merge).
- A report: per-source admit/not-admit verdicts, the Zyte cost, and the new paid coverage count.

## Report back

- What was changed and where.
- Per-source verification results.
- Anything that surprised you, especially any source whose disposition or behaviour differed from the table.
