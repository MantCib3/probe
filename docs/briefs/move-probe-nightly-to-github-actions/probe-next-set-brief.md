# PROBE — next set: land the audit, PR #2, GitHub nightly (billing excluded)

**For:** Copilot (workhorse). **Decider:** No — no merges without his go-ahead in his own words.
**Date:** 1 Dec 2026. **Billing is out of scope for this set** — no pricing, credit, subscription, Stripe, or Zyte work.
**Companion doc:** `~/workspace/your_files/probe-github-nightly-brief.md` — read it for the full Packages C/D detail. This brief is the work order for this set; the nightly brief is the reference.

## §0 Working rules (same as the GitHub-nightly brief)

- No merges without No's go-ahead in his own words.
- Verify bases with `git ls-remote` before any push or PR; verify every edit landed (re-read the file after editing).
- Git Bash forward slashes; run git commands inside the relevant subfolder.
- Workspace root is `C:\dev\probe` itself (contains `random-new`, `source-accuracy-lab`, `probe-staging`). `C:\dev\probe` is not a repo.
- Never confuse the `probe-staging` repo with the `staging` branch in `MantCib3/probe`.
- Never set `PROBE_TEST_ALLOW_PRIVATE_HOSTS` outside tests.
- Laptop nightly stays live until the GitHub one completes a full weekly cycle.

## §1 Verified current state (1 Dec 2026, ~14:00 AEST)

- `MantCib3/probe`: main `4d85456`, staging `cfef814` (PRs #4 and #5 merged 1 Dec 02:41 UTC, plus direct fix commit `cfef814`). Render verified serving `cfef814` (classifier `a4c3b31a…`).
- SSRF audit (this morning, on staging): `publicLookup` audit complete — no outbound path bypasses the guard. NAT64 `64:ff9b::/96` blocked + regression test; unused `isSafeUrl` removed. Full suite 321 pass, 0 fail, 1 skip (the cheerio failures are confirmed environment noise — resolved). **Changes are local and uncommitted in the laptop staging checkout (`random-new`); not pushed.**
- Falsification run: IN FLIGHT (Muse background job, started 13:37 AEST). Before pin `9f90b00`, after pin `cfef814`. Do not run heavy probing against the same 12 sources while it is live; its human browser checks come to No, not Copilot.
- `MantCib3/probe-lab`: main `2fe4cbf`; branch `laptop-sync` head `d822ad5`; **PR #2 open** (`laptop-sync` → `main`). PR #1 is superseded by PR #2's content and can be closed after #2 merges.
- `manual-source-audit.yml` on `laptop-sync` still has the hardcoded ref `e555ba2…` — the unpin is NOT done anywhere.
- Secrets: `STAGING_PROBE_KEY` / `RESEND_API_KEY` are DPAPI-locked to the laptop (cannot be copied to GitHub — new values must be entered as GitHub secrets). `RENDER_API_KEY` does not exist yet (needed for deploy safety — Package E of the nightly brief, not this set).

## §2 Work packages

### Package A — Land the audit changes (do first; closes the security thread)

1. In `random-new`, confirm the changes: `git status`, `git diff`. Expect: NAT64 blocklist addition in `lib/net-guard.js` (+ regression test) and removal of `isSafeUrl`. If anything else is in the diff, stop and report it — do not sweep unrelated changes into this commit.
2. Run the full suite; expect 321 pass, 0 fail, 1 skip. If it differs, report before proceeding.
3. Commit on `staging`, push, open a PR to `staging`. No merges it.
4. After merge, verify Render serves the new commit via `/version.json` (commit + classifier).

Acceptance: PR merged; Render serving the new commit; suite green on the merged tip.

### Package B — PR #2: merge the lab sync

1. Review the compare (`main...laptop-sync`): snapshot of the laptop lab, origin/main merged (laptop side won conflicts), PR #1's preflight merged in, `cases/wmn-data.json` committed, repo-relative paths, manifest fail-loud.
2. With No's go-ahead, merge PR #2. Then close probe-lab PR #1 as superseded.
3. **After the merge**, apply the `manual-source-audit.yml` unpin directly on `main`: replace the hardcoded `ref: e555ba2d0295f464ea30f87aa5e0b35a08adc7c0` with the `probe_ref` input defaulting to `staging` (per the nightly brief §3 / Task 5). Copilot can push workflow files (the GitHub App cannot). Verify the file on `main` afterwards.

Acceptance: PR #2 merged; PR #1 closed; workflow file on `main` no longer contains `e555ba2`.

### Package C — Secrets for the GitHub nightly

1. No re-enters `STAGING_PROBE_KEY` and `RESEND_API_KEY` as GitHub Actions secrets on `MantCib3/probe-lab` (via secure entry — never pasted in chat or files). The laptop's DPAPI values cannot be copied; if the values are lost, new ones must be created (Render dashboard / Resend) — report that rather than guessing.
2. Confirm the secret names the workflow will read (match the workflow in Package D).

Acceptance: both secrets exist in probe-lab; the workflow can read them (proven by a `workflow_dispatch` dry run in Package D).

### Package D — Scheduled GitHub nightly workflow

Per the GitHub-nightly brief §3D (read it — this is a summary, not a replacement):

- `10:04 UTC` daily + `workflow_dispatch`; `ubuntu-latest`, Node 24, 6h timeout.
- Checks out probe-lab + probe@staging; Task 5 preflight first (fail hard on parity mismatch).
- Cross-run state in a dedicated `nightly-state` branch in probe-lab: the workflow seeds `artifacts/` from it at the start and commits back at the end if changed. **Bootstrap the branch once from the laptop's current `artifacts/` before the first scheduled run.** Concurrency guard so two runs can't race the state push. If the state seed fails, fail the run — never silently run with empty state.
- First run is a `workflow_dispatch` dry run with No watching; the laptop nightly stays live until the GitHub one completes a full weekly cycle.

Acceptance: dry run completes a full cycle (or reports its failure honestly); state branch seeded and updated by the run; laptop nightly untouched.

## §3 Sequencing

A first (small, closes the thread) → B any time after No reviews PR #2 → C before D → D's first scheduled run only after C and the state-branch bootstrap. The falsification run is independent — do not disturb it, and do not start other heavy probing against its 12 sources while it is live.

## §4 Not in this set

- **Billing** — excluded by No. No pricing, credit, subscription, Stripe, or Zyte work.
- No staging→main merge. No Task 6 (rule loop), no miner wiring, no gate wiring, no changes to the falsification run's pins.
- Deploy safety (healthCheckPath, rollback step — needs `RENDER_API_KEY`) and the probe-staging uncommitted batch (Package F) are the following set, not this one.
- Still in the queue for a later set: the Hacker News catalog follow-up (explicit `"positiveMissingStatus": "not_found"` on the HN entry — fixes the Task 1 regression where absent HN users read `unknown`).

## §5 Acceptance criteria (whole set)

- Audit changes merged to staging and Render-verified.
- PR #2 merged, PR #1 closed, workflow unpin applied and verified on `main`.
- Both secrets in place; workflow dry run completes; state branch working.
- Laptop nightly still running throughout; nothing in this set touches billing or staging→main.
