# Brief: land probe-lab PR #11's change on main (follow-up PR)

For the operator to hand to Copilot. Read the code first; this brief is pinned to verified GitHub state as of 7 Dec ~20:00 AEST.

## What happened (verified from GitHub, not assumed)

- probe-lab PR #13 ("Fix/GitHub nightly source retry") **merged into main 7 Dec 15:34:47 AEST** — merge commit `f184f1c`. Its head was rebased first to `bb47188` (~15:14, co-authored by Copilot).
- probe-lab PR #11 ("feat: gate engine maintenance in nightly scheduler", head `feat/phase4-engine-scheduler` `87283e3`, 1 commit, 1 file, +22/−2) shows **merged 7 Dec 15:34:56 AEST** — but it merged into its base branch `fix/github-nightly-source-retry` (merge commit `a409fea`), **9 seconds after that branch had itself merged into main via #13**.
- Result: main's tip is `f184f1c` and does **not** contain `87283e3`. The engine-maintenance gating (run guarded robots refresh and battery maintenance only when the feature flag is enabled and both regression suites pass) is stranded on the `fix/github-nightly-source-retry` branch, which is now ahead of main by exactly the #11 merge. GitHub showing #11 as "merged" does not mean its change is on main.
- The earlier "PR #13 conflicts with main" report (7 Dec 15:20) was stale: GitHub's `mergeable_state` lagged the rebase. Do not re-diagnose the conflict; the rebase already happened and #13 is merged.

## Task

Open a follow-up PR that puts exactly PR #11's change onto main. **Open only — do NOT merge.**

1. Confirm the pin first: `git fetch origin` and check `origin/main` is `f184f1c` (message "Merge pull request #13 from MantCib3/fix/github-nightly-source-retry"). If main has moved, re-pin to the current tip and record the new SHA in the report; do not proceed on a stale pin.
2. Create a fresh branch from main, e.g. `fix/engine-maintenance-gating-main`.
3. Cherry-pick `87283e3` (`feat: gate engine maintenance in nightly scheduler`) onto it. One commit, one file. No other changes, no rewording, no extra files.
4. Push the branch and open a PR against `main` with a body stating: this is the follow-up to #11, which merged into the (now merged) fix branch instead of main; the diff is exactly commit `87283e3`; no other change.
5. Report back: the PR number and URL, the diff vs main (must be exactly that one commit), and CI status. If CI is red, report which check and why — do not fix CI in this PR without a new brief.

## Mismatch rule

- If the cherry-pick conflicts, resolve it preserving the gating logic (flag + both regression suites must pass before guarded robots refresh / battery maintenance run), and record exactly what differed and what you changed.
- If the gated file does not exist on current main, or the flag/suite logic it gates has changed shape, **stop** and report that — do not improvise a new gating design.
- If main has moved past `f184f1c`, re-pin, record the new tip, and continue only if the cherry-pick still applies to the same file.

## Out of scope

- Do not touch probe (the app repo), staging, PR #16, billing, or the wave-2 kit.
- Do not merge anything. Do not close #11 (already closed as merged) or #12 (already closed as duplicate).
- No live runs, no nightly changes, no Zyte.
