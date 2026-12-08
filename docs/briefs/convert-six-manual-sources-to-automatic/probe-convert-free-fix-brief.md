# Brief: fix free detection for Threads and Wellfound

**For Copilot. Approved by No 4 Dec 2026.**

## Background

The convert-free verification (4 Dec) found none of the six `convert_free` sources could be converted as-is. Two of them — **Threads** and **Wellfound** — are the most plausible free fixes: their negative controls came back correctly `not_found`, so the classifier logic is sound; only the positive controls failed (`unknown`). The signal is likely there but not resolving — possibly past the 32 KB the engine reads, possibly a marker or check-method issue. No asked to try and get these two done for free.

The other four are handled separately: **Poshmark and Scribd** (blocked on every request) are going into paid via the expansion brief; **Spotify** (false positives on negatives) and **Pinterest** (no signal at all) are not in scope here.

## What to do

For each of Threads and Wellfound, in order:

1. **Diagnose why the positive controls returned `unknown`.** Fetch the positive profile pages from the laptop and inspect what the engine sees: HTTP status, response size, whether the expected marker is present, and where in the body it sits (notably whether it is past the 32 KB read cap). Record the evidence — status, size, and the marker position if found.
2. **Fix the detection.** Use the smallest change that makes the positives resolve while keeping the negatives `not_found`:
   - If the marker is past 32 KB, either adjust the check to a signal inside the read window, or say so and stop on that source (the full-page-storage work is a separate brief and is not to be built here).
   - If the check method is wrong (e.g. status-code check on a page that always returns 200), change it to the method that distinguishes the positive from the negative.
   - If a different marker distinguishes them, use it.
   - Do not weaken the classifier, do not special-case a single username, and do not retry a failed control to force a pass.
3. **Verify with controls.** Re-run the same controls as the convert-free verification: ≥2 positive + ≥2 negative controls, single run each. Blocked or unknown on any control fails that source — do not retry to force a pass. A `found` on a negative is a false positive and fails the source.
4. **Convert only if the controls pass.** Remove `undetectable: true` for that source, run `scripts/sync-counts.js`, one commit per converted source, PR against staging (No merges). If a source's controls do not pass after the fix attempt, leave it manual and report why.

## Constraints

- Base is staging `2d2baf7`. Confirm with `git ls-remote` before starting; stop if staging has moved.
- No merges, no changes to `main`, no changes to paid code, no Render changes.
- Do not touch Spotify, Pinterest, Poshmark or Scribd in this work.
- Do not build full-page storage here — if the fix needs it, say so and stop on that source.
- The lab records terms-based restrictions for Threads and Wellfound. This brief is technical only; if a fix works, report it and note the restriction still stands — do not present the conversion as cleared on terms grounds.

## Deliverable

- Per source: converted (with the control results and what changed) or left manual (with the reason).
- A PR against staging for any converted source (No merges). No PR if nothing converts.

## Report back

- What was changed and where.
- Per-source control results, before and after the fix.
- Anything that surprised you, especially if the signal was somewhere unexpected.
