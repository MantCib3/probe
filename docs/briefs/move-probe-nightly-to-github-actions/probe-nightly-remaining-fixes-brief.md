# Brief: fix the two remaining nightly issues before tonight's 20:04 run

**For Copilot. Draft for No's approval — do not start until No says so.**

## The problem

The lab-test fix is done (probe-lab PR #4, merged 3 Dec 09:56 AEST, `f19a674` — backslash and stale classifier test fixed, verified by Muse reading both files on main). But two issues remain that will still degrade tonight's nightly if not fixed:

1. **The laptop run may still fail the lab-test step** — the fix is in probe-lab main, but the laptop's lab checkout (`C:\dev\probe\source-accuracy-lab`) may not have pulled it yet. If it hasn't, the laptop run fails that step again tonight.
2. **The nightly-observe step is degraded on both runs** — exit 2 with request errors on both the laptop run (3116s) and the GitHub run (2951s) on 2 Dec. The lab-test fix does not address this. It is a separate issue.

## Pins — confirm before starting

- probe-lab main is `f19a674` (PR #4 merge). Confirm with `git ls-remote` / the laptop checkout. **Stop and report if the tip differs.**
- Staging pin is still `d8726a1` (probe `staging` branch). Confirm with `git ls-remote`. **Stop if it differs.**
- Work in the lab checkout (`C:\dev\probe\source-accuracy-lab`) and the probe checkout (`C:\dev\probe\random-new`) as needed. Do not touch `main` in either repo.

## Issue 1 — laptop lab checkout must have the fix

1. In the lab checkout, pull/fetch so it includes `f19a674` (PR #4). Confirm with `git log --oneline -3` that `f19a674` is present.
2. Run the lab regression suite on the laptop and confirm it passes: **178/178, no failures.** (The 2 Dec GitHub failure was 8 failures — 7 backslash + 1 stale classifier — all in this suite.)
3. If the laptop checkout was already on `f19a674`, say so and show the `git log` proof — do not re-apply the fix.
4. Do not change any product code. This is a pull + verify only.

## Issue 2 — diagnose and fix the nightly-observe request errors

1. **Find the actual errors first.** Read the 2 Dec nightly-observe step logs (laptop raw logs and/or the GitHub run summary) and list the specific request errors: which URLs/endpoints failed, with what status or error, and how many. Do not guess the cause from the summary alone.
2. **Check the cold-start lead.** Muse found from Cloudflare (3 Dec) that the staging origin (Render) returned 46×503 + 17×504 in the last day — about 1 in 7 requests — most likely free-tier cold starts from the service sleeping. If the observe step's errors are 503/504/timeouts against `probe-staging.onrender.com`, that is the likely cause. Verify it from the logs (do not assume it), and if confirmed, fix it by keeping the staging service warm before/during the observe step (e.g. a warm-up request at the start of the run, or a preflight ping) — or propose the fix if it needs No's decision (e.g. a paid Render plan).
3. **If the errors are elsewhere** (rate limits from observed sites, DNS, a specific endpoint), fix that cause instead and say what it was.
4. **Do not paper over it.** Do not lower the observe step's timeout, skip failed requests silently, or mark the step passed when requests failed. The step must genuinely complete without request errors.

## Verification (before tonight's 20:04 nightly)

1. Laptop lab checkout is on `f19a674` (show `git log`) and the lab suite passes 178/178 on the laptop.
2. The observe step's request-error cause is identified from the 2 Dec logs and fixed, with the evidence (log lines before/after, or a successful observe dry-run) shown.
3. No changes to staging, no changes to main, no Render changes except the warm-up approach if that is the fix (and only if it is a code/schedule change, not a plan change — a plan change needs No's approval).
4. The GitHub nightly workflow file is unchanged (the fix is in the lab code and the observe step, not the workflow).

## Deliverable

- A short report: (a) laptop checkout state + suite result, (b) the observe error cause with log evidence, (c) the fix applied and how it was verified, (d) anything that still needs No's decision.
- No PR is required for the laptop pull (it is a local pull). If the observe fix changes lab code, open a PR in probe-lab only, and do not merge it — No merges.

## Report back

- Whether the laptop is on `f19a674` and the suite passes (with the numbers).
- The observe error cause, with the specific log evidence.
- The fix, and the evidence it works.
- Anything that could not be fixed before tonight's run, and what tonight's nightly will still show as degraded.

## Constraints

- Do not run this during the 20:04 nightly window. The work must be done and verified **before** 20:04 tonight (3 Dec).
- Do not interfere with the pilot (Route B) work: the pilot branch deploy happens **after** tonight's nightly finishes. This brief's work is separate and must not touch the pilot branch or the Render branch setting.
- No merges, no pushes to main, no changes to the staging branch. A lab-code PR, if needed, is opened but not merged.
