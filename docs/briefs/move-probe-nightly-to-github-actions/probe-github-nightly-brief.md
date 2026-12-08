# Brief: Move the PROBE nightly to GitHub Actions (and the decisions that come first)

**For:** Copilot (hands-on implementation, on the laptop)
**From:** Muse (review / verification) via No
**Date:** 1 Dec 2026
**Goal:** The PROBE accuracy nightly currently runs only on No's Windows laptop via Task Scheduler. Move it to a scheduled GitHub Actions workflow so results no longer depend on the laptop being on, and resolve the open architectural decisions that shape the move. The laptop nightly stays live until the GitHub one is proven.

## 0. How to work (rules — read first)

- **No merges without No's explicit go-ahead in his own words.** Opening PRs is fine when this brief says so; merging is always No's call. Same for any push that changes a shared branch.
- **Verify remote state before every push / PR:** `git ls-remote https://github.com/MantCib3/probe` and check the base commit matches what you expect. Bases move.
- **Verify every edit landed.** Hand-edits and patches have silently failed to land multiple times in this repo. After every edit, grep the file or run the affected test — never assume.
- **Git Bash: use forward slashes** (`C:/dev/probe/...`). Backslashes get mangled.
- **MantCib3/probe-staging is a separate, stale repo. The staging branch lives inside MantCib3/probe.** Never confuse them. The staging branch is the target of all PRs below.
- **Never set PROBE_TEST_ALLOW_PRIVATE_HOSTS outside tests.** It weakens the SSRF guard.
- **Workflow files (`.github/workflows/`):** the GitHub App cannot push these; you (Copilot, with direct git access on the laptop) can. Use a local checkout for workflow changes.
- **Workspace: open `C:\dev\probe` itself as the VS Code workspace root.** It contains both checkouts (`random-new` for probe, `source-accuracy-lab` for the lab) plus `probe-staging`. Run git commands inside the relevant checkout, not at `C:\dev\probe` itself — it is not a repo.
- Keep the laptop nightly running until the GitHub nightly has completed a full weekly cycle successfully. Parallel run, then cut over — never a blind switch.

## 1. Current state (verified 1 Dec 2026)

