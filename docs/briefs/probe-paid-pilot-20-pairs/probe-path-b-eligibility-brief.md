# Brief: Path B eligibility review — paid coverage for the 77 hard sources

**Date:** 2 Dec 2026
**For:** Copilot (implementation / review). Written by Muse, for No's approval before Copilot starts.
**Staging pinned at:** `d8726a1` (probe `staging`). Verify with `git ls-remote` before starting; stop if staging has moved.
**Status:** Draft — do not start until No approves.

## Background

PROBE's paid product is "resolve unknowns": free search says "unknown" for a (handle, source) pair, and a customer pays to find out whether the account actually exists.

The eligibility finding (2 Dec 2026, verified by Muse against staging `d8726a1`): the paid path **rejects `undetectable` sources at three independent layers** — `lib/billing/config.js:57` (rate card), `lib/source-benchmark.js:42` (Package F benchmark manifest validation), `lib/routes/billing.js:197` (paid jobs API). It also rejects custom adapters (rate card) and browser mode (rate card is HTTP-only).

No's scope decision (2 Dec 2026): **paid is for the 77 hard sources in `probe-paid-77-sources.csv` and nothing else.** Not the whole catalogue, not the easy sources free already decides. Paid covers the hard ones.

The researched test cases already exist: two research rounds produced **311 handles / 358 verified unknown-known pairs, all on the 77 sources**. Of those, **349 are on feasible sources** (9 are on hopeless sources — see exclusions). That is more than the ~240 pairs the benchmark needs. Getting the pairs was never the blocker; the blocker is that the paid code will not attempt those sources.

Current eligibility of the 77 (verified by Muse, `d8726a1`):
- **18** would pass the rate-card rules as they stand (automatic, not undetectable, no custom adapter, `{}` https profile template).
- **31** would pass the benchmark-manifest rules (not defunct, not undetectable, not manual).
- **46** are blocked by the `undetectable` filter.
- **13** are blocked by the custom-adapter rule (rate card only; the benchmark manifest does not check adapters).

## Goal

1. Confirm the test cases: run free over the researched handles and record which of the 349 pairs free actually says "unknown" for.
2. Review the paid path and produce a per-source plan for covering the 77, stating what must change at each code layer and which fetch method each source needs.
3. Propose the changes (code + rate card + benchmark manifest) as a **proposal only — do not apply them**.

## Inputs

- `probe-paid-77-sources.csv` — the 77 sources with per-source disposition (`disposition`, `tier`, `scope`, `reason`, `local_honest`, `browser_sept`). Disposition counts: needs_unblocker 44, convert_free 6, needs_api_key 7, needs_headless_browser 7, needs_residential_proxy 2, no_public_signal 2, structural 2, login_wall 3, credential_pending 1, needs_headless_browser_unverified 1, needs_proxy_rotation 1, intermittent 1.
- `probe-benchmark-hard-positives.csv` — round 1: 206 handles / 240 pairs.
- `probe-benchmark-marker-positives-2.csv` — round 2: 105 handles / 118 pairs.
- Staging checkout at `d8726a1` (`C:\dev\probe\random-new`).

## Work

### Step 1 — Confirm the test cases (free sweep, laptop)

**Scope decision (No, 3 Dec 2026): check ONLY the listed pairs — do NOT sweep all 311 handles across all 77 sources.** Check the 349 feasible pairs (the 358 listed pairs minus the 9 hopeless). Do not run the broad 311 × 77 = 23,947-combination sweep: free skips the 46 manual sources anyway, and the extra unknowns it would find are not verified test cases (existence unproven), so they cannot be used for the paid gate without another research round.

For each of the 349 pairs, record free's verdict.

