# Brief: apply the Sherlock / Maigret / WMN source lists to PROBE

**For Copilot. Written 4 Dec 2026, revised after review. Awaiting No's go-ahead to hand over — it starts from the deduped candidate list No is producing locally on his laptop.**

## Background

PROBE has 318 active sources (274 automatic, 44 manual-only, after PR #13 merged 4 Dec) and a paid-launch bar of **500 automated free-path sources**. Three open datasets list far more sites than PROBE covers:

- **Sherlock** — 481 sites (`~/workspace/your_files/probe-source-lists/sherlock-data.json`). Each entry carries a profile URL pattern and a detection rule (status code, error message, or redirect) plus a known-claimed username. Licence: **MIT** (verified 4 Dec 2026, Copyright 2019 Sherlock Project).
- **Maigret** — 16,668 sites (`~/workspace/your_files/probe-source-lists/maigret-data.json`). A Sherlock fork. Entries use named engines (Discourse, XenForo, phpBB, Mastodon, WordPress/Author, and more), which is how it covers so many forums and smaller sites. Top 500 checked by default; the file holds far more. Licence: **MIT** (verified 4 Dec 2026, Copyright 2020–2026 Soxoj).
- **WMN (WhatsMyName)** — 691 sites in the final dataset (last updated 9 Nov 2026). The lab already holds a WMN snapshot. WMN closed on 9 Nov 2026, but its data file remains the reference for predictable profile URLs. Licence: **CC BY-SA 4.0** (verified 4 Dec 2026 from the repo README badge). That brings attribution and share-alike obligations — see §3.

No is deduplicating the three lists against PROBE's catalog locally (active + inactive entries) and will supply the deduped candidate list. This brief covers what happens next: filtering the candidates down to a testable shortlist, comparing detection rules for sites PROBE already has, and feeding the shortlist through the intake.

**No Zyte and no paid spend in this brief.** All testing here is free-path / local-egress only. Nothing in this brief admits a source to the paid allowlist.

## What "improve PROBE" means here

Two things, in order:

1. **New sources that are actually hittable.** A candidate only counts if it can be detected reliably — a clean profile URL pattern and a real detection rule — and is in scope. The goal is to close the gap to 500 automated sources with sources that work, not to inflate the count with tiny forums that cannot be detected.
2. **Better rules for sources PROBE already has.** Where the same site appears in PROBE and in one or more of the three datasets with a *different* detection rule, that difference may reveal a more reliable method. Test it; if it is more reliable, it is a rule improvement, not a new source, but it lifts accuracy on a source PROBE already counts.

The 500 is a count of **automated free-path sources**, not the paid allowlist. New sources added via this brief are free-path sources; they do **not** enter the paid allowlist (which is 15 now, up to 32 after the paid admit-8 brief). Paid eligibility is a separate decision and requires the paid-path checks.

## Handoff: where No's list lands

No's deduped candidate list lands as a file handed to Copilot (a CSV or JSON in the workspace). For each candidate it must give: the dataset(s) it appears in (Sherlock / Maigret / WMN), the site name, the profile URL pattern, and the detection rule (as recorded in the source dataset). If the list has not been supplied, stop and say so — do not invent candidates.

## Work

### 1. Take the deduped candidate list

Use the candidate list No supplies from his local dedup (sites in Sherlock, Maigret and/or WMN that are not in PROBE's catalog, active or inactive). Do not redo the dedup; if a candidate turns out to already be in the catalog, note it and move on. If No has not yet supplied the list, stop and say so — do not invent candidates.

### 2. Filter for hittable and in-scope

For each candidate, check:
- **Hittable:** it has a clean profile URL pattern (a username can be substituted into a predictable URL) and a real detection rule — status code, error message, redirect, or a named engine with a defined check. A site with no usable rule is not a candidate, however well-known it is.
- **Alive vs blocked:** a site that does not load at all (DNS fails, connection refused, domain gone) is **dead**. A site that loads but returns a challenge, CAPTCHA, 403, or otherwise refuses the request from local egress is **blocked** — blocked is not dead, and blocked is never not_found. Record them as separate outcomes.
- **Engine support:** a candidate whose detection depends on a named engine (Discourse, XenForo, phpBB, and similar) that PROBE does not currently support is recorded as **needs_engine_support**. Do not build engine support in this brief.
- **In scope:** not adult, not fringe political, not a niche instance of a type already pruned (e.g. Mastodon instances were pruned in bulk on 2 Aug 2026). The policy line is the 2 Aug 2026 prune — commit `e4f9671b` ("prune to 377 sites") — refer to it so the line is checkable. If a candidate is out of scope, record the reason and move on.
- **Terms check:** for each shortlisted candidate, check whether the platform's terms restrict automated lookup (the Scribd precedent — a technical pass does not establish permission). Record any terms restriction alongside the candidate; do not present a technical pass as cleared on terms grounds.
- **Prioritise by traffic:** use the file order as a proxy (Sherlock orders by traffic; Maigret ranks its sites). State that this is a proxy — the ranks inside these files may be stale (Alexa, the source of many such ranks, was retired in 2022), so do not treat the order as a current traffic ranking. Work the higher-ranked candidates first — a well-known site is worth more than ten tiny forums. Do not spend the pass on the long tail of small forums unless the higher-ranked candidates are exhausted.

Record the filter outcome for every candidate: shortlisted, dead, blocked, needs_engine_support, no usable rule, or out of scope (with the reason).

**Caps for this step:** politeness — at least 1 second between requests to the same host, and no more than 10 requests per site in this brief unless the intake gates require more (the intake's 3 runs are the exception and are spread at least 1 hour apart). **First batch: at most 20 shortlisted candidates** through the intake; report after the first batch and say what remains, rather than silently stopping.

### 3. Compare detection rules for duplicates — and retain all of them

For every site that is already in PROBE's catalog (active or inactive) and also appears in Sherlock, Maigret and/or WMN, compare the detection rules:
- What rule does PROBE use, and what rule does each dataset use for the same site?
- Where they differ, note the difference (e.g. Sherlock uses status code, Maigret uses an engine, WMN uses an error code).
- **Retain all of the detection logic for each source.** Store the rule from every dataset alongside PROBE's own rule, so the full set is kept per source. That is the point: keeping all of them is hugely useful, because the best rule can be chosen from the set, and the others remain as fallbacks if the chosen one degrades. Do not discard a dataset's rule once PROBE's is picked — keep the whole set.
- **Where the retained rules live:** in a new file **`source-rules.json` at the repository root** (alongside `sites.json`), keyed by the catalog's stable source ID, with one entry per dataset rule (dataset name, rule type, rule value, and the source URL pattern it applies to). This is outside `sites.json` — the catalog itself is not changed by this brief. If the repo layout prefers a `data/` directory, use that instead and record the choice in the PR.
- **Licences — verify before copying anything into the repo.** Sherlock and Maigret are MIT (verified 4 Dec 2026) — copying their rules into the repo is fine with the licence notice retained. WMN's data is **CC BY-SA 4.0** (verified 4 Dec 2026) — that requires attribution and share-alike. Do **not** copy a WMN rule into the repo until the licence is verified and the obligations are met: include attribution to WhatsMyName / WebBreacher in the file, and note the share-alike obligation. If the obligations cannot be met, keep the WMN rule out of the repo and record it only as a comparison finding in the report, not as a stored rule.
- For the most promising differences (where another dataset's rule looks more reliable than PROBE's — e.g. PROBE's marker is fragile or past the 32 KB read cap, while another dataset uses a status code or a cleaner signal), test the alternative rule with positive and negative controls on the free path. If it is more reliable, report it as a rule improvement with the evidence. Do not change any catalog rule in this brief — report the finding; the change is a separate step.
- **Mine WMN and Maigret for positive evidence (the biggest immediate win).** PROBE leans too hard on negative signals: `positiveMsg` appears on only 82 of 663 catalog entries, and most sources rely on `errorMsg` alone. WMN's `e_string` and Maigret's `presenseStrs` are ready-made positive markers. For any site where they have a strong presence string and PROBE only has an `errorMsg`, promote it to a dual-rule candidate (errorMsg + positiveMsg, or a JSON predicate). Prefer WMN's pairs when they exist — they were written with dual evidence as a first-class requirement. Dual evidence (both a positive and a negative marker) is strictly stronger than a negative-only rule and is the preferred rule shape going forward; keep single-sided rules only when the signal is extremely strong and has passed verification.
- **Use WMN as a cross-check.** Every WMN entry declares both existence (`e_code` + `e_string`) and non-existence (`m_code` + `m_string`) conditions. Where PROBE's `expectedStatus` disagrees with WMN's `e_code`/`m_code` for the same site, flag it and test it first — that disagreement is a strong signal that one of the two rules has drifted.
- **Do not import Sherlock's rule shape.** Take its URL patterns and `regexCheck` values. Do not adopt its "absence of an error signal means claimed" default — a clean 200 with no error marker becomes Claimed in Sherlock, which is a false-positive risk (soft-404s, intermittent 5xx). That would move PROBE in the opposite direction of its strength (honest `unknown`).
- **Cap:** test at most **20** duplicate rule differences (the 20 weakest PROBE rules — manual-only, low accuracy, or a source that stopped deciding). Do not test every duplicate.

**Handles:** Sherlock's "known-claimed" usernames are real accounts and often stale. Verify any handle before using it as a control, and keep handles out of the report and the repo (see Retention below).

### 4. Feed the shortlist through the intake

The source intake system (merged as PR #10, branch `feat/source-intake`) is the path for adding a source. Run each shortlisted candidate through it: content-hash binding of test evidence + approval, the 7 gate tests including the soft-404 fixture, 3 runs at least 1 hour apart all passing, blocked-is-never-not_found, controls stored outside `sites.json`. Follow the intake brief (`~/workspace/your_files/probe-source-intake-brief.md`) for the exact gates.

- **One commit per added source, collected into a single PR per batch** against staging (No merges). A batch of up to 20 sources is one PR with up to 20 commits — not one PR per source. Update the 8 public count files in the same commit via `scripts/sync-counts.js`.
- A candidate that fails the intake stays out. Report why.
- If the shortlist is larger than one batch can cover, report after the first batch and say what remains, rather than silently stopping.

**Retention (carried over from the paid briefs):** retain in the local run log for every attempt — the control handle, the unique Stats tag (where applicable), the classifier verdict and reasons, the page size and title. Retain full bodies for flagged responses and for any control that returns an error. Handles and raw titles are confined to the local run log; do not put them in the report or the repo.

## Constraints

- Base is staging `bd25e84`. Confirm with `git ls-remote` before starting; stop if staging has moved. Note PR #13 (Threads/Wellfound) has merged — do not re-do Threads or Wellfound.
- **Sequencing with the paid brief:** the paid admit-8 brief runs first. Both briefs start from staging `bd25e84`, and a merge from one moves staging, which makes the other stop. Do not start this brief's work until the paid brief's PRs have landed (or No says otherwise). If staging has moved when you start, stop and re-confirm the base.
- **Count files:** staging is now 274 automatic / 44 manual (PR #13 merged). Regenerate the count files with `scripts/sync-counts.js` before opening the PR.
- No merges, no changes to `main`, no changes to paid code, no Render changes.
- Do not change any catalog detection rule in this brief — §3 is a comparison and a test, reported as findings. Rule changes are a separate step.
- Do not add a source that has not passed the intake gates. Do not add a source from a list without testing it — being in Sherlock or Maigret does not mean it works for PROBE.
- Results are local-egress; production/Render egress is unverified — say so in the report.
- The inactive-entry revival (317 entries pruned 2 Aug 2026 for policy/scope, including live sites such as lichess.org and Docker Hub) is a separate, faster route to 500 and is NOT in scope here. Note it if a candidate overlaps with a pruned entry, but do not revive anything in this brief.

## Deliverable

- The filter outcome for every candidate: shortlisted, dead, blocked, needs_engine_support, no usable rule, or out of scope (with reasons).
- The rule-comparison findings for duplicates, with test evidence for the most promising differences (at most 20 tested), and the retained rules in `source-rules.json` (with licences verified and WMN attribution included where applicable).
- A PR against staging for any sources that passed the intake (No merges) — one PR per batch, one commit per source. No PR if nothing passes.
- The new automatic/manual counts, and the remaining gap to 500 automated free-path sources.

## Report back

- What was changed and where.
- Per-candidate filter and intake results.
- The rule differences that surprised you, especially any case where another dataset's rule is clearly more reliable than PROBE's.
- Anything that suggests the filter criteria should change (e.g. a whole class of sites that is systematically hittable or systematically not).
- The licence verification result for each dataset whose rules were copied into the repo.
