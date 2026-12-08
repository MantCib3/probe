# Brief: Maigret engine investigation + design (Phase 1 of the source-list breakdown)

**For Copilot. Investigation and design only: no code changes, no catalog changes, no PR. Before PROBE can use most of the Maigret list, it needs to understand Maigret's engine system and decide how to integrate it. The deliverable is a design report the operator approves or rejects before any build (Phase 2).**

## Background

PROBE has 318 active sources (274 automatic, 44 manual-only) and a paid-launch bar of **500 automated free-path sources**. The Maigret dataset lists 16,668 sites, but most are not individually specified. They are instances of 36 named engines, and PROBE has no engine concept: every catalog entry is bespoke. The earlier source-list work could only record engine-based candidates as `needs_engine_support`, which strands most of the list. (A separate deduped candidate list exists as input for a later phase; this brief does not use it.)

## Step 0: verify the input file (do this before reading it)

Compute the SHA-256 of `~/workspace/your_files/probe-source-lists/maigret-data.json`. It must equal `cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`. If it does not, **stop and report**. Read the file from the operator workspace; never copy it into a repo.

## Facts already verified (6 Dec 2026)

- 16,668 sites, **36 named engines**. Each engine is a template: URL pattern (`{urlMain}`, `{urlSubpath}`, `{username}`) plus a check (`checkType` message/status_code, `presenseStrs`/`absenceStrs`, `errors`, `ignore403`).
- 13,084 sites declare an engine; 13,038 of them have no URL of their own. About 78% of the list exists only because of engines.
- Top engines by site count (**as originally counted, possibly including disabled sites; see Step 1**): Discourse 2,161; XenForo 1,502; phpBB/Search 1,354; DiscourseJson 1,252; Gitea 740; uCoz 709; Flarum 583; MediaWikiJson 565; Discuz 527; GitLab 499; PeerTube 402; Misskey 382; Mastodon 376; bbPress 252; DLE 246.
- Only 3,586 sites carry an explicit `checkType` (status_code 2,253; message 1,242; response_url 91). 869 sites are `disabled`.
- Licence: **MIT** (verified 4 Dec 2026, Copyright 2020-2026 Soxoj). Copying engine definitions into PROBE is fine with the notice retained.

## Base pin

- Read PROBE's code at staging **`a2fcf92`** (verified 6 Dec 2026). Confirm the current tip with `git ls-remote` / `git log -1`.
- **Mismatch rule:** if the pin, a line number, a path or a stated fact doesn't match, use the current code as the source of truth, re-pin to the current tip, confirm the mechanism is unchanged, and record exactly what differed. A moved pin or shifted line is never a reason to stop. Stop only if the code this brief depends on doesn't exist, a security control it relies on is gone or weakened, or you lack access.
- No PR. Copilot must not merge anything.

## Working directory

A probe checkout on the laptop (`C:\dev\probe\random-new` or a fresh worktree off staging). Paths are relative to the probe repo root unless stated.

## Work

### 1. Recompute enabled counts

Before ranking anything, recompute per-engine site counts **excluding `disabled` sites**, and the total enabled engine-site count. Report both the original and the enabled counts. All ranking below uses enabled counts. This is a correction to the verified figures, not a redo of the counting method.

### 2. Map every engine onto PROBE's capabilities

For each of the 36 engines, read the PROBE code that would have to run its check (`lib/classifier.js`, `lib/probe-engine.js`, and the catalog schema as used in `sites.json`, including `checkMethod`, `expectedStatus`, `notFoundStatus`, `positiveIdentityMarkers`, `requestAdapter`, and the SSRF/redirect rules). Record in a mapping table:

- The engine's check in its own terms: URL template, `checkType`, presence strings, absence strings, error conditions, special handling (`ignore403`, `urlProbe`, `requestMethod`, `headers`).
- The PROBE equivalent, if any: which `checkMethod` and catalog fields express it, and what is lost in translation.
- If none: exactly what capability is missing (e.g. phpBB/Search checks `search.php?author={username}`, not a profile page, and PROBE cannot say "check this URL, not the profile URL"; PROBE cannot turn a specific body into `unknown` via an `errors` map).
- A verdict: **directly expressible**, **needs a small extension** (name it), or **needs engine support** (only expressible as an engine reference).

Cite file + line for every PROBE-side claim. Do not guess from memory.

### 3. Check quality: a fixed rule

Rate each engine's check as **strong**, **moderate** or **weak** using this rule:
- **Strong:** presence and/or absence strings are specific (an error message or an identity-bound element naming the user), and a missing account produces a distinct, stable signal.
- **Moderate:** a specific signal exists on one side only (e.g. presence strings but a generic absence page), which supports found-only at best (compare the found-only bar in `docs/testing/battery-v1.md`).
- **Weak:** strings are generic shell text, or a missing account cannot be told from a present one.

State the rating and the reason per engine.

### 4. Live sampling (free path only)

**Request budget (cap 90, free path only, no Zyte, no paid spend; adjust only with the operator):**
- 30 requests: spot-check, 5 engines × 3 instances × 2 usernames (claimed, unclaimed).
- 15 requests: one independent verification request per spot-check instance (below).
- 31 requests: one aliveness request each for the 31 engines outside the top 5.
- 14 requests: reserve (retries on network errors, redirect follow-ups). Report the final count.

