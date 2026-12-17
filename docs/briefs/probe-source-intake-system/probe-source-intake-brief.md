# Brief (v2): build the source intake so new sources can be proposed, tested, approved and added

**For Copilot. Approved by No 3 Dec 2026 for the free track; the paid track waits until the pilot passes and the nightly runs green (see decision 3).**

## Before sending (No to settle)

These three decisions change what Copilot builds. Fill them in, or the defaults apply.

1. **Does manual-only count toward the 500?** Default: no. Reports show "active automated" and "manual-only" as separate totals, and No decides later how they count against the paid-launch bar.
2. **Regional domains.** Mercari and Vinted each run on multiple regional domains. Default: one candidate per primary domain, with regional domains listed as follow-up candidates, not tested in this brief.
3. **What "backend ready" means.** No's decision (3 Dec 2026): the intake is split by track. **The free track starts now** — testing a candidate with free detection (direct fetch + classifier) does not depend on paid being ready, and the intake tries free first anyway. **The paid track waits** — testing whether Zyte or the browser can detect a source free can't needs the paid pilot to have passed. "Backend ready" for the paid track means: the pilot passes and the nightly runs green. Until then, candidates that free can't detect are reported as "free cannot detect; paid track pending" and are not forced into a fake signal.

## The problem

PROBE has 318 active sources (272 automated + 46 manual-only) and the paid-launch bar needs at least 500, but there is no way to add a source. The intake is a dead end:

- There is **no `addSource`** anywhere in the probe codebase (verified by grep, zero occurrences).
- There is **no write path to `sites.json`** from the server code. The catalog (663 entries, 318 active) is a static file edited by hand.
- There is **no candidate queue and no approval flow**. "candidate" in the code is a variable name in a `.find()` call, not an intake system.
- The source-editor in the lab only edits what a human types. It does not intake, test or approve candidates.

So reaching 500 needs the intake built first, not just more candidate names. Mercari and Vinted are the first two candidates and the acceptance test for the intake, not a separate job.

## Goal

A working intake: a new source can be **proposed**, its detection signal **tested** with evidence, **approved** by a human, and then **added** to the catalog. No source reaches `sites.json` without passing the test and the approval, and the approval is bound to the exact fields that were tested.

## Design decisions (made here, so Copilot does not have to guess)

- **Interface: CLI script plus file-based queue. No endpoint.** An endpoint creates a new write path to the catalog that would need its own auth. A script run by a human matches how the catalog is already handled (a static file). Copilot states in the README why this fits the codebase; if Copilot finds a concrete reason it cannot work, stop and ask, don't switch to an endpoint.
- **Current storage amendment (14 Dec 2026):** the tracked `tools/source-intake/source-candidates-public.json` contains proposal/review fields and aggregate test outcomes only. Control values, per-check usernames/URLs, and full test evidence belong in the gitignored `.local/source-intake/` store. The legacy tracked queue was exposed in public history; see [`docs/testing/source-intake-control-exposure.md`](../../testing/source-intake-control-exposure.md). Previously exposed controls must be rotated before reuse.
- **Candidate store:** the tracked candidates file holds sanitized proposal fields, aggregate evidence, the decision, and the content hash (below). Full checks and control material are retained only in the private local state.
- **Controls live outside `sites.json` and the tracked queue.** The positive and negative control usernames for each source are stored in the gitignored local state, not in `sites.json` or a public file. This keeps `sites.json` free of new fields while allowing private control reuse after exposure/rotation requirements are met.
- **Content hash binds everything.** On propose, compute a SHA-256 of the canonical (sorted-key, normalized) JSON of the *catalog-bound fields*. The test evidence and the approval each record that hash. If any catalog-bound field changes after testing, the hash changes, the evidence and approval are void, and the candidate returns to "proposed".
- **Copilot never approves.** Approval is a separate human command that takes `--approver` and an explicit confirmation. Copilot does not run it for real candidates.

## What to build

### 1. Propose a candidate

Submit with at least: name, profile URL pattern (with `{}` for the username), category, check method, the claimed detection signal (status code, `positiveMsg`, `expectedStatus`, etc.), and the metadata in section 5. The propose step also runs a **duplicate check** (see below) and refuses duplicates.

