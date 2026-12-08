# Brief: convert the 6 convert_free sources from manual-only to automatic

**For Copilot. Draft for No's approval — do not start until No says so.**

## Background

The 77-source disposition table lists 6 sources as `convert_free`: they are flagged `undetectable: true` (manual-only) in the catalog, but the table shows a real detectable contrast — free search can already tell found from not-found for them. The flag looks over-broad/stale. Converting them takes the automatic count from 272 to 278.

The 6 sources: **Threads, Spotify, Wellfound, Poshmark, Scribd, Pinterest.**

Browser-decisive results in the table: Pinterest found, Spotify found, Poshmark found, Wellfound not_found, Scribd not_found. Threads has no browser-decisive result recorded — verify it with extra care.

## What to do

For each of the 6 sources, in turn:

### 1. Verify free can detect it

Using the same detection code the nightly uses (`probeWithDeadline` → `normalizeResult`, the same path as `/api/staging-probe` and the source-intake test):

- **Positive controls:** at least 2 usernames known to exist on the platform. Each must resolve to `found`.
- **Negative controls:** at least 2 format-valid usernames known not to exist (long random strings that fit the platform's rules). Each must resolve to `not_found`.
- **Pass threshold:** all checks return the expected verdict. `blocked` or `unknown` on any control fails that run — do not retry to force a pass.
- Run each source's controls once (a single run is enough here — these are existing catalog entries being re-classified, not new candidates going through the full 3-run intake).

If a source fails verification, stop on that source and report it as "not convertible" with the evidence. Do not force it.

### 2. Convert it

- Remove the `undetectable: true` flag from the source's catalog entry in `sites.json`. Change nothing else about the entry.
- Run `scripts/sync-counts.js` so the 8 public count files match the new totals (the intake found that adding a source breaks the suite unless these are updated in the same commit — the same applies here).
- One commit per converted source, separate from any other work.

### 3. Report

Per source: verified (with the control verdicts) or not convertible (with the evidence). The new automatic total after conversion.

## Constraints

- Staging branch `2d2baf7` is the base (updated 4 Dec 2026: staging moved from `d8726a1` when PR #10 source-intake and PR #11 RuneScape fix merged). Confirm with `git ls-remote` before starting; **stop if staging has moved**.
- No merges, no changes to `main`, no changes to paid/billing code, no Render changes, no changes to the nightly.
- Do not change any other catalog entry. Do not add or remove sources — this is a re-classification of 6 existing entries only.
- Do not run any test during the 20:04 nightly window.
- Politeness toward target sites: space requests, use the project's existing request settings, and do not hammer a platform to force a pass.
- If anything in this brief conflicts with the repo as found, stop and ask rather than choosing silently.

## Deliverable

- The 6 catalog edits (one commit per converted source) on a feature branch off staging, with a PR against staging (do not merge).
- A report: per-source verification verdicts, the new automatic/manual totals, and any source that failed verification.

## Report back

- What was changed and where.
- Per-source verification results.
- Anything that surprised you, especially any source whose signal was harder to verify than expected.
