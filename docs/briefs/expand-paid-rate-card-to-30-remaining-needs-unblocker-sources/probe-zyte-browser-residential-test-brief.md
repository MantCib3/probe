# Brief: Zyte browser + residential test on the headless and residential buckets

**For Copilot. Read-only diagnostic — no catalog, classifier, allowlist, or paid-path changes. No PR, no merge.**

## Why this test exists

The 77-source disposition put 10 sources into buckets Zyte datacentre was never tried on: 8 need a headless browser, 2 need a residential proxy. The only browser test so far (3 Dec) ran 8 sources, one sample each, in a rush before the Zyte trial ended that day, and resolved 0/8 — and its own brief warned that a failure there does not mean browser mode can't do it (it may have been a proxy issue). Residential proxies were explicitly excluded from that test and have never been tried or priced. This test closes that gap: does Zyte's browser rendering and/or residential proxy resolve these 10 sources?

## Modes — pinned parameter sets

Zyte's API treats rendering and proxy type as separate parameters, so the two modes are defined by intent below. Confirm the exact request parameters from the Zyte docs and the existing paid integration code before running anything, and record the exact parameters used per attempt — do not guess parameters.

- **Mode B (browser):** browser rendering on (`browserHtml`) with the default (datacentre) proxy.
- **Mode R (residential):** plain HTTP body (`httpResponseBody`) with a residential proxy.

**Set A — needs_headless_browser (8 sources), first mode B:**
eBay, Society6 (`needs_headless_browser_unverified`), Buy Me a Coffee, Truth Social, ACF, Etoro, Pr0gramm, Prose.

**Set B — needs_residential_proxy (2 sources), first mode R:**
Facebook, Unsplash.

**Retry flips one variable only.** If a source fails in its first mode, retry it once in the other mode by changing exactly one parameter: a Set A retry keeps browser rendering on and switches the proxy to residential; a Set B retry keeps the residential proxy and switches browser rendering on. Never change rendering and proxy type in the same attempt — that would silently change two variables at once.

## Pairs and controls

**Pairs:** one verified positive pair per source, from the ground-truth registry (`confirmed-pairs.csv`, same ground truth as the pilot). Do not invent handles, and do not run a manual fetch as a substitute. If a source has no verified positive in the registry, report it as untestable — do not fall back to any other table. (Note: Etoro and Pr0gramm had no verified positive in the research files checked on 6 Dec; the registry is the authority — if it has none either, they are untestable in this run, which drops Set A to 6 testable sources. See the threshold section for the denominator.)

**Controls (sequential, same mode as the positive):** run the positive first. Only run that source's control (1 format-valid random handle known not to exist, same method as the pilot controls) if the positive came back `found` — a control only matters to check for a false positive, and if the positive fails the control tells you nothing. **The control always runs in the mode that produced the positive** (a mode-B positive gets a mode-B control; a retry-mode positive gets a control in that retry mode). A `found` on a control is a false positive and must be reported as such.

## Cap accounting

**Cap: 30 attempts total. Do not exceed 30 without the operator's approval.** The cap covers every Zyte request: positives, retries, and controls. Per source the maximum is 3 attempts (positive in mode 1; control in mode 1 if found; OR retry in mode 2 if failed, plus a control in mode 2 if the retry found). 10 sources × 3 = 30, so the cap fits the worst case exactly — but only because controls in a retry mode count toward the cap and run in that mode, as stated above. Zyte spend is approved within this cap (PAYG; the trial has ended and the operator is fine spending on Zyte). Record the cost of every attempt.

## How a verdict is produced