**Duplicate rule:** compare on the normalized registrable domain plus path pattern (lowercase, strip `www.`, ignore scheme and trailing slash), not on name. Report any match, including inactive catalog entries. A match against an inactive entry is reported as "possible revival", not blocked silently.

### 2. Test the candidate (the load-bearing part)

All checks run through the same detection code the nightly uses, so the test measures what production will measure. Verdicts are one of: `found`, `not_found`, `blocked`, `unknown`. **`blocked` means captcha, bot-wall, 403 or 429 challenge page, or rate-limit; it is never counted as `not_found`.**

**Controls**

- **Positive controls:** at least 2 usernames known to exist, chosen to be stable and non-personal (official, brand or long-lived accounts; not a random individual's profile). Each must resolve to `found`.
- **Negative controls:** at least 2 usernames known not to exist. Each must be *format-valid* for the platform (satisfies its length and character rules, so a format rejection cannot masquerade as "not found"). Generate them as long random strings that fit the rules and record the generated values. Each must resolve to `not_found`.
- **Blocked is a failure of the signal, not a pass.** A `blocked`, `unknown` or false-`found` verdict on any control fails that run.

**Repeatability**

- **3 runs**, each consisting of the full control set (2 positive + 2 negative = 4 checks per run), **spaced at least 1 hour apart** (so it is not just testing a cache or a single burst from one IP).
- **Pass threshold: all checks in all runs return the expected verdict.** No retries to get a pass; a failed check stays failed in the record. If one run fails, the candidate fails the signal.
- Record every attempt privately: timestamp, username, URL, HTTP status, verdict, and the egress environment (where the test ran from). Only aggregate counts/outcomes belong in the tracked queue.

**Production reachability**

- The test must run from the same network environment as the nightly if that is possible without changing Render. If it is not possible, record that the egress differs and flag the candidate "production reachability unverified". That flag appears on the approval screen and in the report. (Re-verification against the production path is the follow-up below.)

**Manual-only fallback**

- If no real detection signal is found in reasonable effort, or the signal fails, the candidate is marked **manual-only** (per No's rule: a wrong `found` costs more than an honest manual check). It is never forced into a fake signal. "Reasonable effort" is capped at 3 distinct signal attempts per candidate; list what was tried.

**Evidence storage**

- Store all of the above with the candidate, tied to the content hash, so the approval decision is made from evidence, not from a claim.

### 3. Approve or reject

- A human approves or rejects each *tested* candidate via a separate command. Record: decision, approver, timestamp, the content hash, and the evidence id it was based on.
- **Approval is only accepted if** (a) test evidence exists, (b) the evidence hash equals the candidate's current hash, and (c) the test passed (or the candidate is manual-only). Otherwise the command refuses.
- Rejected candidates stay in the record with the reason and are checked by the duplicate rule so they are not re-proposed blindly.

### 4. Add to the catalog

- On an approved candidate, the add step **recomputes the content hash and refuses on mismatch**, then writes to `sites.json` with the verified fields (name, url, urlMain, category, checkMethod, and the detection fields the test confirmed: `positiveMsg`, `expectedStatus`, `positiveMissingStatus`, etc.).
- The write goes through the same validation the catalog already expects. The new source counts in the active total (automated sources) or the manual-only total, per decision 1 above.
- The addition is a reviewable change: one commit per added source, separate from the intake code.
- The add step never modifies any existing entry. It appends only.
- **Count files:** the repo has a test (`source-count.test.js`) that checks the source counts in `index.html`, `script.js`, `script.min.js`, `llms.txt`, `package.json`, `roadmap.html` and two blog pages match `sites.json`. Adding a source to `sites.json` alone breaks the suite, so the add step also updates those counts in the same commit. The "appends only" rule is about catalog entries, not the count numbers.

### 5. Metadata classification

Each candidate carries the metadata No wants for enrichment: category plus the classification fields the catalog already uses (detectability, check method, whether it needs a browser, unblocker or API key, and any terms or login-wall flags). **Reuse the fields the catalog itself already uses; do not invent new ones.** The 77-source disposition table is NOT in the probe repo (it lives in Muse's workspace as `probe-paid-77-sources.csv`); cite it, do not copy its paid-eligibility columns into the catalog.

## First candidates (acceptance test)

1. **Mercari**, marketplace, public seller profiles.
2. **Vinted**, second-hand fashion marketplace, public member profiles.

Both were checked as absent from the catalog by name. Re-check with the duplicate rule above (domain-based) and report the result. Run them through the intake exactly as built: propose, test, report verdicts. Do not add them by hand-editing `sites.json`.

**Outcome (3 Dec 2026): free cannot detect either; paid track pending. No's decision: ignore both — do not mark manual-only, do not add. The current setup (laptop testing, production-reachability flag, first nightly after adding as the production check) stays as-is; No does not want automatic production testing of candidates.**

**Approval stays with No.** Copilot reports each candidate as passed, failed or manual-only, with evidence, and stops at "awaiting approval". If No approves, the addition lands as its own commit.

## Gate tests (run against a temporary copy of the catalog, never the real `sites.json`)

Show each of these working, with output:

1. **Add with no approval** → refused.
2. **Approval with no test evidence** → refused.
3. **Edit a candidate after testing, then try to approve or add** → refused (hash mismatch).
4. **Soft-404 fixture:** a local test server that returns 200 for every username, proposed with a status-code signal → must fail the negative control and be rejected or marked manual-only. This is the classic false-positive and the main proof the gate works.
5. **Flaky fixture:** a server whose answer changes between runs → must fail repeatability.
6. **Blocked fixture:** a server returning a 403 or captcha page for the negative control → must record `blocked`, not `not_found`, and fail the signal.
7. **Happy path end to end** on the temp copy: propose → test → approve → add, ending with the source present and active.

## Verification (before reporting done)

1. Gate tests 1 to 7 pass, with output attached.
2. Mercari and Vinted have been run through the intake, with evidence and status reported (passed / failed / manual-only / awaiting approval) and the production-reachability flag if it applies.
3. The real `sites.json`: the 318 existing active sources are unchanged (diff shows only appended entries, and only if No approved them). No existing entry's fields are modified.
4. Full test suite passes with no new failures.

## Read-only investigation (include in the report; do not build)

The catalog has 345 inactive entries (663 minus 318). Report a breakdown of *why* they are inactive (dead site, blocked, broken signal, policy, other) based on what the catalog fields and git history show. Reviving some may be a faster route to 500 than 228 new automated sources, and the breakdown decides that. Report only; do not reactivate anything. Note: all 345 are just `defunct: true` with no reason field (only 4 have a note), so the breakdown will need git history, not just the catalog.

## Follow-up, not in this brief

- **Re-verification:** a command that re-runs each source's stored controls, to be wired into the nightly later so catalog rot is caught. Do not change the nightly in this work; the intake only needs to store the controls in a form this command can use.
- **Regional domains** of Mercari and Vinted as separate candidates.

## Deliverable

- The intake code in the probe repo (staging branch only) with a short README explaining the flow: propose → test → approve → add, and why CLI plus file queue was chosen.
- Test evidence and status for the two candidates.
- A PR in `MantCib3/probe` against staging, with intake code and each data addition in **separate commits**, and a description of what was built and the candidates' outcomes. **Do not merge.** No merges.

## Report back

- What was built and where (files, commands, queue and controls file paths).
- The two candidates' results: signal found or not, verdicts per run, status.
- The gate-test output, especially the soft-404 case.
- Test suite results.
- The inactive-entries breakdown.
- Anything that surprised you, especially any candidate whose signal was harder to verify than expected, and any place the brief was ambiguous and what you decided.

## Constraints

- **Sequencing:** per No's 3 Dec decision, the intake is split by track. **Free track: start now** — testing candidates with free detection does not wait on the backend. **Paid track: waits** until the pilot passes and the nightly runs green. Candidates free cannot detect are reported as "free cannot detect; paid track pending".
- Staging branch `d8726a1` is the base. Confirm with `git ls-remote` before starting; **stop if staging has moved**.
- No merges, no changes to `main`, no changes to paid or billing code, no Render changes, no changes to the nightly.
- The intake is the only path into `sites.json`. Do not hand-edit it.
- Do not run any test or intake command during the 20:04 nightly window.
- Politeness toward target sites: space requests, use the project's existing request settings, and do not hammer a platform to force a pass.
- If anything in this brief conflicts with the repo as found, stop and ask rather than choosing silently.
