# Source-list application — broken down

**Why split it.** The original brief (`probe-source-list-application-brief.md`, 4 Dec) is one big job with two problems. First, it is blocked on the operator's dedup list, which has not been supplied yet — nothing in it can start. Second, it records engine-based candidates as `needs_engine_support` and never builds the support — which strands most of the Maigret list. The engine work is the huge win in this list, and it does not depend on the dedup at all, so it goes first.

## What Maigret's engine system is (verified from the file, 6 Dec 2026)

- Maigret data file: `~/workspace/your_files/probe-source-lists/maigret-data.json`, SHA-256 `cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`, 16,668 sites.
- **36 named engines.** Each engine is a template: a URL pattern (`{urlMain}`, `{urlSubpath}`, `{username}`) plus a check (`checkType` message/status_code, `presenseStrs`/`absenceStrs`, `errors`, `ignore403`).
- **13,084 sites declare an engine; 13,038 of them have no URL of their own** — they get everything from the engine. About 78% of Maigret's sites exist only because of engines.
- Top engines by site count: Discourse 2,161; XenForo 1,502; phpBB/Search 1,354; DiscourseJson 1,252; Gitea 740; uCoz 709; Flarum 583; MediaWikiJson 565; Discuz 527; GitLab 499; PeerTube 402; Misskey 382; Mastodon 376; bbPress 252; DLE 246.
- Only 3,586 sites carry an explicit `checkType` (status_code 2,253; message 1,242; response_url 91). The rest are engine instances.
- PROBE has no engine concept at all — every catalog entry is bespoke. That is why the original brief could only record engine candidates as `needs_engine_support` and move on.

**The win:** one engine implementation unlocks every instance of it. Discourse alone is 2,161 sites; the top 5 engines cover ~7,000. Each new instance after that is just a domain + an engine name, no bespoke rule. That is the path to 500 and far beyond it — if the engines check out.

## The phases

### Phase 1 — Maigret engine investigation + design (goes first, unblocked)

Read Maigret's 36 engines and map each one onto PROBE's capabilities. Rank the engines, propose how a catalog entry references an engine and where the engine definitions live, and name exactly what code must change to resolve an engine reference into a concrete check. Spot-check the top engines live (bounded, free path) to confirm their presence/absence strings actually appear on real instances.

- **Brief:** `probe-maigret-engine-investigation-brief.md`
- **Deliverable:** a design report + per-engine mapping table. No code changes, no catalog changes, no PR.
- **Blocked on:** nothing. The Maigret file is already here; the operator's dedup is not needed.
- **Races nothing:** read-only against staging `a2fcf92`, so it can run in parallel with the nightly and miner work.

### Phase 2 — Engine support build (after Phase 1, needs the operator's go-ahead on the design)

Implement engine support in PROBE from the Phase 1 design: the engine definitions, the resolution of an engine reference into a check, and the tests. Prove it with the first engine (Discourse, unless Phase 1 says otherwise) on a handful of instances through the standard battery.

- **Deliverable:** a PR against staging with the engine support + the first engine proven.
- **Blocked on:** the operator approving the Phase 1 design (which engines, the catalog shape, where definitions live).

### Phase 3 — Rule retention (`source-rules.json`)

Keep every dataset's detection rule per source, keyed by stable catalog ID, outside `sites.json` — the original brief's §3, lifted out as its own piece. Includes the licence verification (Sherlock + Maigret MIT, fine with notice retained; WMN CC BY-SA 4.0, attribution + share-alike before any WMN rule goes in).

- **Deliverable:** `source-rules.json` in the probe repo + a PR.
- **Blocked on:** nothing except the licence check, which is part of the work.

### Phase 4 — Dedup + filter + intake for directly-applicable candidates

The original brief's §2 + §4 for the candidates that do NOT need engines: the ~3,586 Maigret sites with an explicit `checkType`, Sherlock's 481, WMN's 691 — filtered for hittable + in-scope, then fed through the intake in batches of ≤20.

- **Blocked on:** the operator's deduped candidate list (not yet supplied) and the admit-8 fix landing first (per the original sequencing).
- **Deliverable:** filter outcomes for every candidate + PRs per batch that passes the intake.

### Phase 5 — Engine-instance intake (after Phase 2)

Once an engine is supported, its instances become cheap additions: domain + engine name + verification through the intake. Bulk-add per engine, highest-value engines first.

- **Blocked on:** Phase 2.
- **Deliverable:** PRs per batch, same shape as Phase 4.

## Order

Phase 1 now → Phase 2 once the design is approved → Phase 3 whenever (independent) → Phase 4 once the dedup list lands and the admit-8 fix has landed → Phase 5 once Phase 2 is in.

## Status

- The original single brief is superseded by this breakdown. Do not hand it over as-is.
- The operator's dedup list is still outstanding — Phase 4 waits on it; nothing else does.
- The found-only sweep rigour pass (in progress when this breakdown was written) is paused, not dropped — one open check from it: the committed battery spec hash needs a proper git-blob verification before it is cited anywhere.
