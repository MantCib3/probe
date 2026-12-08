# Brief: Round 3 — verified pairs for the 31 automatic sources in the 77

**Date:** 3 Dec 2026
**For:** Copilot. Written by Muse, for No's approval before Copilot starts.
**Staging pinned at:** `d8726a1` (probe `staging`). Verify with `git ls-remote` before starting; stop if staging has moved.
**Status:** Draft — do not start until No approves.

## Why this exists

No's instruction (3 Dec 2026): test them all. Not a sample. Every source.

The Path B sweep confirmed 348 pairs, but **all 349 feasible pairs are on manual sources**. None of the **31 automatic sources** in the 77 has a single verified test case. So the paid gate, measured on the current pool, only tests manual sources. This round closes that gap: verified unknown-known pairs for every testable automatic source in the 77.

The 31 automatic sources (all testable — none are hopeless or terms-blocked):
PyPI, CodePen, Newgrounds, PSN Profiles, Trakt.tv, Behance, ArtStation, Last.fm, Reddit, LinkedIn, Truth Social, tripadvisor, Gamespot, Apex Legends, SteamGifts, TryHackMe, sporcle, 7cup, ACF, Cloudflare, Cults3D, diigo, Greasy Fork, Kickstarter, LoLProfile, Muck Rack, Prose, shutterstock, VirusTotal, Voices.com, Weibo.

The 10 manual sources without pairs are NOT in scope here — they cannot be tested (hopeless: Hubski, OPGG, Magix, Tagged, vapenews; terms-blocked: eToro, Figma, Pr0gramm; login-walled: Facebook, PCPartPicker). Do not spend time on them. (Polarsteps and StackOverflow are manual and hopeless; their pairs are already excluded.)

## Goal

A verified unknown-known pair list covering **all 31 automatic sources** in the 77, so the paid gate can be measured on the whole 77, not just the manual half.

## Why this is harder than rounds 1+2

Rounds 1+2 worked because manual sources are never tried by free — any handle known to exist on one is automatically an unknown-known pair. Automatic sources are different: free fetches them and usually decides. A pair only counts if free says "unknown" for a handle that actually exists there. Those are rarer. The dry run found only 4 across 50 researched positives. So direct research (find a handle, assume free says unknown) will mostly fail. Use sweep-first-then-verify.

## Method — sweep-first-then-verify

1. **Sweep.** Run the free search over the existing handle pool, restricted to the 31 automatic sources. Handle pool (reuse, do not generate new handles yet): the 311 researched handles (rounds 1+2), the 150-handle benchmark sample, and the original 50 researched positives. That is up to ~511 handles × 31 sources ≈ 15,800 checks. Do not run anything that overlaps the 20:04 nightly. Free skips manual sources, so this sweep only touches the 31 automatic ones.
2. **Collect the unknowns.** Record every (handle, source) pair where free says "unknown". These are CANDIDATES, not test cases — free saying unknown does not prove the handle exists there.
3. **Verify existence.** For each candidate pair, verify the handle actually exists on that source (profile URL that resolves, the account's own page, a reliable directory/listing). Use the same verification standard as rounds 1+2: the handle must be known to exist on the platform and be look-up-able; a private account still counts if it resolves. Record the verification evidence (profile URL + one line saying how it was confirmed).
4. **Keep only verified pairs.** A pair enters the output list only if free said "unknown" AND existence is verified. Drop everything else. Do not include pairs where free already decided (found / not_found) — those are not test cases for paid.

## Target

Aim for at least **5 verified pairs per automatic source** (155 total), more where the source yields them. If a source yields zero verified pairs after the sweep + verification, report it explicitly with the reason (e.g., free decides it correctly for every swept handle, or no candidate could be verified) — do not silently drop it, and do not pad it with unverified pairs. A source with zero verified pairs is a finding, not a failure to report.

Prioritise (but do not limit to) the sources closest to being sellable: the 18 that already pass the rate-card rules, and the 6 convert_free sources (Threads, Spotify, Wellfound, Poshmark, Scribd, Pinterest — these are manual, so they are already covered by the 349; they are listed here only because their conversion to free changes their status — do not re-research them).

## Inputs

- `probe-paid-77-sources.csv` — the 77 sources (scope, disposition).
- `probe-benchmark-hard-positives.csv` — round 1: 206 handles / 240 pairs.
- `probe-benchmark-marker-positives-2.csv` — round 2: 105 handles / 118 pairs.
- `probe-benchmark-handle-list-spec-v2.csv` / `probe-benchmark-handle-list-draft-v2.json` — the 461-handle sample (for the sweep pool).
- `probe-benchmark-researched-positives.csv` — the original 50 researched positives (for the sweep pool).
- Staging checkout at `d8726a1` (`C:\dev\probe\random-new`).

## Deliverable

**`probe-benchmark-automatic-positives.csv`** — one row per verified pair, same columns as rounds 1+2 (`handle`, `group`, `known_platforms`, `profile_urls`, `verification`). Only verified unknown-known pairs on the 31 automatic sources. Plus a short note (in the file's header comment or a companion `.md`) listing any automatic source with zero verified pairs and why.

## Constraints

- Staging branch `d8726a1` only. Verify with `git ls-remote` before starting; stop if staging has moved.
- **Free search only. No Zyte spend. No paid attempts.** Do not run any paid request without No's explicit approval.
- Do not touch the lab's ground-truth data. Do not copy usernames out of the lab.
- Do not change probe, staging, or free-search behaviour. This is research + a free sweep, not a code change.
- Run git commands inside the relevant subfolder under `C:\dev\probe`, not at the root. The probe checkout is `C:\dev\probe\random-new`.

## Verification (before handing back)

- Every row in the output CSV has a profile URL that resolves and a verification note. Spot-check at least 10 rows by opening the profile URL.
- Confirm no pair in the output is on a manual source, a hopeless source, or a terms-blocked source.
- Confirm no pair duplicates a pair already in rounds 1+2 (same handle + same source).
- Report the per-source verified-pair counts (all 31, including zeros).