Fetch the page via the Zyte API, then run the existing classifier on the returned HTML (the same `normalizeResult` / classifier logic the engine uses, with the source's catalog fields) to produce the verdict (`found` / `not_found` / `unknown` / `blocked`). Do not decide the verdict by hand or by a one-off string match. If the classifier cannot be run on the returned HTML, state that and report the raw outcome instead — do not invent a verdict.

**Record which field was fed to the classifier** for every attempt (`browserHtml` or `httpResponseBody`). The classifier was built around raw HTTP responses; rendered DOM can differ from the HTTP body (hydrated content, injected scripts), so browser-mode results may not be directly comparable to HTTP-mode results — the field log is what makes that visible.

**Challenge-page check (pinned definition).** A response counts as a challenge page if ANY of these hold: the title matches /just a moment|attention required|verify you are human|captcha|access denied|forbidden/i; the body contains `cf-challenge`, `challenge-platform`, `hcaptcha`, or `recaptcha`; or the status is 403/429/503 together with a challenge header. A `not_found` on a positive may be a challenge or interstitial page, not a real answer. For every attempt, log whether the response meets this definition, and record the page size (bytes) and title. A blocked page must be recorded as `blocked`, never as `not_found`.

**Challenge-page check for `found`.** A `found` on a status-code check may be a challenge page returning 200. For every `found`, record whether the returned page contains the username / profile marker — a `found` with no username in the page must be flagged as a suspected false found, not reported as a clean resolve.

**Rendered-shell check.** For browser-mode attempts, a 200 shell with client-rendered "not found" is common for SPAs (Buy Me a Coffee, Truth Social). Log the page size and a "rendered fully?" flag: a small page (a few KiB) with a generic title is a possible unrendered shell, not a real `not_found`. The block-page check partly covers this; the size + flag make it explicit.

## Reporting

Per source: does either mode resolve it (positive `found` + control `not_found`, with the username present in the page)? Plus the total Zyte cost, the cost per resolved source (both measures below), the latency per request, and the request count. **Report these as indicative, not conclusive** — a single sample per source cannot separate "unlocks" from luck.

**Cost per resolved source — report both, threshold on all-in:**
- **All-in:** total spend on all attempts in the run ÷ number of sources resolved cleanly.
- **Resolved-only:** spend on the attempts that produced the clean resolves ÷ number of sources resolved cleanly.
- The recommendation threshold applies to the **all-in** figure (the honest reading — every attempt costs money, resolved or not). The threshold is the billing kill threshold: cost per resolved source at most 30% of a $0.02 floor — $0.006.

**Recommendation threshold:** a mode **supports running a larger battery** if at least 3 sources resolve cleanly in that mode (positive found, control not_found, username present) at an all-in cost per resolved source within $0.006. The denominator is the number of **testable** sources in that mode — report it explicitly (e.g. if Etoro and Pr0gramm are untestable, the browser denominator is 6, not 8). This is a diagnostic, so the recommendation is "supports/doesn't support a larger battery," not "worth building the lane."

**What this does NOT do:** this is a diagnostic, not an admission. Resolving here does not admit a source to paid. Admission still needs the Template C battery, the allowlist change, the fee check, and the permission call — and for Facebook, the terms restriction is still open and is the operator's call, not something this test settles.

## Constraints

- Base: probe staging `a2fcf92`. **Stay on `a2fcf92` for the run** (reproducibility — the test is a diagnostic against a fixed catalog/classifier). Verify the tip before starting; if it has moved, record the new tip and that the run stayed on `a2fcf92`. A moved pin is never a reason to stop.
- **Facebook precondition:** the two Facebook attempts send paid requests at Facebook while its terms restriction is open. Do not run the Facebook attempts until the operator confirms in his own words (one line) that running this diagnostic is permitted — separate from any admission decision. The other 9 sources proceed regardless.
- No catalog, classifier, allowlist, rate-card, or paid-flag changes. No Zyte calls beyond the 30-attempt cap.
- Keep the real handles in a local, uncommitted run log only — the report uses row/source labels. **The run log stores derived fields only** (verdict, size, title, flags, mode, parameters, cost) — no HTML bodies.
- Record per attempt: source, mode (B / R, with the exact parameters used), which field was fed to the classifier, expected verdict, Zyte/browser HTTP status, verdict, match, page size, title, whether it meets the challenge-page definition, whether the username appears in the page, whether the page rendered fully, latency, and Zyte cost from Stats.
