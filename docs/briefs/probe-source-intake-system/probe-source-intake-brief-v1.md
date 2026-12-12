# Brief: build the source intake so new sources can be proposed, tested, approved and added

**For Copilot. Draft for No's approval — do not start until No says so.**

## The problem

PROBE has 318 active sources and the paid-launch bar needs at least 500, but there is no way to add a source. The intake is a dead end:

- There is **no `addSource`** anywhere in the probe codebase (verified by grep — zero occurrences).
- There is **no write path to `sites.json`** from the server code. The catalog (663 entries, 318 active) is a static file edited by hand.
- There is **no candidate queue and no approval flow**. The word "candidate" in the code is just a variable name in a `.find()` call, not an intake system.
- The source-editor in the lab only edits what a human types. It does not intake, test or approve new candidates.

So reaching 500 sources needs the intake built first, not just more candidate names. Two candidates are already identified and waiting (Mercari and Vinted — verified absent from the catalog) — they are the first test cases for the intake once it exists, not a separate job.

## Goal

A working intake: a new source can be **proposed**, its detection signal **tested** with evidence, **approved** by a human, and then **added** to the catalog. No source reaches `sites.json` without passing the test and the approval.

## What to build

### 1. Propose a candidate

A way to submit a new source candidate with at least: name, profile URL pattern (with `{}` for the username), category, check method, and the claimed detection signal (what distinguishes an existing account from a missing one — e.g. status code, `positiveMsg`, `expectedStatus`). A file-based queue (e.g. a candidates file) or an endpoint both work — pick the simpler one that fits how the codebase already stores state, and say which you chose and why.

### 2. Test the candidate (this is the load-bearing part)

Before any candidate can be approved, the intake must verify its detection signal with evidence:

- **Positive control:** a username known to exist on the platform must resolve to `found`.
- **Negative control:** a username known not to exist must resolve to `not_found` (not `unknown`, not a false `found`).
- **Repeatability:** the signal must hold across more than one check (not a single lucky fetch). Record the attempts and the verdicts.
- **Manual-only fallback:** if no real detection signal can be found in a reasonable effort, the candidate is marked manual-only (per No's rule — a wrong `found` costs more than an honest manual check), not forced into a fake signal.
- The test evidence is stored with the candidate (what was checked, when, what the verdicts were), so the approval decision is made from evidence, not from a claim.

### 3. Approve or reject

A human (No) approves or rejects each tested candidate. The intake must record the decision, who made it, and the evidence it was based on. Nothing is added to the catalog without an explicit approval. Rejected candidates stay in the record with the reason, so they are not re-proposed blindly.

### 4. Add to the catalog

Once approved, the candidate is written to `sites.json` with the verified fields (name, url, urlMain, category, checkMethod, and the detection fields the test confirmed — `positiveMsg`, `expectedStatus`, `positiveMissingStatus`, etc.). The write must go through the same validation the catalog already expects, and the new source must be counted in the active total. The addition is a reviewable change (a PR or a logged write), not a silent edit.

### 5. Metadata classification

Each candidate carries the metadata No wants for source enrichment: category, and the classification fields the catalog uses (detectability, check method, whether it needs a browser/unblocker/API key, and any terms or login-wall flags). Do not invent new metadata fields beyond what the catalog and the 77-source disposition table already use — reuse those.

## First candidates (run through the intake once it is built)

1. **Mercari** — marketplace, public seller profiles. Verified absent from the catalog.
2. **Vinted** — second-hand fashion marketplace, public member profiles. Verified absent from the catalog.

These two are the acceptance test for the intake: propose them, test their signals, and report the verdicts. Do not add them by hand-editing `sites.json` — they must go through the intake, or the intake has not been proven.

## Verification (before reporting done)

1. The intake exists and each step works end to end: propose a candidate, test it (positive + negative controls recorded), approve it, and see it in `sites.json` as an active source.
2. Mercari and Vinted have been run through it, with their test evidence and approval status reported (whether they passed, failed, or landed as manual-only).
3. A candidate with a bad signal is rejected (or marked manual-only) and does **not** reach `sites.json`. Show one such case, real or synthetic, to prove the gate works.
4. The existing 318 active sources are unchanged except for the two new additions (if approved). No existing source's fields are modified.
5. Full test suite passes with no new failures.

## Deliverable

- The intake code (in the probe repo, staging branch only) with a short README or comment explaining the flow: propose → test → approve → add.
- The two candidates' test evidence and approval status.
- A PR in `MantCib3/probe` (staging branch) with a description of the intake, what was built, and the two candidates' outcomes. **Do not merge.** No merges.

## Report back

- What was built and where (files, endpoints or queue).
- The two candidates' results (signal found or not, verdicts, approved / manual-only / rejected).
- The rejection/manual-only proof case.
- Test results.
- Anything that surprised you, especially any candidate whose signal was harder to verify than expected.

## Constraints

- **Sequencing:** per No's 2 Dec decision, the backend comes first and source-pipeline work comes after the backend is actually working. This brief is written now so it is ready, but do not start building it until No says the backend is ready for it (or explicitly tells you to start now).
- Staging branch `d8726a1` only as the base. Confirm with `git ls-remote` before starting; **stop if staging has moved**.
- No merges, no changes to `main`, no changes to the paid/billing code. No Render changes.
- Do not add sources by hand-editing `sites.json` outside the intake. The intake is the only path in.
- Do not run this during the 20:04 nightly window.
