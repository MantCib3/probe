# Brief: fix the paid expansion verification gaps

**For Copilot. Written 4 Dec 2026. Awaiting No's go-ahead to hand over.**

## Background

The paid expansion verification (4 Dec 2026) admitted only 2 of 32 sources — Etsy and Poshmark — taking the allowlist ceiling to 15 (13 pilot + 2). The rest were not admitted for reasons that are mostly fixable:

- **24 sources untestable** — no verified positive pair in `confirmed-pairs.csv`, so they could not be tested at all. This is a data gap, not a technical failure.
- **Genius and Redbubble inconclusive** — the supplemental challenge check was over-broad: it flagged pages with ordinary-looking titles, and the underlying classifier verdict was not retained, so nobody can tell if it was a real block or a false alarm.
- **Peerlist not admitted** — the positive was Found, but the control came back a generic HTTP 500 with no body retained; a 500 is insufficient evidence of absence.
- **CodeSandbox and Quizlet** — Zyte API 520 provider failures on the positive; not tested.
- **Last.fm and LinkedIn** — untestable, and their reported disposition changes could not be confirmed because the Dec 3 register did not finish its census (latest completed register is Dec 2).
- **Scribd** — blocked (challenge page) plus a terms restriction. Not fixable in this round; leave it out.
- **Fee coverage not established** — the actual Stripe schedule, currency conversion and batching are unverified. Paid execution stays disabled until this is verified (see §5).

Verified positive handles for the 23 untestable sources have now been researched and are supplied in `probe-paid-expansion-fix-handles.csv` (same folder as this brief). **Behance could not be verified** — no handle was confirmed and none was guessed. Behance stays untestable; do not invent a handle for it.

## What "fixed" means

A source is admitted to the paid allowlist only when its positive resolves `found` and its control resolves `not_found` (or is conclusively shown absent), with the evidence retained. A `found` on a control is a false positive — do not admit. A blocked or inconclusive result is not an admission.

## Scope

Test **28 sources**: the 23 newly verified (below), plus re-tests/retries of 5 already-tested sources.

**Newly verified (23)** — one positive each from `probe-paid-expansion-fix-handles.csv`:
7cup (Lonnie), ArtStation (artgerm), Cloudflare (sdayman), CodePen (chriscoyier), Gamespot (dannyodwyer), Greasy Fork (wOxxOm), Kickstarter (pebble), Last.fm (Voronde), LinkedIn (satyanadella), LoLProfile (Faker), Muck Rack (andersoncooper), Newgrounds (TomFulp), PCPartPicker (mithiral67), PSN Profiles (Hakoom), PyPI (dstufft), SteamGifts (cg), TryHackMe (X30N), Voices.com (lucey), Weibo (hoshilily), diigo (jrhode), shutterstock (rawpixel), sporcle (elroy), tripadvisor (Admiraal1979).

**Re-tests (3)** — already have verified pairs from the expansion verification:
- Genius — inconclusive; re-test with the fixed challenge check (§1).
- Redbubble — inconclusive; re-test with the fixed challenge check (§1).
- Peerlist — positive Found, control was a generic HTTP 500; re-test the control and retain the response body (§2).

**Retries (2)** — already have verified pairs; the positive got a Zyte 520:
- CodeSandbox, Quizlet — retry the positive once; if the 520 repeats, record it as a provider failure and move on (do not burn attempts).

**Do not test:** Behance (no verified handle), Scribd (blocked + terms), Etsy and Poshmark (already admitted).

## Work

### 1. Fix the supplemental challenge check

The check flagged Genius and Redbubble pages with ordinary titles. Before re-testing anything:
- Narrow the check so it only flags an actual interstitial/challenge page (challenge markers, CAPTCHA/interstitial structure), not a normal page that happens to contain a flagged word.
- **Preserve the evidence:** retain the underlying classifier verdict, the page title, and enough of the body to distinguish embedded protection code from an actual interstitial, for every flagged page. An inconclusive result with no retained evidence is a failure of the check, not of the source.
- Do not weaken the existing classifier. Do not change the free path.

### 2. Re-test Genius, Redbubble and Peerlist

- Use the fixed challenge check from §1.
- **Peerlist:** re-run the control and retain the full response body. If the body shows a genuine "not found" page, the control counts as `not_found`. If it is still a generic 500 with no absence signal, Peerlist stays unadmitted and the body is kept as the reason.
- Controls run sequentially — a control only runs if the positive came back `found` (same as the expansion verification).

### 3. Test the 23 newly verified sources

- One verified positive per source from `probe-paid-expansion-fix-handles.csv`. Do not substitute a different handle; if a supplied handle fails to resolve, report it as a research miss, do not invent a replacement.
- Control (1 format-valid random handle) runs **only if** the positive came back `found` (sequential). A `found` on a control is a false positive — do not admit.
- Block-page check: log challenge/interstitial signs, page size and title; blocked must never be recorded as `not_found`.
- **Gamespot:** the catalog checkUrl uses a `/summary/` suffix that 404s for a real user (dannyodwyer); the plain `/profile/{}/` URL works. Check the catalog checkUrl before testing and fix it if it is wrong; report the change.
- **Last.fm and LinkedIn:** test them as `needs_unblocker` (the Dec 2 register's disposition) unless the completed register (§4) says otherwise. Their reported later dispositions are unconfirmed — do not treat them as established.

### 4. Complete the disposition register

- The Dec 3 run did not finish its census, which is why Last.fm and LinkedIn could not be confirmed. Complete (or re-run) the census so the register is current, and record whether Last.fm is `needs_unblocker` or `needs_headless_browser_unverified` and whether LinkedIn is `needs_unblocker` or `needs_proxy_rotation`. If the register cannot be completed, say so and keep both sources on their Dec 2 disposition.

### 5. Fee coverage — flag for No, do not guess

- The expansion report found fee coverage is not established: the actual Stripe schedule, currency conversion and batching are unverified. State exactly what needs confirming in the Stripe dashboard (the account's percentage + fixed fee, currency, and how charges are batched) so No can verify it. Do not assume Stripe's published pricing is the account's agreement. Paid execution stays disabled until this is verified.

## Constraints

- Base is staging `2d2baf7`. Confirm with `git ls-remote` before starting; stop if staging has moved.
- **Cap: 60 Zyte HTTP attempts total** for this round (28 positives + up to 28 sequential controls = 56 max, with headroom for one retry each on CodeSandbox/Quizlet). Retries count. If Zyte stops responding or returns an auth/billing error, stop and report blocked — do not keep spending.
- No merges, no changes to `main`, no changes to paid code beyond the challenge-check fix in §1, no Render changes, no hosted configuration changes. Do not add anything to the rate card — admission here is a recommendation; an operator adds approved IDs to the private measured rate card.
- The controls were not retried in the expansion verification and are not retried here (except the two 520 retries in §3). A failed control is a failed control; report it.
- Results are local-egress; production/Render egress is unverified — say so in the report.
- Handles and raw titles are confined to the local run log. Do not put them in the report or the repo.

## Deliverable

- Per-source results for all 28: admitted, not admitted (with the reason), or untestable.
- The challenge-check fix (what changed, and evidence it no longer flags normal pages).
- The completed register state for Last.fm and LinkedIn.
- The fee-coverage checklist for No.
- The new allowlist ceiling (15 + any newly admitted sources).
- Zyte Stats reconciliation for every attempt (unique tags, as before).

## Report back

- What was changed and where.
- Per-source control results, before and after any fix.
- Anything that surprised you, especially any source where the fixed challenge check changes the answer, and any supplied handle that did not resolve.
