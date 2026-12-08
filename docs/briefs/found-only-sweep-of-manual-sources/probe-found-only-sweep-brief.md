# Brief: sweep the remaining manual sources for found-only conversion (reworked)

**For Copilot. Written 4 Dec 2026, reworked 6 Dec 2026 to the rigour standard. The operator agreed to run the sweep again ("we'll do it again") after it was established that it never ran — the only found-only work so far is Threads in PR #13 and the two-source PyPI/Muck Rack check in the admit-8 run.**

## Background

Threads proved the found-only pattern works and stays truthful. Its old marker sat past 394 KB, so the engine could not see it; a profile marker in the first 2 KB detects real accounts, while missing accounts redirect to login and read as `unknown` rather than `not_found`. The operator approved Threads as a found-only exception (PR #13): the source says "found" when it can prove a profile exists, and "unknown" when it cannot tell — it never reports a false `not_found`. Wellfound converted fully in the same PR.

The operator's point: other manual sources are probably sitting there that could work the same way — marked manual because they cannot prove a negative, but able to prove a positive. This brief sweeps the rest of the manual catalogue for found-only candidates.

## Facts already verified (do not redo this checking)

Verified 6 Dec 2026 from `sites.json` at staging `a2fcf92` (663 entries):

- **The manual list is exactly 44, and the list in §Scope below matches it exactly** (verified name-by-name against the live catalog; `undetectable: true` and not `defunct`). Threads and Wellfound are already converted — do not re-do them.
- **Threads is the ONLY found-only source in the catalog, and it is marked by its caveat text only** — `"caveat": "Found-only: login redirects are inconclusive, so missing accounts may return unknown."` There is **no `foundOnly` field anywhere in the catalog** (checked: no entry carries `foundOnly`, `found_only`, `found-only` or `positiveOnly`). A conversion marks the source found-only by writing a caveat in the same pattern as Threads' — do not invent a flag field.
- Wellfound's conversion uses the catalog field **`positiveIdentityMarkers`** (a list of identity-bound strings). Reuse it where an identity-bound marker is the signal.
- The standard battery exists in the repo at **`docs/testing/battery-v1.md`** (battery v1.0, issued with plan v1.3 — the doc itself says v1.4, which is unverified; see the spec-hash note below). The found-only bar in this brief IS the battery's step 2 found-only variant. **The battery is a reference document, not yet an executable script** — follow its steps by hand and record the battery version in the report.
- **Spec-hash note — read this before citing a hash.** Copilot reported the committed battery spec SHA-256 as `39b50f8e532f63f8fb488e6fbeb0681cba9b62d0ca053a7114c52cb4a81bae34`. Recomputing it from the file as returned by GitHub gives `0b6c63693f2b3b83bcb2da32f6a251ca1dffe568381943da3458b8ac28464c4f`, and no line-ending variant (LF, CRLF, with or without trailing newline) reproduces the reported value. **Do not copy the reported hash into any report.** Recompute it yourself from the committed blob (`git show <commit-sha>:docs/testing/battery-v1.md | sha256sum`, full commit SHA, never the working copy) and record the value you computed. If your computed value matches neither of the two above, say so in the report — that is a finding, not a blocker.

## What "found-only" means

A source converts to found-only when:
- **≥2 positive controls are `found`.** The positive signal is real and repeatable. Each control runs once — do not retry a failed control to force a pass.
- **≥2 negative controls are NEVER `found`.** A `found` on a negative is a false positive and fails the source outright. Negatives may be `unknown` or `not_found` — `unknown` is acceptable and expected for found-only sources (e.g. a login redirect, a generic page, a challenge).
- **The limitation is documented.** The catalog entry must carry a found-only caveat in the Threads pattern (see the verified facts above), so nobody mistakes an `unknown` for a `not_found`.

This is the Threads bar, not the full convert-free bar. The full bar (negatives must be `not_found`) stays for a fully automatic conversion. Found-only is a documented middle ground, not a weaker test. If fewer than 2 positives resolve `found`, the bar is not met — leave the source manual and report why. A blocked or `unknown` positive does not count toward the ≥2.

## Base pin

- Work on a new branch **`feat/found-only-sweep`** off probe **`staging` at `a2fcf92`** (verified 6 Dec 2026). Confirm the current tip with `git ls-remote` / `git log -1` before starting.
- **Mismatch rule — fix it, don't stop.** The brief's pin, line numbers, file paths and stated facts were verified on the day it was written; the code may have moved since. If something in this brief doesn't match what you find, fix the mismatch in your work and continue: re-pin to the current tip (re-read the mechanism files at the new tip, confirm the mechanism is unchanged, record the new pin in your report), correct the line number or path, adapt to the change. Use the current code as the source of truth, and record exactly what differed and what you changed. A moved pin, a shifted line number, or a renamed file is never a reason to stop. Stop only if: (a) the code this brief depends on does not exist at all; (b) a security control the brief relies on is gone or weakened; (c) the change alters what passes or fails (the bar itself); or (d) you lack the access to proceed.
- PR against probe **`staging`**. Copilot must not merge. The operator merges the PR.

## Working directory

Work in a probe checkout on the laptop (`C:\dev\probe\random-new` or a fresh worktree off staging). All paths below are relative to the probe repo root unless stated.

## Scope

Sweep the manual sources in the catalog at staging `a2fcf92`. There are **44 manual sources** (verified above). Check all **44**:

Anime-Planet, Avid Community, Beacons, Bookcrossing, Buy Me a Coffee, CodeSandbox, Depop, Etoro, Etsy, FACEIT, Facebook, Figma, Fiverr, Fortnite Tracker, Genius, Hubski, Magix, OPGG, PCPartPicker, Peerlist, Pinterest, Playstation Network, Polarsteps, Poshmark, Pr0gramm, ProductHunt, Quizlet, Quora, Redbubble, Scribd, Society6, Spotify, StackOverflow, TF2 Backpack Examiner, Tagged, Udemy, Unsplash, Upwork, VSCO, Znanija, eBay, peoople (Creator), skeb, vapenews.

**Skip with a stated reason, do not test:**
- The 7 hopeless sources (Hubski, Polarsteps, OPGG, StackOverflow, Magix, Tagged, vapenews) — no public signal, so there is no positive to find. Record them as hopeless, not as failed.
- Any source with no verified positive (see Method step 0) — report it as untestable, do not invent a positive.
- **Peerlist — diagnose and report only, do not convert in this sweep.** Its HTTP 500 handling is owned by the admit-8 fix brief's classifier change (Template D, implemented but uncommitted in worktree `C:\dev\probe\probe-paid-admit8`). Converting Peerlist here would race that change. Diagnose it, record what the found-only bar would say, and leave the conversion to the admit-8 work.

That leaves **36 sources to test** (44 − 7 hopeless − Peerlist).

**Flags (do not guess on these):**
- **Poshmark and Etsy are already in the paid allowlist** (admitted in the paid expansion verification, 4 Dec). A free found-only conversion still applies to the free path — the paid allowlist is a separate decision and is not changed by this brief. Test them for found-only the same as any other source.
- **Scribd was blocked in the paid verification, not admitted.** Test it for found-only if a signal is reachable; a blocked result is a finding, not a failure of the sweep.
- **Spotify was already diagnosed** (4 Dec): positive and negative pages return the same generic HTTP 200 shell with a reflected canonical URL. Do not re-test it from scratch; only revisit it if you have a new signal the earlier diagnosis did not cover, and say what that signal is.
- **Terms-blocked sources (eToro, Figma, Pr0gramm).** The lab records terms-based restrictions. A technical pass does not establish permission — report the restriction alongside any result, do not present the conversion as cleared on terms grounds.

## Method

For each of the 36 sources, in the order of those with verified positives first:

0. **Get verified positives first.** A positive is "verified" per testing plan v1.3 step 1: registry-reviewed ≤30 days old, or live-confirmed — a list-claimed username alone is NOT verified. Sources of verified positives, in order: `confirmed-pairs.csv`, then `probe-paid-expansion-fix-handles.csv` (verified positives for 23 sources from the paid fix round), then the lab control registry. If a source has no verified positive in any of those, report it as untestable and move on. Do not invent a positive, and do not use an unverified list handle as a control.
1. **Diagnose.** Fetch the positive profile pages and inspect what the engine sees: status, size, whether a marker is present and where it sits (notably whether it is past the 32 KB read cap). Use the same diagnostic approach as the Threads/Wellfound fix (PR #13).
2. **Fix the detection if a signal exists.** Use the smallest change that makes the positives resolve while keeping negatives never `found`. Reuse the `positiveIdentityMarkers` catalog field from the Wellfound work where an identity-bound marker is the signal. Do not weaken the classifier, do not special-case a single username, and do not change the global 302-as-not_found rule — found-only behaviour must be per-source. If the only signal sits past the 32 KB read cap and cannot be found in the read window, record that and move on — do not build full-page storage here (capture is merged but not switched on, and it is not part of this brief).
3. **Verify with controls, following the battery.** Apply the battery's step 2 found-only variant (`docs/testing/battery-v1.md`): ≥2 positive + ≥2 negative controls, single run each. The bar is §"What found-only means" above. A `found` on a negative fails the source outright. Do not retry a failed control to force a pass.
4. **Convert only if the bar is met.** Remove `undetectable: true`, add a found-only caveat in the Threads pattern, run `scripts/sync-counts.js` so the 8 public count files update in the same commit, one commit per converted source, PR against staging (the operator merges). If a source does not meet the bar, leave it manual and report why. If a source meets the FULL bar instead (negatives `not_found`), say so — that is a full conversion, and it converts the same way.

## Tests

- Before opening the PR, run `npm test` and `npm run check` from the probe checkout and report the result (all pass, or the failures with their cause).
- The battery is a reference document, not an executable — there is no battery script to run yet (that is step 2 of the testing-templates brief, not built). Follow its steps by hand per source, and record the battery version (v1.0) and the spec hash you recomputed from the committed blob (see the spec-hash note above) in the report.

## Verification (before reporting done)

- Confirm the manual list you worked from matches the catalog at your working tip (44 active manual; if it differs, record the difference per the mismatch rule and continue).
- Confirm every converted source has ≥2 positives `found` and ≥2 negatives never `found`, each run once, with the evidence in the local run log.
- Confirm `scripts/sync-counts.js` ran and the count files changed in the same commits as the conversions.
- Confirm the new automatic/manual counts, and the remaining gap to 500 automated free-path sources.

## Done-bar

- Per-source results for all 44: converted to found-only, converted fully, left manual (with the reason), untestable, or hopeless — plus Peerlist diagnosed, not converted.
- A PR against staging for any converted sources (the operator merges), one commit per source. No PR if nothing converts.
- `npm test` and `npm run check` pass.
- The new automatic/manual counts and the remaining gap to 500.

## Constraints

- **No Zyte, no paid spend.** Free path / local-egress only. Nothing in this brief admits a source to the paid allowlist.
- **No merges, no changes to `main`, no changes to paid code, no Render changes.**
- **Do not change the global 302-as-not_found rule, the classifier, or the 32 KB read cap.** Found-only behaviour is per-source, in the catalog entry.
- **Do not convert a source that has not passed the battery's step 2 found-only variant.** Being in Sherlock or Maigret does not mean it works for PROBE.
- **Do not invent positives.** A source with no verified positive is untestable, not failed.
- **Handles stay out of the report and the repo.** Control handles, tags and verdicts go in the local run log only. The report carries counts and reasons, never handles.
- Results are local-egress; production/Render egress is unverified — say so in the report.
- If the work is larger than one pass, report after the first batch of sources with verified positives and say what remains, rather than silently stopping.

## Deliverable

- Per-source results for all 44 (converted to found-only, converted fully, left manual with reason, untestable, hopeless; Peerlist diagnosed only).
- A PR against staging for any converted sources (the operator merges). No PR if nothing converts.
- The new automatic/manual counts and the remaining gap to 500.

## Report back

- What was changed and where (one commit per converted source).
- Per-source control results, before and after any fix — for the 36 tested, the 7 hopeless, the untestable, and Peerlist.
- The battery version (v1.0) and the spec hash you recomputed from the committed blob.
- The new automatic/manual counts and the remaining gap to 500.
- Anything that surprised you, especially any source whose signal was somewhere unexpected, and any source where the found-only bar changes the answer versus the full bar.
