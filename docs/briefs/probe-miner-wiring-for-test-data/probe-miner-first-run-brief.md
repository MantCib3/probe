# PROBE miner first run brief

**For Copilot. The miner wiring is merged (probe-lab PR #10, lab main `cde6549`). This brief is only the first live run — the §3 verification from the wiring brief, which never ran. No code changes are in scope; the deliverable is a verification report plus admitted candidates in the intake file.**

## Background

The miner exists to fix the data problem: known positives today come from a single frozen WMN snapshot — one username per source, with PROBE's own verdict as the only live check. The holdout's 150 hardcoded positives are famous accounts recorded as found even when they 404. The consequence is concrete: the paid expansion verification had 24 of 32 sources untestable for want of a verified pair, and the control preflight (5 Dec) shows 0 sources meeting the fresh-control bar.

The wiring (`src/mine.js` + the `"mine"` npm script + `--admit`, the path fixes, the tests, `docs/miner.md`) merged 6 Dec 10:52 AEST as probe-lab PR #10. The miner has still never run. A first run producing usable positives is the proof it works and is integrated — the operator's priority (6 Dec 20:00 AEST).

The operator's go-ahead (30 Nov 2026) covers the design: call the miner for any source with no fresh reviewed positive, live-probe each mined username through the real probe plus a paired synthetic control, admit only ones that pass as registry candidates, with human review still gating calibration.

## Base pin

- Work on probe-lab `main` at `cde6549` (verified 7 Dec 2026 — merge of PR #10, "feat/holdout-miner-wiring"). Confirm the current tip with `git log -1` before starting.
- **Mismatch rule — fix it, don't stop.** The pin, line numbers, file paths and stated facts were verified on the day this brief was written; the code may have moved since. If something in this brief doesn't match what you find, fix the mismatch in your work and continue: re-pin to the current tip (re-read the mechanism files at the new tip, confirm the mechanism is unchanged, record the new pin in your report), correct the line number or path, adapt to the change. Use the current code as the source of truth, and record exactly what differed and what you changed. Stop only if: (a) the code this brief depends on does not exist at all; (b) a security control the brief relies on is gone or weakened; (c) the change alters what passes or fails (the bar itself); or (d) you lack the access to proceed (logs, secrets).
- **No PR from this brief.** This is a run, not a code change. If the run is blocked by a code defect, stop and report the defect (the failing command and its output); do not widen the scope into a fix PR.

## Working directory

Work in the lab checkout on the laptop (`C:\dev\probe\source-accuracy-lab`; the probe checkout is `C:\dev\probe\random-new`). All paths below are relative to the lab repo root unless stated.

## Preconditions (before any mining)

1. Confirm `src/mine.js`, the `"mine"` npm script in `package.json`, and `docs/miner.md` exist at the tip. Read `docs/miner.md` and `src/mine.js` first — the run follows the merged implementation, not this brief's paraphrase of it. If the CLI's interface differs from this brief (flags, `--out` default, intake path), follow the code and record what differed.
2. Run `npm test` from the lab checkout and report the result.

## Source selection (3–5 sources)

- They must be **free-path** sources (active, not `undetectable` in the catalog — check `sites.json` via `--probe-repo`; do not pick a manual-only source).
- They must have **no fresh reviewed positive** (no reviewed positive ≤30 days old in the registry).
- At least **one** must be from the miner's 14 feed-covered sites (Hacker News, npm, PyPI, GitLab, Lobste.rs, Codeforces, OpenStreetMap, Codeberg, Dev.to, HuggingFace, Chess.com, Scratch, Lichess, Medium), and at least **one** must be a sitemap/CDX-only source (not feed-covered), so both mining paths are exercised. Name which is which in the report.

## The run

For each source:

1. Record the intake file count before (`cases/holdout-ground-truth.json` case count).
2. Run the miner with `--admit`: `npm run mine -- <source> --probe-repo ../random-new --admit`
   - The CLI prints **counts only** — never the usernames. Mined usernames go to local files only. Terminal output lands in the session transcript.
   - The miner tries feeds first, then sitemap if <2, then CDX if <2. Record how many usernames it returned and by which path.
3. The `--admit` step live-probes each mined username by calling `adjudicateCandidate` (paired synthetic control, `decidePair` logic). Admit iff `adjudication.label === 'found'`. **Do not change `decidePair` or `adjudicateCandidate`.**
4. **Rejected usernames are not discarded.** A feed-mined username exists by construction — if PROBE says not-found on it, that is a recall miss, and the positives exist to expose exactly that. Every mined username, admitted or rejected, goes into a **local run log** (a file in the session workspace, never the repo, never the report) with its `adjudication.label` and `adjudication.reason`. The report separates **"feed-mined but rejected"** from **"sitemap/CDX rejected"**, because CDX names may simply be deleted accounts while feed-mined names are live by construction.
5. Admitted usernames go into **`cases/holdout-ground-truth.json`**. That file is the **intake file** — its name is historical; its contents are unreviewed candidates, not ground truth. Read the existing file first if present, append, dedup by site + lowercased username, and write back — never overwrite existing cases. Then run `npm run collect-candidates` so they enter `cases/candidates.json` with `origin: 'holdout-miner'`. Do not write to `cases/candidates.json` directly.
6. Record the intake count after and the `collect-candidates` `added` count.

## Caps and costs

- **Zyte cap: 40 attempts. Expected spend: 0.** Verification uses the free path only (`adjudicateCandidate` fetches directly). Direct fetches are bounded by the design (at most 5 mined usernames × 2 requests each × 5 sources = 50 requests) and are not Zyte. If a chosen source turns out to need the paid path to decide, do NOT improvise a paid integration — record it as needing-paid, drop it from the verification set, and pick a different free-path source. Reconcile any Zyte attempt with Stats by unique tag and report the total cost; stop and report if the cap is reached.

## Timing

- **Run after today's falsification wave 2 finishes** — the laptop is running the wave today; do not contend with it.
- **Outside 19:00–21:00 AEST, and not near 20:04.** Both this run and the nightly mutate `cases/candidates.json`.

## Constraints

- **No real handles in the public probe repo.** Mined usernames are real accounts. They stay in the lab (which is private) — in the intake file, `cases/candidates.json`, and the local run log. They must never be committed to the public probe repo, and they must not appear in the report or in any file that leaves the lab.
- **The CLI prints counts only, never handles.**
- **Candidates reach staging by design:** the next review-sync pushes admitted candidates to staging as unreviewed controls for the review page. That is intended, not a leak — say so in the report.
- **Do not write directly to ground truth.** Candidates go through human review first.
- **Do not write to the control registry** (`private-controls/registry.json`) — that is a separate, unmerged workflow. Miner candidates go through the intake file → `cases/candidates.json` only.
- **Do not touch the probe repo.** This brief is lab-only. Do not change `sites.json`, the classifier, or the paid path.

## Deliverable

A verification report in the session workspace: the yield per source (mined by path, adjudicated `found`, admitted, rejected split feed-mined vs sitemap/CDX with reasons in the local log), the Zyte attempt count and Stats reconciliation (expected 0) and the total cost, the intake file count before and after, and the `collect-candidates` `added` count. Admitted candidates in `cases/candidates.json` via the existing ingest (origin `holdout-miner`), unreviewed, awaiting human review.

## Report back

In your session report, state:

- The lab tip confirmed, and the `npm test` result.
- The yield per source: mined (by path), adjudicated `found`, admitted as candidates, rejected split feed-mined vs sitemap/CDX (with reasons in the local log).
- The Zyte attempt count, the Stats reconciliation, and the total cost.
- The intake file count before and after, and the `collect-candidates` `added` count.