Output a confirmed pair list (CSV) with, per pair: handle, source, free verdict, and whether it is a valid test case (free said `unknown`). Expected outcome: most of the 349 feasible pairs confirm as `unknown` (these sources leave free unknown for nearly every handle). Report:
- How many of the 349 confirmed as `unknown`.
- Which pairs free already decided (`found` / `not_found`) — those drop out as test cases.
- Which pairs free returned `blocked` for — note them separately (a blocked verdict is not an unknown; paid's ability to resolve a blocked pair is a different question).

Do not start a new full-catalogue sweep. Do not run anything that overlaps the 20:04 nightly.

### Step 2 — Path B eligibility review (code + config)

For each of the 77 sources, using the disposition table and the staging code at `d8726a1`, determine what must change for paid to attempt it. Cover each of these gates explicitly:

1. **Rate card** (`lib/billing/config.js:57` and the custom-adapter check): the `undetectable` filter, the `mode !== 'http'` (HTTP-only) rule, and the custom-adapter rejection (`requestAdapter` / `request` / `credential` / `apiUrl` / `checkUrl`). For each source, state which of these blocks it and what change would admit it.
2. **Benchmark manifest** (`lib/source-benchmark.js:42`): the `!defunct && !undetectable && !manual` filter. Note that the manifest does not check custom adapters, so the 13 custom-adapter sources can be measured but not sold until the rate card admits them.
3. **Paid jobs API** (`lib/routes/billing.js:197`): the `!defunct && !undetectable` filter.
4. **The manual-source question (46 of the 77 are manual).** Free skips manual sources, so free never says "unknown" for them and the paid design (which takes free's unknown list as input) never attempts them. Address this directly: either convert a manual source to automatic where its disposition allows it (see convert_free below), or propose a way for paid to be invoked directly on a (handle, source) pair without free having said "unknown" first. Do not assume one or the other — state the options and recommend one.
5. **The browser lane.** 11 of the 77 have a decisive browser result (`browser_sept` starting `found:` or `not_found:` — eBay, Buy Me a Coffee, ACF, Etoro, Pr0gramm, Prose, Pinterest, Spotify, Poshmark, Wellfound, Scribd). The rate card is HTTP-only, so browser-mode sources cannot be sold as coded. State what would need to change to admit browser-mode rates, and note the cost difference: Zyte browser tier is $1.01–$16.08 per 1k requests vs HTTP $0.13–$1.27 per 1k (Zyte published PAYG rates, verified 2 Dec 2026). The $0.02/resolved-source price floor and $0.006 cost cap still apply.
6. **The API-key sources (7).** Reddit, ProductHunt, FACEIT, Fortnite Tracker, Apex Legends, Cults3D, VirusTotal need API keys, not Zyte. State whether each can be a paid source at all (the rate card rejects custom adapters / credentials), what key is needed, and whether the key's terms allow commercial use (Reddit commercial use needs a data agreement; VirusTotal free key forbids commercial use). These are a separate track from Zyte — do not fold them into the Zyte rate card without saying so.

### Step 3 — Per-source paid plan

Produce a per-source plan (CSV) for all 77, with one row per source and these columns: site, disposition (from the input table), fetch method proposed (zyte-http / zyte-browser / residential-proxy / unblocker / api-key / convert-to-free / none), paid-admissible after the proposed changes (yes / no), and the blocking reason if no.

Rules for the plan:
- **Convert to free first (6):** Threads, Spotify, Wellfound, Poshmark, Scribd, Pinterest. The table says these have a decidable signal (`catalog=contrast`) but are flagged `undetectable` in the catalog. Propose converting them to free/automatic (a catalog + classifier change, not a paid change). Do not apply it here — propose it.
- **Hopeless (7) — exclude from paid:** Hubski, Polarsteps (no public signal), OPGG, StackOverflow (structural), Magix, Tagged, vapenews (login wall). These can never be resolved by any fetch method. State this explicitly; do not propose work for them.
- **Terms-blocked — exclude from paid:** eToro, Figma, Pr0gramm. Technically decidable via a browser, but terms-blocked. Exclude regardless of technical feasibility.
- **The 44 needs_unblocker sources:** state, per source, whether the evidence supports a residential/unblocker fetch (note that the browser was also blocked for most of them — `browser_sept` is `inconclusive:browser_blocked_or_challenged` — so unblocker success is unproven). Do not claim an unblocker will work where the evidence is inconclusive; mark those as "unproven — needs a small probe".
- **The 2 needs_residential_proxy sources (Facebook, Unsplash):** state the residential-proxy requirement and that login-walled sources (Facebook) need separate handling.
- **Society6 (needs_headless_browser_unverified) and skeb (needs_proxy_rotation) and TF2 Backpack Examiner (intermittent):** mark as unproven; propose the smallest probe that would settle each one.

### Step 4 — Proposed changes (proposal only)

List the concrete changes that would admit the feasible subset of the 77 into paid, grouped by layer (rate card, benchmark manifest, jobs API, catalog flags, fetch methods). For each change, state the file and the rule to change, and which sources it unblocks. **Do not apply any change.** Do not open a PR. Do not merge anything.

Also flag (do not decide) the gate-definition consequence: the 25% aggregate resolve-rate gate currently counts every free unknown in the sample, but paid is now scoped to the 77. If the gate keeps that denominator, it counts unknowns paid was never meant to cover. That is No's decision, not Copilot's — flag it in the report.

## Constraints

- Staging branch `d8726a1` only. Verify with `git ls-remote` before starting; stop if staging has moved.
- No merges, no PRs, no changes to `main`. No changes to free-search behaviour in this brief.
- **No Zyte spend.** Do not run any paid attempt (no Zyte requests) without No's explicit approval. The Step 1 sweep is free search only.
- Do not touch the lab's ground-truth data. Do not copy usernames out of the lab.
- The 9 hopeless pairs (on Hubski, Polarsteps, OPGG, StackOverflow, Magix, Tagged, vapenews) are out of scope for paid; keep them listed as excluded, do not try to resolve them.
- Run git commands inside the relevant subfolder under `C:\dev\probe`, not at the root (`C:\dev\probe` is not itself a repo). The probe checkout is `C:\dev\probe\random-new`.

## Deliverables

1. **Confirmed pair list** (CSV): the 349 feasible pairs (358 listed minus the 9 hopeless) with free's verdict and a valid-test-case flag.
2. **Per-source paid plan** (CSV): one row per source per Step 3.
3. **Eligibility review report** (short markdown): what must change at each code layer, the manual-source options with a recommendation, the browser-lane and API-key findings, the proposed change list, and the flagged gate-definition consequence.

## Verification (before handing back)

- Re-run the eligibility count over the 77 (rate-card eligible / benchmark eligible / undetectable-blocked / custom-adapter-blocked) and show the before/after against the numbers in this brief (18 / 31 / 46 / 13).
- Confirm the Step 1 sweep results against the two pair files (row counts, no duplicates, no pairs lost).
- Quote the exact code lines (file + line number) for every rule you say blocks a source.
