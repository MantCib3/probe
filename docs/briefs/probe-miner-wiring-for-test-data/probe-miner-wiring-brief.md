# PROBE miner wiring brief

**For Copilot. Wire up `src/holdout-miner.js` in the lab so it can actually run, and connect it to the testing pipeline so sources with no fresh reviewed positive get real positives to test against. This is the data-side standardisation: the standard battery needs positives, and the miner is how you get them. The operator gave the go-ahead for this on 30 Nov 2026; it never got done.**

## Background

PROBE keeps running into a lack of data. Known positives today come from a single frozen laptop-local snapshot of WhatsMyName known accounts — one username per source per campaign, with PROBE's own verdict as the only live check (circular). The holdout's 150 hardcoded positives are famous accounts (e.g. spez, pokimane, matz) recorded as found even when they 404, and conversion lists include guesses such as Tellonym ['jane', 'jimmy', 'anna'] and Figma ['bob', 'mike', 'figma']. The consequence is concrete: the paid expansion verification had 24 of 32 sources untestable because no verified pair existed in `confirmed-pairs.csv`, and the control preflight (5 Dec) shows 0 sources meeting the fresh-control bar (≥2 fresh reviewed positives + ≥2 fresh reviewed negatives).

The miner exists to fix this. `src/holdout-miner.js` (317 lines) mines real usernames for a source from public feeds, then sitemaps, then Wayback CDX, five usernames per site, with shape filtering and dedup — but it has **never run**: no CLI entry and no npm script. It is unwired, the same as the autonomous rule loop was.

The operator's go-ahead (30 Nov 2026): call the miner for any source with no fresh reviewed positive, live-probe each mined username through the real probe plus a paired synthetic control using the adjudicator's `decidePair` logic, and admit only ones that pass as registry candidates, with human review still gating calibration. That is the design. This brief wires it up.

## Base pin