**Top 5 by enabled count** (Discourse, XenForo, phpBB/Search, DiscourseJson, Gitea, unless Step 1 changes the order; use the enabled top 5): choose **3 instances each, not `disabled`: one ranked (has an `alexaRank`) and two chosen at random** (record the random seed or method). Preferring only ranked instances biases aliveness upward, so do not.

For each instance:
1. Run the engine's check for the claimed and the unclaimed username (from the Maigret file) and record whether the engine's strings matched.
2. **Verify the claimed username independently.** Confirming it with the engine's own strings is circular. Use a different signal: a different URL form (e.g. Discourse `/u/{name}.json`, a Gitea API path) or a plain page read that names the account. State which signal you used per engine. A claimed username with no independent confirmation is **unverified** and is not a control.
3. Classify the instance as `alive`, `dead`, `parked/wildcard` (returns 200 or a generic page for anything), `redirected` (to another host), or `blocked`. Report the counts of each class separately per engine.

For the other 31 engines, take one instance each (one request) and classify it the same way. State in the report that these rest on a single instance and are indicative only.

**Politeness:** at least 1 second between requests to the same host. Use PROBE's existing user-agent. Do not fetch or follow `robots.txt` beyond reading it; if an instance's `robots.txt` disallows the probe path, record that and skip the instance (pick the next). Handles stay in the local run log only.

If an engine's strings do not match on any of its 3 instances, say so plainly: that engine is **suspect**, not proven.

### 5. Rank the engines

Rank all 36 by value using: enabled site count, aliveness (from the samples; rate parked/dead/redirected as worth little), and check quality (§3). State the ranking, the reasons, and the engine you would build first and why. Mark clearly which rankings rest on 3 instances (top 5) and which on 1.

### 6. Propose the integration design

Propose, concretely:

- **Catalog shape:** how an entry references an engine (e.g. `"engine": "Discourse"` plus `urlMain`) and where definitions live (a root `engines.json`, code, or another shape). Recommend one and say why.
- **Resolution step:** what code turns an engine reference + a domain into a concrete check (file, function, where it hooks into the probe flow), and how the classifier treats the result (verdicts and reason codes).
- **Instance admission bar:** the testing standard wants verified positives and negatives per source, but an instance has one claimed and one unclaimed username, and thousands of instances cannot each go through the battery by hand. Define the admission bar: what is proven once at the engine level, what is checked per instance (liveness, parked/wildcard detection, a control pair at admission), what each admitted instance is allowed to claim (e.g. found-only versus full), and how an instance is re-verified or retired when it dies.
- **Counting toward the 500 bar:** state how engine instances are counted, and what that does to the public count files and any public claims. Do not assume 13,000 instances "reach" 500; the design must say whether instances are counted individually, by engine, or in a separate tier, and what each choice means for the meaning of the 318/500 figures. Flag this as a decision for the operator.
- **Security for third-party hosts:** instance domains are arbitrary. Cover SSRF rules for catalog-fixed domains versus engine-supplied domains (private/internal addresses, redirect handling), parked or expired domains returning wildcard 200s (false `found`), and hostile content. Keep the existing SSRF and redirect rules at least as strict as for bespoke entries.
- **Change surface:** every file that would change, and every test to add (per testing plan v1.3 and `docs/testing/battery-v1.md`).
- **What stays out:** what the design deliberately does not cover (engines needing a browser render, engines whose instances are mostly dead).
- **Licence note:** the MIT notice to retain alongside any copied engine definition.

Do not write code.

## Verification (before reporting done)

- Confirm the Step 0 hash check passed (it is the first action, not the last).
- Re-read the mapping table against the code and confirm every PROBE-side claim cites a file + line that says what you claim.
- Confirm the request count is within the 90 cap and no Zyte attempt was made.

## Done-bar

- Enabled-count recomputation for all 36 engines.
- Mapping table for all 36 with check, PROBE equivalent or missing capability, verdict, and quality rating.
- Ranked list with reasons, naming the engine to build first.
- Spot-check results for the top 5 (3 instances each, independently verified, with instance classes), and one-instance aliveness for the other 31.
- A concrete integration design including admission bar, counting, and third-party-host security, ready for the operator to approve or reject as the Phase 2 brief.
- No code changes, no catalog changes, no PR.

## Constraints

- No code, catalog or PR changes. No merges, no changes to `main`, no Render changes.
- No Zyte, no paid spend. Free path only. Cap 90 requests.
- **Handles stay out of the report, the repo, and the mapping-table file.** Claimed/unclaimed usernames are real accounts; they live only in the local run log.
- Do not copy the Maigret data file into the repo.
- Do not build engine support in this brief.
- Results are local-egress; production/Render egress is unverified. Say so in the report.

## Deliverable

A design report in the session workspace (enabled counts, mapping table, quality ratings, ranking, sampling results, integration design), plus the mapping table as a standalone file the operator can keep. Nothing committed to any repo.

## Report back

- Original versus enabled counts per engine.
- The mapping table (all 36) and the ranked list, naming the engine to build first and why.
- Spot-check results per instance and the instance-class counts per engine; any engine whose strings did not match.
- The integration design: catalog shape, resolution step, admission bar, counting decision, security, change surface, tests, what stays out.
- Anything that surprised you, especially an engine that looks easy but is not, or one that looks hard but maps cleanly onto something PROBE already has.
- Confirmation that no code or catalog file changed, no Zyte attempt was made, the request count, and that no handle appears in the report or the mapping-table file.