- Product repo: MantCib3/probe (public). main = `4d85456`; staging = `9f90b00` (PR #6 review-sync endpoint + PR #7 reviewStore wiring merged 1 Dec; Render verified deployed `9f90b00`, classifier `57da4e42`).
- Lab repo: MantCib3/probe-lab (private). GitHub main = `2fe4cbf` (17 Nov) — **stale** vs the laptop copy, which has the review-sync step and other code GitHub lacks.
- Laptop: LAPTOP-RQBTHOGM. Lab at `C:\dev\probe\source-accuracy-lab`. Probe checkout at `C:\dev\probe\random-new` (branch staging, `9f90b00`). Stale checkout `C:\dev\probe\probe-staging` (local-only commit `a63b385`, NOT on GitHub) still holds an unexamined uncommitted batch — see §3F.
- Nightly: Windows Task Scheduler ("PROBE nightly tests"), 10:04 UTC, runs `probe-lab/nightly.ps1` → `node src/run-all.js`. `nightly.ps1` now sets `$env:PROBE_REPO = 'C:\dev\probe\random-new'` (line 8).
- Last run (manual, 02:48 AEST 1 Dec, commit `9f90b00`): **SUCCEEDED** — all steps completed, incl. review-sync, collect-candidates, full-campaign, hosted-staging-sample, blocker-census, canary-report, report-upload, alert email. First accuracy report: **97.94% accuracy (decided rows only), 85.52% coverage, 272 automatic sources, 0 request errors.** Evidence ageing: newest reviewed row 3 Nov, max age 46.3 days. Alerts: [critical] Alura false-found on 3 negative controls; [high] Prose stopped deciding (502, 2 runs).
- Open PRs (the merge hold's condition was met when the report landed; merging is No's decision):
  - probe **#4** — Tasks 2+4: SSRF guard in scan path + hermetic DNS test. Branch `p0-ssrf-guard`, head `2c02f76`.
  - probe **#5** — Task 1: honour `expectedStatus` / flip `positiveMissingStatus` default. Branch `p0-expected-status`, head `91b7a51`.
  - probe-lab **#1** — Task 5: nightly pre-flight pull + parity check. Branch `task5-nightly-preflight`. **Note: the workflow change (`.github/workflows/manual-source-audit.yml` — unpin hardcoded ref `e555ba2` → `probe_ref` input defaulting to `staging`) is NOT in the PR; apply it by hand.**
  - Checked 1 Dec 10:58: all three merge cleanly onto staging `9f90b00`. Re-check before merging. Caveat: #4 and #5 overlap in `lib/probe-engine.js` and `test/reviewed-hn.test.js` (disjoint hunks) — merge one, re-check the other, and re-run `test/reviewed-hn.test.js` after the second lands.
- Secrets: `STAGING_PROBE_KEY` and `RESEND_API_KEY` are DPAPI-encrypted on the laptop (readable only by user `matta` on that machine). `RENDER_API_KEY` does not exist; `RENDER_SERVICE_ID` / `RENDER_STAGING_SERVICE_ID` do not exist. The `/lab` password is separate from all of these.
- Ground truth: `cases/ground-truth.json` and `cases/candidates.json` live only on the laptop. Known positives come from a frozen WhatsMyName snapshot (`../../random-new/wmn-data.json`); the WMN dataset was archived 9 Nov 2026. Review queue: 475 pending, 19 disagreements. Review UI: https://probe-staging.onrender.com/lab/review (lab password).
- Deploy: Render auto-deploys on push regardless of check status. `render.yaml` has no `healthCheckPath`; no automated rollback; post-deploy verify only observes ~25 min. Staging is on the Render free plan.
- Branch protection: confirmed ON by No in GitHub Settings 30 Nov; exact rules not recorded.
- Test state on staging `9f90b00`: full suite 302 tests, 298 pass, 2 fail (DNS-guard test — fixed by PR #4; one page-metadata-rules test), 2 skips.
- Measurement honesty (background — do not fix silently, see §4): 97.94% is accuracy among decided rows only; end-to-end positive detection was 60.87% (Sept). The release gate (`applyReleaseGate`) is never called from campaigns; calibration is measurement-only; holdout `verifyWithPlaywright()` is defined but never called.

## 2. Decisions for No (make these before or during the work — Copilot must not decide them alone; if No hasn't answered one, ask him, don't guess)

1. **Merge order for #4, #5, probe-lab #1.** Recommendation: **#4, then #5 (re-run `reviewed-hn.test.js`), then probe-lab #1.** #4 first because it fixes a test that currently fails on base.
2. **Lab repo shape:** keep the lab in separate probe-lab, or fold it into MantCib3/probe? Recommendation: **keep separate — this one is close to decisive, because probe is public and probe-lab is private.** The lab holds ground-truth data (real usernames in `cases/`, the WMN snapshot, review-queue data) that must not become public, and folding the lab in would either publish that data or force probe itself private. The cost of staying separate is real but small and one-off: the workflow checks out both repos and pins the probe ref. What would change this: if probe ever went private, folding in would become the right call.
3. **Staging → main drift:** staging is ~10,189 lines ahead of main. Recommendation: **do not attempt the staging→main merge in this piece of work — the billing / paid infrastructure in staging is unfinished and unproven, and merging now would ship that to production.** Merge main into staging regularly to stop the drift growing, and schedule the staging→main merge as its own project, after the billing code has been reviewed for security, functionality and usefulness.
4. **Secrets:** create GitHub Actions secrets for `STAGING_PROBE_KEY` and `RESEND_API_KEY` (values re-entered by No); create `RENDER_API_KEY` (read-only first; write access only if the rollback step needs it). No supplies values via secure entry — never paste secrets into chat or files.
5. **Data homes:** commit `cases/` and the WMN snapshot into private probe-lab; run artifacts to GitHub Actions artifacts + the existing database upload. Recommendation as stated.
6. **Cutover rule:** GitHub nightly runs in parallel with the laptop nightly for one full weekly cycle (including a weekly full campaign) before the Task Scheduler job is retired. Recommendation as stated.

## 3. Work packages (in order)

### A. Merge the held PRs (only on No's go-ahead, in the decided order)

- Merge #4, re-check #5 still merges clean, merge #5, re-run `test/reviewed-hn.test.js`, then merge probe-lab #1.
- Apply the `manual-source-audit.yml` unpin by hand (local checkout or GitHub UI): replace the hardcoded `e555ba2` ref with a `probe_ref` input defaulting to `staging`.
- Verify after each merge: staging tip via `git ls-remote`, Render deployed the new commit (https://probe-staging.onrender.com/version.json), full test suite status.

### B. Sync the lab to GitHub

- Bring probe-lab on GitHub up to the laptop copy (review-sync step in `run-all.js`, `src/review-sync.js`, and everything else the laptop has that GitHub lacks). Reconcile — diff first, don't blindly overwrite.
- Replace laptop-relative paths (`../probe-staging`, `../random-new`, `../../random-new/wmn-data.json`) with configuration (`PROBE_REPO` env / `config/lab.json`) so the lab runs on a runner.
- Commit `cases/` and the WMN snapshot into probe-lab (private repo).

### C. Secrets

- Create the GitHub Actions secrets from §2.4. Verify each one is readable by the workflow (a canary step that checks presence without printing values).
- Do not commit any secret, token, or DPAPI blob to any repo.

### D. The scheduled workflow

- New or extended workflow in probe-lab: `schedule` trigger for 10:04 UTC daily (matching the current nightly), plus `workflow_dispatch` for manual runs.
- Steps: check out probe-lab; check out MantCib3/probe@staging (as the probe repo, via `PROBE_REPO`); `npm ci` in both; run the Task 5 preflight (pull + parity check — fail before any tier runs on mismatch, warn only if the health endpoint is unreachable); then `run-all.js`; then upload artifacts (`summary.json`, per-step logs, report JSON) as GitHub Actions artifacts; the existing report-upload / alert steps keep working as-is.
- Runner: `ubuntu-latest`, Node 24 (`setup-node`). Set the job timeout to 6h (the weekly full run + census can take ~3h; the nightly budget is 210 min). Watch Actions minutes: the weekly full run is multi-hour.
- Keep the workflow's behaviour identical to the laptop nightly's step order: regression suites → review-sync → collect-candidates → full-campaign / nightly-observe → hosted-staging-sample → blocker-census → review-plan / robots-watch → canary-report → report-upload → alert.

### Cross-run state (gap found 1 Dec during Package B — the brief didn't cover this)

A fresh runner has an empty `artifacts/` (gitignored), but the nightly reads state from previous runs. The state inventory:
- `schedule-state.json` — gates the weekly full campaign. Without it, every run counts as "due" (full campaign nightly).
- `blocker-census/history.json` — the hysteresis streaks.
- Past `full-source-test/` campaign reports (~3 MB each; the canary compares three) and `canary/` history.
- `robots/latest.json` and the header-ab manifest. Without the manifest, the hosted-staging-sample step is silently skipped.

**Decision: the state lives in a dedicated `nightly-state` branch in probe-lab.** The workflow checks it out at the start of each run and seeds `artifacts/` from it, then commits `artifacts/` back to the branch at the end (only if changed). This needs zero lab code changes — the lab keeps reading/writing `artifacts/` exactly as on the laptop. Why not Actions cache (best-effort, can be evicted) or artifacts (retention-capped, storage-metered)? The state branch is durable, versioned, inspectable in the repo UI, and has no expiry. Postgres is the right long-term home for the small structured state, but it needs code changes — deferred, not part of this move.
- **Bootstrap:** before the first scheduled GitHub run, seed the `nightly-state` branch once from the laptop's current `artifacts/` (copy the state files, commit, push). Otherwise the first GitHub run does a full campaign, resets hysteresis, and skips the sample.
- **Concurrency:** the workflow must have a concurrency guard (one nightly at a time) so two runs can't race the state push.
- **Failure mode:** if the state seed fails at the start of a run, fail the run — do not silently run with empty state (it would trigger a full campaign and reset hysteresis).
- **Growth:** reports add ~3 MB/week (~150 MB/year) to the state branch. Acceptable; squash/rotate the branch yearly if it grows.
- **Manifest:** identify what produces the header-ab manifest. If it's generated from the probe checkout each run, it regenerates in CI and needs no state. If it's carried over, it goes in the state branch. Either way, make the hosted-staging-sample skip loud (warn/fail), not silent — a missing manifest must not silently degrade the nightly.

### E. Deploy safety (Task 3 remainder)

- Add `healthCheckPath: /version.json` to `render.yaml` and `render.staging.yaml` (endpoint verified live, returns commit / catalog / classifier hashes).
- Add the rollback step to `.github/workflows/post-deploy.yml` (checkout `fetch-depth: 0`; on verify failure POST to the Render deploy API with the previous commit; job stays red after rollback). Needs `RENDER_API_KEY` + `RENDER_SERVICE_ID` / `RENDER_STAGING_SERVICE_ID`.
- Confirm what branch protection actually enforces, and record it; if CI becomes the gate, require the test job.

### F. The remaining probe-staging uncommitted batch

- Examine what's still only in `C:\dev\probe\probe-staging` (local-only `a63b385`): staging-runtime-parity tool + test, `run-header-ab.js` / `run-hosted-baseline.js` changes, `STAGING.md`, `render.staging.yaml`, `test/lab-view.test.js`, `public/`. Move what's load-bearing into a PR or record a deliberate decision to discard it. Do not leave load-bearing code living only in that checkout.

## 4. Not in this brief (follow-ons — do not start)

- Task 6 autonomous rule loop (marker-proposal wiring).
- Username-retrieval miner wiring (`holdout-miner.js` cheapest fix) and the falsification run (design exists, not approved to run).
- Wiring the release gate into campaigns / honest-headline changes (needs No's decision on what "good" means first).
- Staging → main merge (its own project).

## 5. Acceptance criteria

- The GitHub workflow completes a full nightly end-to-end and produces a real accuracy report in the database + email, with the same steps as the laptop run.
- A full weekly cycle runs on GitHub (including a weekly full campaign) with no laptop involvement.
- The laptop Task Scheduler job is retired only after the above, by No's explicit decision.
- Every merge above is verified post-merge (staging tip, Render deployed commit, suite status).
- No secret is committed anywhere; no workflow change is left unapplied.
