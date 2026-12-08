# PROBE paid admit-8 fix brief

**For Copilot. Clear the blockers that stopped the admit-8 run from applying any admissions, so the 7 conditional drafts (and Peerlist) can be admitted. The admit-8 run (4 Dec 2026) applied nothing: the allowlist stays at 15. This brief fixes the technical blockers. The fee gate, the legal/permission clearance and the PyPI economics decision are No's, not Copilot's, and are flagged below — do not decide them here.**

## Background

The admit-8 brief (§1) required four prerequisites per source before admission to the private measured rate card: a stable catalog ID, endpoint/adapter support reviewed, legal clearance, and fee verification complete or explicitly waived by No. The run found the first two unmet and the last two unverified, so all 7 drafts are conditional only and Peerlist is held. The full run report is `paid-admission-report.md` and the drafts are `paid-admission-drafts.json` in the session workspace — read them before starting. The state was `conditional_drafts_not_apply_ready`, `rateCardModified: false`, `feeVerificationComplete: false`, `feeGateWaived: false`.

## Base pin

- Work on a **new branch off staging `bd25e84`**. PR #12 (the real paid path) has merged into staging, so the `feat/paid-real-path` branch is gone — do not work on it. Base staging is **`bd25e84`** (full `bd25e8419ffc81f36ca4fb698a547e35f0d82491`). Confirm with `git ls-remote` before starting; stop if staging has moved.
- PR against **staging**. No merges.

## Scope

### 1. Stable catalog IDs

Assign a stable `sourceId` to each of the 7 drafts: **7cup, Cloudflare, CodePen, Kickstarter, Newgrounds, diigo, Redbubble**. Also assign one to **Peerlist** (held, for the classifier fix in §4) and, if it is straightforward, to **Muck Rack** and **PyPI** (held, for later). Rules:
- IDs are stable catalog IDs, not display names. Use the existing ID scheme in the catalog (lowercase slug form, e.g. the form already used by the 13 pilot sources and by Etsy/Poshmark). Do not invent a new scheme.
- The ID must be the key the rate card, the jobs API, the UI and the worker all use — one ID per source, consistent everywhere.
- Record each ID in your report. Do not construct a rate-card entry — the private measured rate card is operator-only; you stage the drafts, you do not apply them.

### 2. Allowlist

Admit the 7 drafts to the code allowlist (the gate that currently excludes all of them). This is a code change, not an operator task — that is why it is in this brief. Admit only the 7 drafts in §1. Do not admit Peerlist, Muck Rack or PyPI to the allowlist in this step (they are held for separate reasons, see §§4–5). Do not admit any other source.

### 3. Endpoint / adapter support

Review and support the paid transport for each source that the run flagged. For each one, state in your report what you changed and why it is safe (SSRF/DNS-validated, same rules as the existing paid path). Do not weaken the SSRF guard, the redirect rules, or the body-cap rules.

- **Cloudflare and diigo:** the paid config rejects the catalog API endpoint. Review the catalog `apiUrl` for each. If the API endpoint is safe and supported, enable it in the paid path. If it is not, document why and use the plain profile URL instead — but only if the plain profile URL resolves the source (verify it; do not assume).
- **Redbubble:** the paid config rejects the catalog custom endpoints. Review them and support the ones that are safe, or document why the plain profile URL is used instead (verify it resolves).
- **Newgrounds:** the paid config rejects the request adapter, and the username-dependent hostname requires a reviewed safe-host policy. Review the adapter and define the safe-host policy for the username-dependent hostname (which hosts are allowed, and why). Do not allow an arbitrary hostname.
- **7cup, CodePen, Kickstarter:** the run found the plain-profile template is supported once a stable ID and allowlist approval exist. Confirm that (no endpoint change expected), and report the confirmation.

### 4. Peerlist — classifier change (Template D)

Peerlist is held because the classifier returns `not_found` for **any** HTTP 500 via the catalog `notFoundStatus: 500` field, and does not enforce the JSON structure. The second control's retained 500 JSON body explicitly says the user was not found, but the classifier never checks the body for a 500 — `classifyJsonResponse` runs only inside the `expectedStatus` branch and the `sc === 200` branch, and a 500 falls through to `unhandled_status_500` → `unknown` (verified by Muse at staging `2d2baf7`; **re-verify at `bd25e84` before starting, since the classifier changed in PR #13** — confirm the `notFoundStatus` check still runs first and the JSON check still does not run for a 500). So the `not_found` Peerlist currently produces cannot distinguish an outage 500 from a genuine absent-user 500.

