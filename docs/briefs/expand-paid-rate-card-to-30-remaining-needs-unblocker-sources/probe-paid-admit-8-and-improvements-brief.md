# Brief: paid expansion — admit the 8, found-only check for Muck Rack and PyPI, and process improvements

**For Copilot. Written 4 Dec 2026, revised after review. Awaiting No's go-ahead to hand over.**

## Background

The paid expansion fix round (4 Dec 2026) recommended 8 sources for the paid allowlist: **7cup, Cloudflare, CodePen, Kickstarter, Newgrounds, diigo, Redbubble, Peerlist** (provisional). The allowlist remains 15; the ceiling is 23 after admitting the 8. 40 Zyte attempts cost $0.007891. No false positives anywhere; no supplied handle was proved a research miss.

The same round fixed the supplemental challenge check (it now requires an explicit mitigation header, a narrowly matched interstitial title, or challenge structure + visible challenge text; all 4 diagnostic tests passed; Redbubble's false flag cleared). Peerlist's retained 500 JSON body explicitly says the user was not found, so it counts as a proper `not_found`.

Two sources emerged as **found-only candidates for paid**: **Muck Rack** (positive found, control Zyte 520) and **PyPI** (positive found, control challenge page). Each had only 1 negative control, so the error may not be consistent. **Spotify is NOT a candidate** — missing users returned found (false positives).

Two process gaps were found: **generated control handles were not retained**, limiting reproducibility; and the **Dec 3 census remains incomplete**, so Last.fm and LinkedIn stay on their Dec 2 `needs_unblocker` disposition. Fee coverage is still unverified (4-item Stripe checklist for No).

The found-only bar is deliberately strict: a false `not_found` is bad, but a false `found` is fatal. A found-only source must never report `found` for a missing user.

## Work

### 1. Admit the 8 recommended sources to the paid rate card

Add 7cup, Cloudflare, CodePen, Kickstarter, Newgrounds, diigo, Redbubble and Peerlist to the existing private measured rate card, so they become selectable. Before adding each one, confirm:
- It has a **stable catalog ID** (do not key on display names).
- Its endpoint/adapter is supported by the current paid implementation (some need reviewed support for their endpoints or adapters before the paid code can accept them — do the review, do not force it).
- It is **legally cleared** (no recorded terms restriction; confirm this per source, do not assume).
- Fee verification (§6) is complete or explicitly waived by No for this admission.

**Peerlist — one more control before admission.** Peerlist is admitted on one retained 500 body, and a 500 also looks like an outage. Run **one more control** (a new random format-valid handle) before adding Peerlist to the rate card. Confirm the control also returns the structured JSON "not found", and confirm the classifier matches the **JSON structure** (the specific field indicating an absent user) rather than a substring match on the text "not found". If the second control confirms it, admit Peerlist. If it does not, hold Peerlist and report why. This costs 1 Zyte attempt, counted in the cap below.

Do not admit any source outside §§1, 3 and 4 of this brief. The ceiling after this step is **23**. That is **not** a hard cap: §3 can add up to 2 more (found-only) and §4 up to 7 more, for a maximum ceiling of **32** if everything passes. No source outside this brief is admitted.

### 2. Fix control retention (process improvement) — run this first

The fix round did not retain generated control handles, so the exact controls cannot be reproduced from the log. **Do this before any new testing in §§3–4**, since those runs are the first ones it applies to. From now on, **retain in the local run log for every attempt**: the generated control handle, the status, the page size, the title, the challenge indications, the unique Stats tag, and the classifier verdict/reasons. Retain full bodies for flagged responses and for any control that returns an error (520, 500, challenge). This is a process fix, not a code change to the classifier or the free path. Apply it to §§3–4 and to all future verification rounds.

### 3. Found-only check for Muck Rack and PyPI

**Two positives each.** A single positive cannot rule out a generic page that resolves `found` for any handle. Use two verified positives per source:
- **Muck Rack:** andersoncooper (already verified) and **byron-kaye** — https://muckrack.com/byron-kaye — Verified, Reuters journalist; profile page loads with articles.
- **PyPI:** dstufft (already verified) and **matthewdeanmartin** — https://pypi.org/user/matthewdeanmartin/ — profile page loads with 65+ packages.

Both positives must resolve `found`. If either positive does not resolve `found`, the source does not qualify as found-only — report it and move on.

**Three varied controls each.** Four negatives with zero `found` does not bound the false-found rate tightly, and random format-valid handles can miss the dangerous case: a soft-404 that returns 200 for any handle. Vary the control shapes across the 3 controls per source: different lengths, one with dots or dashes, and one near-real or reserved handle. Verify each control handle is known not to exist before running it (a quick free check, or a handle that is clearly not a real account). A control that returns `found` is a false positive — the source is not admitted, found-only or otherwise.

**Interleave the controls.** If controls always follow the positive, a rate-based challenge could explain the pattern (the site starts challenging after N requests, and the later requests — the controls — get challenged). Interleave the control runs across the two sources (Muck Rack control 1, PyPI control 1, Muck Rack control 2, PyPI control 2, Muck Rack control 3, PyPI control 3) rather than running all of one source's controls before the other's. The sequential rule still applies per source (a control only runs if that source's positive was found).

**Admission bar.** A source qualifies as **found-only for paid** only when: both positives resolve `found`; all 3 controls never resolve `found` (they may return an error, a challenge page, or `unknown` — the error must be consistent in kind for missing users, not a mix of clean `not_found` and errors); and no control returns `found`. If the errors are inconsistent (e.g. one control returns a clean `not_found`, another a 520), the source is inconclusive — do not admit it; report the inconsistency. Record the found-only limitation in the catalog entry (as was done for Threads on the free path), so nobody mistakes an `unknown` for a `not_found`.

**Economics check.** A found-only source returns `unknown` for every missing user, so it only resolves when the profile exists. Before admitting one, confirm the rate card's per-attempt cost still makes it worth including: estimate the effective cost per resolved source (per-attempt cost divided by the expected resolve rate) and confirm it is below the $0.02 price floor and the $0.006 cost cap. If it is not, do not admit it even if it passes the technical bar.

**Cap for this step: 12 Zyte HTTP attempts** (4 positives + 6 controls + 2 headroom). If Zyte stops responding or returns an auth/billing error, stop and report blocked.

### 4. Retry the 7 Zyte 520 sources (one retry each)

Greasy Fork, SteamGifts, TryHackMe, Voices.com, Weibo, shutterstock and tripadvisor all returned Zyte 520 on their positive in the fix round. A 520 may be transient. Retry each positive **once**. If it 520s again, record it as provider-blocked and move on (do not burn further attempts). If a positive resolves `found`, run its control sequentially (only if the positive was found) and apply the normal admission bar. **Cap for this step: 14 Zyte HTTP attempts** (7 retries + up to 7 controls).

**CodeSandbox and Quizlet are NOT retried here.** They have already had two 520s each (the original expansion verification and the fix-round retry). Two consecutive provider failures is enough evidence they are provider-blocked; a third attempt would waste the cap.

### 5. Complete the disposition register

The Dec 3 census remains incomplete, which is why Last.fm and LinkedIn could not be confirmed. Complete (or re-run) the census so the register is current, and record whether Last.fm is `needs_unblocker` or `needs_headless_browser_unverified` and whether LinkedIn is `needs_unblocker` or `needs_proxy_rotation`. If the register cannot be completed, say so and keep both sources on their Dec 2 disposition. Do not mix observations from different runs to reconstruct a register.

The census uses the free engine (direct fetch), not Zyte, so it does not consume Zyte attempts. If any part of it does use Zyte, count those attempts against the cap below.

### 6. Fee coverage — flag for No, do not guess

The expansion report found fee coverage is not established. State exactly what needs confirming in the Stripe dashboard (the account's contracted percentage + fixed fee per charge including card type and cross-border; charge and settlement currency and the actual conversion rate/charges; how usage is batched into charges in practice; whether measured supplier cost plus all account-specific fees is covered by the approved price/margin at realistic batch sizes). Do not assume Stripe's published pricing is the account's agreement. **Paid execution stays disabled until this is verified by No.**

## Constraints

- Base is staging `2d2baf7`. Confirm with `git ls-remote` before starting; stop if staging has moved.
- **Cap: 27 Zyte HTTP attempts total** for this round (Peerlist second control 1 + §3 cap 12 + §4 cap 14). Retries count. If Zyte stops responding or returns an auth/billing error, stop and report blocked — do not keep spending.
- No merges, no changes to `main`, no changes to the free path, no Render changes, no hosted configuration changes. Rate-card admission (§1) is an operator step on the private measured rate card only.
- Do not add any source to the rate card that is not in §1 or admitted by §3/§4. Do not admit Behance (no verified handle) or Scribd (blocked + terms).
- Handles and raw titles are confined to the local run log. Do not put them in the report or the repo.
- Results are local-egress; production/Render egress is unverified — say so in the report.

## Deliverable

- The 8 sources added to the private measured rate card (or the reason any one was not added), including Peerlist's second control result.
- Muck Rack and PyPI found-only verdicts (admitted as found-only, not admitted, or inconclusive) with the control evidence retained, and the economics check for each.
- The 520 retry outcomes.
- The completed register state for Last.fm and LinkedIn.
- The fee-coverage checklist for No.
- The new allowlist count and ceiling (23 after §1; up to 32 if §3 and §4 all pass).
- Zyte Stats reconciliation for every attempt (unique tags, as before).

## Report back

- What was changed and where.
- Per-source control results, before and after any fix.
- Anything that surprised you, especially any source where the found-only bar changes the answer versus the full bar, and any 520 that cleared on retry.
