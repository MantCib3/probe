# Brief: build the real paid path (rate card + jobs API)

**For Copilot. Approved by No 3 Dec 2026. Revised 3 Dec 2026 (v2) — incorporates review feedback; verification is explicitly deferred (see §4). Base pin updated 4 Dec 2026 to `2d2baf7` (staging moved when PR #10 intake + PR #11 RuneScape merged).**

## Background

The pilot (Route B harness) ran 3 Dec 2026: **9/20 correct verdicts ("Promising, unproven")**, 7/15 positives found (47%), 0 false positives, cost US$0.00453. Baseline arithmetic (reconciled): 9 = 7 positives found + 2 controls correct `not_found`; the other 3 controls were `unknown` (inconclusive — not correct, not false positives). The harness proved Zyte resolves. Now build the real customer path so the full benchmark can run on it.

## What to build

### 1. Verify the detector-miss claim before fixing

Before changing anything, check the actual pilot responses for the three detector misses (Upwork, VSCO, Depop). Confirm from the recorded responses that Upwork/VSCO missed because the marker sits past 32 KB, and Depop missed because of the un-followed redirect — rather than a Zyte failure (block, error, empty body). "Detector misses, not Zyte failures" was stated in the pilot report but not verified against the responses. If any of the three was actually a Zyte failure, report it and do not treat it as a detector fix.

### 2. Fix the two paid-path gaps the pilot exposed

- **Body cap:** the paid path reads only the first 32 KB of a page. Measure where the Upwork and VSCO markers actually sit in the page body, then choose the new paid cap with margin over the deeper marker and state the number. Enforce the cap while streaming, with a timeout. Do not change the free engine's 32 KB cap or any free behaviour. Verify Upwork and VSCO now resolve.
- **Redirects:** the paid path does not follow redirects (`followRedirect: false`). Depop missed because it redirects (308). Follow redirects in the paid path, hop by hop with `followRedirect: false`, so each redirect target is validated by the same SSRF/DNS guard the free engine uses (redirect targets must be validated; never follow a redirect to a private address). Do not let Zyte follow redirects silently — if Zyte follows them, the targets cannot be validated. State the approach in the PR.
  - Maximum hops: set a limit (e.g. 5) with loop detection; allow `https` only.
  - Cross-host redirects: a redirect off the source's domain must not be followed unless the target host is the same site (same registrable domain); a marker from a different site must not count as a found. State the rule.
  - Cost: each hop is a separate Zyte request. State how hops are charged (each hop billed as its own attempt), how they are recorded in the reservation and ledger, and whether they count toward the 20-attempt verification cap (they do — count every Zyte request).
  - Verify Depop now resolves.
- **Depop and the catalog flag:** the catalog marks Depop `needsBrowser`, but the pilot miss was a redirect. If Depop resolves over HTTP after the redirect fix, admit it in `http` mode and treat the catalog flag as stale (note it in the PR). Do not invent a browser-mode rule change, and do not leave Depop off the rate card — if it is off the card the jobs API will reject it and the verification cannot confirm it resolves.
- **Carry in the `zyte.js` expectedStatus fix:** the pilot branch passes `site.expectedStatus` to the classifier for every source (aligning paid with free). Apply the same one-line change here. The pilot report (`pilot-report.md`) contains the written note justifying it; cite it in the PR.

### 3. Pilot-scoped rate card + jobs API

- Build a rate card (`lib/billing/config.js`) that admits ONLY the 13 pilot sources, keyed on **stable catalog IDs** (not display names — the names are inconsistent, e.g. `peoople (Creator)`). The 13: Anime-Planet, Avid Community, Beacons, Bookcrossing, Depop, Fiverr, Playstation Network, Quora, Udemy, Upwork, VSCO, Znanija, peoople (Creator). All in `http` mode.
  - **Pricing:** state the price per resolved source (or per attempt), the unit, and the rounding rule. The price must cover the Zyte cost (including any redirect hops) plus Stripe fees, with margin. Show the calculation in the PR; if the price does not cover cost, say so and do not ship a loss-making card.
  - **Unknown IDs:** reject any source ID not on the rate card before any reservation or charge. The jobs API must reject any source not on the rate card.
- Wire the rate card into the paid jobs API (`lib/routes/billing.js`) — the real customer flow (session, reservation, ledger, worker).
- Do NOT change the benchmark manifest (`lib/source-benchmark.js`) in this work. Do NOT change free behaviour.

### 4. Verification — deferred

Code, tests, and the PR can proceed now. **Verification is explicitly deferred** and is NOT part of this deliverable: the Zyte trial ends 3 Dec 2026 and the session flow uses Turnstile, which cannot be scripted without bypassing it. Do not bypass Turnstile and do not run verification without Zyte access. When verification becomes possible (paid Zyte plan confirmed, session flow available), the bar is:

- Re-run the pilot's 20 pairs through the real path (jobs API + billing + Zyte). **Expected result: 12/20 correct** (the 9 baseline plus the 3 detector misses converted), with **0 false positives as a hard requirement**. Meeting only 9/20 would mean the fixes did nothing.
- Specifically confirm Upwork, VSCO, and Depop now resolve.
- Report the per-pair verdicts and the Zyte cost.
- **False-positive evidence is thin:** only 5 negative controls cover 13 sources. Add controls when attempts allow (within the cap), and state the control coverage in the report.

## Tests (required)

- **SSRF:** private IPs, the metadata IP, IPv6, DNS rebinding, userinfo in the URL, and non-standard ports — for the redirect path and for direct paid requests.
- **Jobs API rejects an off-card source:** a source not on the rate card must be rejected before any reservation or charge.
- **Free-path regression:** the body-cap and redirect code are likely shared with the free engine — add a regression test proving free behaviour (32 KB cap, verdicts) is unchanged.
- **Body cap:** a test that a marker past the old 32 KB cap is now found, and that the new cap is enforced (a page larger than the cap is truncated, not read in full).

## Constraints

- Staging branch `2d2baf7` is the base (updated 4 Dec 2026: staging moved from `d8726a1` when PR #10 source-intake and PR #11 RuneScape fix merged). **The pilot branch `pilot/paid-20` is NOT the base** — do not build on it; re-apply only the `zyte.js` expectedStatus fix. Confirm staging with `git ls-remote` before starting; stop if staging has moved.
- No merges, no changes to `main`, no changes to free behaviour, no Render changes.
- No more than 20 paid attempts for the verification (the 20 pilot pairs only) without No's approval. Each redirect hop counts as a Zyte request toward that cap.
- If the jobs API needs a paid session (Turnstile, Stripe test card, consent, spending cap) or a worker process to test, use the proper test session flow — do not bypass it. If the session flow is blocked (e.g. the USD money-path flag is still 0), report it as blocked rather than working around it.
- The harness endpoint (`/api/staging-billing-paid-pilot`) is NOT part of the real path. Do not copy it. Do not merge `pilot/paid-20`.

## Deliverable

- The real-path code on a feature branch off staging, with a PR against staging (do not merge).
- The tests listed above, passing.
- A note stating verification is deferred, why (Zyte trial, Turnstile), and what remains for the full benchmark (rate-card expansion to the benchmark's sources, Zyte plan status).

## Report back

- What was built and where.
- The test results.
- Anything that surprised you, especially any place the brief was ambiguous and what you decided.