- Work on a new branch off **probe-lab `main` at `80ad909`** (verified 6 Dec 2026 — merge of PR #9, "review-sync: retry transient 502 responses"). Confirm the current tip with `git ls-remote` / `git log -1` before starting. PR #9 touches only `src/review-sync.js` and does not affect the miner — no other change to this brief follows from it.
- **Mismatch rule — fix it, don't stop.** The brief's pin, line numbers, file paths and stated facts were verified on the day it was written; the code may have moved since. If something in this brief doesn't match what you find, fix the mismatch in your work and continue: re-pin to the current tip (re-read the mechanism files at the new tip, confirm the mechanism is unchanged, record the new pin in your report), correct the line number or path, adapt to the change. Use the current code as the source of truth, and record exactly what differed and what you changed. A moved pin, a shifted line number, or a renamed file is never a reason to stop. Stop only if: (a) the code this brief depends on does not exist at all; (b) a security control the brief relies on is gone or weakened; (c) the change alters what passes or fails (the bar itself); or (d) you lack the access to proceed (logs, secrets).
- PR against **probe-lab `main`**. Copilot must not merge. The operator merges the PR.

## Working directory

Work in the lab checkout on the laptop (`C:\dev\probe\source-accuracy-lab`; the probe checkout is `C:\dev\probe\random-new`). All paths below are relative to the lab repo root unless stated.

## Scope

### 1. Wire the miner so it runs

- Add a CLI entry as a new file **`src/mine.js`** (thin wrapper, following the direct-script convention of `src/collect-candidates.js` and `src/review-sync.js`), plus the npm script **`"mine": "node src/mine.js"`** in `package.json`. Usage: `npm run mine -- <source> [--probe-repo ../random-new] [--out cases/holdout-ground-truth.json] [--admit]`.
- The CLI resolves the source name to its catalog entry by reading `sites.json` from the probe repo given by `--probe-repo` (default `../probe-staging`, matching `src/collect-candidates.js`). **On the laptop pass `--probe-repo ../random-new`** (the probe checkout the lab uses interactively). If `sites.json` cannot be found at the resolved path, fail loudly with the path in the error — do not fall back silently, and do not hardcode a sibling path.
- **Log the catalog checkout in the run log:** the CLI records the probe checkout's commit SHA and branch (via `git rev-parse`) in the run log, so a stale developer checkout is visible. `random-new` is a developer checkout, not a pinned branch — the log entry is what makes that auditable.
- The CLI takes the catalog entry's `name` and `url` (the profile URL pattern with `{}`), calls `mineSiteCandidates(site, blacklist)` from `src/holdout-miner.js`, and **prints counts only** (how many mined, by which path) — never the usernames. Mined usernames go to a local file only (see §2). Terminal output lands in the session transcript, so handles must not be printed.
- **Fix the paths in `src/holdout-miner.js`:** `WMN_PATH` is currently `../random-new/wmn-data.json`, but the WMN snapshot lives at **`cases/wmn-data.json`** inside the lab — fix it to that path. `SITES_PATH` (`../random-new/sites.json`) and `SHERLOCK_PATH` (`data/sherlock-data.json`) are declared but never used — delete both declarations. `TRUTH_PATH` (`cases/ground-truth.json`) is correct as-is. State in your report what each path was and what you changed it to.
- **Make `loadBlacklist` warn, not stay silent:** it currently swallows a missing file (`catch (_) {}`) — that silence is how the WMN path bug went unnoticed. Change it to warn on stderr, naming the path, when `WMN_PATH` or `TRUTH_PATH` cannot be read. Do not throw (a missing blacklist file must not crash mining); do not stay silent.
- **Do not change the mining sources** (public feeds, then sitemaps, then Wayback CDX) **or the five-per-site cap.** The cap is enforced inside each miner (`results.size >= 5`); the feed list covers 14 named sites (Hacker News, npm, PyPI, GitLab, Lobste.rs, Codeforces, OpenStreetMap, Codeberg, Dev.to, HuggingFace, Chess.com, Scratch, Lichess, Medium) and every other source falls through to sitemap then CDX. Do not add or remove a feed.

### 2. The mining flow (the standard step) — owned by `--admit`

For a source with **no fresh reviewed positive** (no reviewed positive ≤30 days old in the registry), the flow is:

1. Call the miner for that source: `npm run mine -- <source> --probe-repo ../random-new`. It returns up to 5 usernames, shape-filtered and deduped. The CLI prints counts only; the usernames are written to a local file (see step 4).
2. **Admit step (`--admit`):** with `--admit`, the CLI live-probes each mined username by calling `adjudicateCandidate(candidate, requestConfig)` from `src/adjudicate.js` (candidate needs `username`, `site`, and `profileUrl` — build `profileUrl` from the catalog entry's `url` pattern exactly as `src/collect-candidates.js` does: `site.url.replace(/\{\}/g, encodeURIComponent(username))`). `adjudicateCandidate` (line 103) probes the target and its paired synthetic control and applies `decidePair` (line 72). Do not change `decidePair` or `adjudicateCandidate`, and do not reimplement the probe + control pairing. Without `--admit`, the CLI mines only and does not probe.
3. **Admission rule:** admit a mined username iff `adjudication.label === 'found'`. (`decidePair` returns `found` only on a target/control contrast, so a `found` label already implies the paired control did not resolve found.) Anything else is rejected.
4. **Rejected usernames are not discarded.** A feed-mined username exists by construction — if PROBE says not-found on it, that is a recall miss, and the positives exist to expose exactly that. Every mined username, admitted or rejected, goes into a **local run log** (a file in the session workspace, never the repo, never the report) with its `adjudication.label` and `adjudication.reason`. The report separates **"feed-mined but rejected"** from **"sitemap/CDX rejected"**, because CDX names may simply be deleted accounts while feed-mined names are live by construction. Admitted usernames go into the intake file (step 5); rejected ones stay in the local log only.
5. Admitted usernames go into **`cases/holdout-ground-truth.json`** as `{ cases: [{ site, username, expected: 'found' }] }`. That file is the **intake file** — its name is historical; its contents are unreviewed candidates, not ground truth. Read the existing file first if present, append, dedup by site + lowercased username, and write back — never overwrite existing cases. Then run `npm run collect-candidates` so they enter `cases/candidates.json` with `origin: 'holdout-miner'`. Do not write to `cases/candidates.json` directly.
6. **Human review gates calibration.** Candidates go to the review queue as unreviewed controls (`src/candidates.js`: "a human decision in the review page turns them into reviewed ground truth (or removes them)"). No candidate becomes ground truth or calibration data until a human has reviewed it. The miner never writes directly to ground truth.
7. **Candidates reach staging by design.** Once `npm run collect-candidates` has run, the next review-sync will push these candidates to staging as unreviewed controls — that is intended, because the review page is hosted on staging. State this in the report so it is not mistaken for a leak.
8. Document the flow in a new **`docs/miner.md`** in the lab repo and link it from `README.md`. State where you put it in the report.

This flow is the data-side standard: a source cannot reach the standard battery without positives, and the miner is the step that produces them.

### 3. Verification

Prove the miner works by running it on **3–5 sources that currently have no fresh reviewed positive**. **Source selection is manual:** pick them from the registry / review queue by the rules below, and name the chosen sources in the report (the operator can substitute others).

Pick them with these rules (in order):

- They must be **free-path** sources (active, not `undetectable` in the catalog — check `sites.json` via `--probe-repo`; do not pick a manual-only source).
- They must have **no fresh reviewed positive** (no reviewed positive ≤30 days old).
- At least **one** must be from the miner's 14 feed-covered sites, and at least **one** must be a sitemap/CDX-only source (not feed-covered), so both mining paths are exercised. Name which is which in the report.

For each source:
- Run the miner with `--admit`, record how many usernames it returned and by which path (feed / sitemap / CDX — the miner tries feeds first, then sitemap if <2, then CDX if <2).
- Report the yield: how many mined, how many adjudicated `found`, how many admitted as registry candidates, and how many rejected — **split into "feed-mined but rejected" and "sitemap/CDX rejected"**, with `adjudication.reason` for each rejection in the local log (reasons stay out of the report).
- **Zyte cap: 40 Zyte attempts. Expected spend: 0.** Verification uses the free path only (`adjudicateCandidate` fetches directly). Direct fetches are bounded by the design (at most 5 mined usernames × 2 requests each × 5 sources = 50 requests) and are not Zyte. If a chosen source turns out to need the paid path to decide, do NOT improvise a paid integration — record it as needing-paid, drop it from the verification set, and pick a different free-path source. Reconcile any Zyte attempt with Stats by unique tag and report the total cost; stop and report if the cap is reached.

**Timing: do not run the §3 verification near 20:04 or alongside the nightly work.** Both the verification and the nightly mutate `cases/candidates.json`. Run verification outside 19:00–21:00 AEST, and **not on the night of 6 Dec** — tonight's run is the laptop nightly's clean test for the Part B follow-up brief.

## Tests

- Add tests in the lab test suite (`test/`):
  - `isValidCandidate`: accepts a normal handle; rejects a handle under 3 or over 35 chars, one with illegal characters, one ending in a file extension (`.xml`, `.json`), one containing `sitemap`/`robots`, and a reserved word (e.g. `admin`).
  - `extractUsername`: extracts the username from a profile URL matching the pattern; returns null for a non-matching URL.
  - Dedup + five-per-site cap: test `mineSiteCandidates` against a **stubbed fetch** — refactor the miners (`minePublicFeed`, `mineSitemap`, `mineCdx`) to accept an optional fetch function defaulting to `fetchText`, and pass a stub in the test that returns overlapping usernames from two paths. The test asserts at most 5 usernames and no duplicates. **No live network in tests.**
  - `WMN_PATH` fix: a test that `loadBlacklist` loads the WMN known usernames from `cases/wmn-data.json`. `cases/wmn-data.json` is tracked in the lab repo (verified — read from main); confirm with `git ls-files cases/wmn-data.json`. **Read the test handle from the file itself** (e.g. the first `known` entry) instead of hardcoding one, so the test does not go stale if the snapshot changes.
  - `--admit` with a stubbed `adjudicateCandidate`: admits only `found`, dedups, and never overwrites the existing intake file (assert the previous cases are still present plus the new admitted ones).
  - `mine.js` fails loudly when `sites.json` is missing at the resolved `--probe-repo` path (assert the error names the path).
  - `loadBlacklist` warns on stderr (and does not throw) when a blacklist file is missing.
- `npm test` must pass with the new tests. The lab test command is `npm test` (`node --test --test-concurrency=1 "test/**/*.test.js"`).

## Verification (before reporting done)

- Run `npm test` from the lab checkout and report the result (all pass, or the failures with their cause).
- Run the §3 verification on the 3–5 sources and report the yield per source (mined, by path, adjudicated `found`, admitted, rejected split feed-mined vs sitemap/CDX with reasons in the local log), the Zyte attempt count and Stats reconciliation (expected 0), and the total cost.
- Confirm the intake file (`cases/holdout-ground-truth.json`) contains **the previous cases plus the new admitted ones** (count before + count after), and that `npm run collect-candidates` ingested them (report the `added` count from its output).

## Done-bar

- The miner runs from the CLI (`npm run mine -- <source>`), the `--admit` step is implemented and tested, the paths are fixed, and the mining flow is documented.
- The verification yield is reported for 3–5 free-path sources with no fresh reviewed positive, with at least one feed-covered and one sitemap/CDX-only source.
- `npm test` passes with the new tests.
- Admitted usernames are in `cases/candidates.json` via the existing ingest (origin `holdout-miner`), unreviewed, awaiting human review.

## Constraints

- **No real handles in the public probe repo.** Mined usernames are real accounts. They stay in the lab (which is private) — in the intake file, `cases/candidates.json`, and the local run log. They must never be committed to the public probe repo, and they must not appear in the report or in any file that leaves the lab.
- **The CLI prints counts only, never handles.** Mined usernames go to local files only. Terminal output lands in the session transcript.
- **Candidates reach staging by design** (see §2 step 7): the next review-sync pushes admitted candidates to staging as unreviewed controls for the review page. That is intended, not a leak — say so in the report.
- **Copilot must not merge.** The operator merges the PR.
- **Do not change `decidePair` or `adjudicateCandidate`.** Use them as-is.
- **Do not change the mining sources or the five-per-site cap.** Public feeds, then sitemaps, then Wayback CDX; five usernames per site.
- **Do not write directly to ground truth.** Candidates go through human review first.
- **Do not write to the control registry** (`private-controls/registry.json`) — that is a separate, unmerged workflow. Miner candidates go through the intake file → `cases/candidates.json` only.
- **Do not touch the probe repo.** This brief is lab-only. Do not change `sites.json`, the classifier, or the paid path.
- **Do not run the §3 verification near 20:04 or on 6 Dec** (see §3 timing).
- **If probe-lab `main` has moved from `177981f`, re-pin per the mismatch rule above** (re-read the mechanism, confirm it is unchanged, record the new pin) — do not stop for a moved pin.
- **Control retention:** control handles, tags and verdicts go in the local run log only, per the admit-8 control-retention fix. Handles stay out of the report and the repo.

## Deliverable

A PR against probe-lab `main` containing: `src/mine.js` (with `--admit`) + the `"mine"` npm script, the fixed paths and the stderr warning in `src/holdout-miner.js`, the injectable-fetch refactor (only as needed for the tests), the miner tests (passing), and `docs/miner.md` (+ README link). Plus a verification report in the session workspace (the yield for the 3–5 sources, the Zyte attempt count and Stats reconciliation, and the total cost).

## Report back

In your session report, state:
- The CLI command and npm script you added (including `--admit`), and the paths you fixed (old → new), including the removal of the dead `SITES_PATH` / `SHERLOCK_PATH` declarations.
- The test results (which miner tests were added, and that the lab suite passes).
- The verification yield per source: mined (by path), adjudicated `found`, admitted as candidates, rejected split feed-mined vs sitemap/CDX (with reasons in the local log).
- The Zyte attempt count, the Stats reconciliation, and the total cost.
- The intake file count before and after, and the `collect-candidates` `added` count.
- Where you documented the mining flow.
- Confirmation that no mined handle appears in the report or in any file outside the lab, that the CLI prints counts only, and that no ground-truth file was written directly.
