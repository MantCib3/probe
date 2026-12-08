# PROBE benchmark — dry-run brief for Copilot (v2)

**Purpose:** measure how many unknown-known pairs the 50 verified positives actually give us — i.e. whether the completed 150-handle list can reach the ~200-pair floor the third gate needs. Free sweep only. No paid pass, no Zyte spend, no benchmark run.

**Date:** 2 Dec 2026
**Status:** v2, ready to hand to Copilot. v1 is superseded: the 50 positives are no longer a candidate pool — they are researched, verified, and already merged into the list. The dry run now *tests* the completed list instead of finishing it.

## What changed since v1
- The 50 positive slots are filled: 20 rare-positive + 30 known-positive, each verified on 4+ platforms PROBE checks (211 verified pairs total, avg 4.22 per handle). Source: `probe-benchmark-researched-positives.csv`.
- The candidate pool (`probe-benchmark-candidate-positives.csv`, 21 handles, best with only 2 verified platforms) is no longer an input — it is superseded by the researched list.
- The list is complete at 150 in both the spec CSV and the JSON draft, and the two agree.

## Inputs (in ~/workspace/your_files, copy to C:\dev\probe)
- `probe-benchmark-handle-list-spec.csv` — the complete 150: 20 common, 50 mid-frequency, 30 random negatives, 20 rare-positive, 30 known-positive.
- `probe-benchmark-researched-positives.csv` — the 50 verified positives with their known platforms, profile URLs (same order as platforms), and per-handle verification notes. Read the notes before trusting a pair: two caveats are flagged there.
- `probe-benchmark-handle-list-draft.json` — the same 150 in JSON, with the 50 positives' platform lists and verification notes under `positive_details`.

## Context the run depends on
- The third gate (control accuracy ≥95%) needs ~50 found verdicts on positives. At a 25% resolve rate that needs ~200 unknown-known pairs across the 50 handles — about 4 per handle on average. An unknown-known pair is a platform the handle is known to exist on that the free sweep left unknown.
- The sample is pre-committed (decisions briefing, Decision 7): 150 usernames frozen before the run, free sweep first, paid pass only on free unknowns. This dry run is the free sweep; it does not start the benchmark.
- Do not run this overlapping the 20:04 nightly.

## Work
1. Confirm the probe checkout is on staging (tip `d8726a1` at last check — verify with `git ls-remote` and record the actual commit hash you run against; do not run against an unrecorded checkout).
2. Run the free sweep (free tier only, no paid pass, no Zyte) over all 150 handles via the local probe server (staging code), in the pattern of the falsification probe-run scripts. The 50 positives matter most — their known platforms are what the gate needs — but sweep all 150 so the free-tier unknown profile is complete and the pre-committed sample stays intact.
3. Record per-handle, per-source verdicts to a file. Specifically output, for each handle, the list of sources free left unknown.
4. For each of the 50 positives, cross-check its known platforms against the unknown list: count the unknown-known pairs (known platforms that free left unknown). Report the count per handle and the total.
5. Flag the caveated pairs in the report, separately from the clean count:
   - **janek** — all 4 platforms are Polish forums with no name, bio or cross-links tying them to one person; same-person identity is unproven. Report janek's pairs separately.
   - **GitHub (Gists)** — counts as one of the 4 for several handles, but it is the same GitHub account, so platform diversity is weaker than 4 fully independent sites. Report the pair total with and without Gists pairs.
   - Handle-only pairs (identity rests on a distinctive handle, no bio/name) are flagged in the CSV notes — carry those flags into the report.
6. Compare the total against the ~200-pair floor. If it is far short, say so and stop — do not invent handles, do not lower the floor, do not re-run with different settings. A shortfall is a result, not a failure to fix.
7. Do not run the paid pass. Do not run the benchmark. Do not commit the list yet.

## Outputs
- The per-handle unknown lists (JSON or CSV), saved under `C:\dev\probe\probe-benchmark\`.
- A short report: the probe commit hash, handles swept, per-handle unknown counts, per-positive unknown-known pair counts (clean total, janek separated, Gists separated), the total, and whether the list can reach the ~200-pair floor.

## Acceptance
- Unknown lists exist for all 150 handles.
- Per-positive unknown-known pair counts are reported, with the caveated pairs separated.
- A clear verdict on the floor: reachable, or short by how much.
- No Zyte spend, no paid pass, no benchmark run, no commit.