Change the classifier so that a 500 returns `not_found` **only when a reviewed structured predicate matches the body** (the specific absent-user field in the JSON structure, not a substring match on "not found" — a 500 also looks like an outage). A bare 500 with no matching predicate must stay `unknown`.

This is a **classifier change**, so it goes through **Template D** (from the testing standardisation plan): a live full-catalog regression is non-deterministic, so use **record-and-replay against a frozen response corpus**, with the pass criterion **"no verdict changes except the intended ones"**. The intended change is Peerlist's 500 handling only. Tie the change to the classifier hash computed in the lab's runtime fingerprinting. Do not change any other source's verdict. Report the regression result (how many verdicts changed, and that only Peerlist's changed).

Do not admit Peerlist to the allowlist in this brief. The classifier fix is the prerequisite; admission is a separate step after the fix is verified.

### 5. Verification

Re-run the paid checks for the sources fixed in §§1–3 (the 7 drafts) and for Peerlist after the classifier fix, to confirm the blockers are cleared. Rules:
- Use the existing paid verification runner (the control-retaining runner from the admit-8 run, `paid-admission-run.js`), with the same retention rules (control handles, tags and verdicts in the local run log; handles out of the report and repo).
- **Cap: 20 Zyte HTTP attempts** for this verification. Stop and report if the cap is reached or if a provider error blocks the run.
- For each source, run a positive + sequential control (control only runs if the positive was found). Reconcile every attempt with Zyte Stats by unique tag and report the total cost.
- Report per source: admitted-to-allowlist (yes/no), endpoint/adapter now supported (yes/no + what changed), positive found (yes/no), control not_found (yes/no), and any remaining blocker.

## Not in scope — No's decisions

Do not decide these. Flag them in your report as outstanding.

- **Fee verification / fee gate.** The Stripe fee-coverage checklist (contracted %, currency/conversion, batching, cost+fee coverage) is unverified and not waived. That is No's checklist. Do not waive it, do not guess the fees, and do not apply the private rate card.
- **Legal / permission clearance.** Platform permission for ongoing commercial automation has not been established by the recorded policy evidence, per source. That is a review task for No. Do not clear any source on legal grounds.
- **PyPI economics.** PyPI passed the found-only technical sample but is held because the per-request supplier ceiling divided by the assumed 0.5 resolve rate exceeds the $0.006 effective cost cap. Whether to adjust the cap, the price, or drop PyPI is No's pricing decision. Do not change the cap or the price.
- **Muck Rack.** Inconclusive (controls inconsistent, final positive returned provider 520). Do not re-run it in this brief — it needs a fresh found-only check, which is a separate step.
- **Rate card.** Do not modify the private measured rate card and do not apply any draft to it. You stage the drafts; the operator applies them.

## Constraints

- **No merges.** No merges the PR.
- **No Zyte spend beyond the §5 cap (20 attempts).** No browser-mode attempts.
- **No real handles in the report or the repo.** Control handles, tags and verdicts go in the local run log only.
- **Do not weaken the SSRF guard, the redirect rules, or the body-cap rules.** The paid path's 512 KiB evidence cap, hop-by-hop redirect validation, and same-registrable-domain rule all stand.
- **One commit per source** for the ID/allowlist/endpoint changes, plus one commit for the Peerlist classifier change, collected into the PR. State the commit list in your report.
- **If staging has moved from `bd25e84`, stop and report.** Do not rebase onto a new tip without No's go-ahead.

## Deliverable

A PR against staging containing: stable IDs for the 7 drafts (+ Peerlist, and Muck Rack/PyPI if assigned), the allowlist change for the 7 drafts, the endpoint/adapter support changes in §3, and the Peerlist classifier change (Template D, with the record-and-replay regression). Plus a verification report (per §5) in the session workspace.

## Report back

In your session report, state:
- The stable ID assigned to each source.
- Per source: what endpoint/adapter change was made (or that none was needed), and whether the verification positive + control passed.
- The Peerlist classifier change and the Template D regression result (verdicts changed, and that only Peerlist's changed).
- The Zyte attempt count, the Stats reconciliation, and the total cost.
- The outstanding items (fee gate, permission, PyPI economics, Muck Rack) flagged as No's decisions, with nothing decided on them.
- Confirmation that the private rate card was not modified and no real handles appear in the report or the repo.
