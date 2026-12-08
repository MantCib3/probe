# Engine wiring for tomorrow — exact wording for Copilot

Prepared overnight 7–8 Dec 2026, for No to paste to Copilot tomorrow (8 Dec).
No stopped the engine work until tomorrow. Nothing here is an instruction to Copilot
directly — it is wording for No to hand over when he is ready.

Staging is at `6aca9a0` (PR #17 merged 7 Dec 21:23 AEST).
Checked 8 Dec ~00:50 AEST: no open PRs in MantCib3/probe yet — Copilot has not
opened the integration PR he was asked for at ~00:33.

## The line to paste

> Wire the DiscourseJson and XenForo engines into the search function, with both
> gated OFF by default. Admit DiscourseJson instances to staging only, labelled
> experimental and found-only. Do NOT admit any XenForo instances yet — XenForo
> stays wired but off until its evidence improves. No live requests in this step
> beyond the repo's own mocked tests; open the PR against staging and do not merge.

## Why this answers the "not enough evidence" objection

Copilot is mixing two different steps together:

1. **Wiring the engines into search is just code.** It needs no evidence.
   The engines stay gated off by default, so wiring them in changes no live
   behaviour on its own.
2. **Admitting instances is the step that needs evidence** — and admission
   to staging is not the same bar as admission to production.

The evidence as it stands (Phase 2b/3a, accepted by No 7 Dec 07:36):

- **DiscourseJson — found-only: 8/9 batteries passed** (95% CI 51.75%–99.72%).
  Enough for staging, labelled experimental. A 404 on the `.json` endpoint
  stays `unknown`, never `not_found` — a private profile and a missing
  account cannot be told apart.
- **XenForo — full: 4/6 batteries passed** (95% CI 22.28%–95.67%).
  Thinner, so it waits. Wired in, admitted to nothing.

So tomorrow is: wire them in, admit DiscourseJson to staging, XenForo after.
Real nightly runs on staging then build the evidence, instead of the
evidence having to exist before anything can land.

## Ground rules for the PR (same as the other engine PRs)

- Branch off staging `6aca9a0`. Open the PR against staging, **do not merge**
  — the operator merges.
- No catalogue, billing or public-count changes in this PR unless the wiring
  itself requires one; if it does, say so in the PR body.
- Tests: the repo's own mocked suite, plus the engine-pilot dry run.
  All green, zero network requests. No live B1/B2/C steps in this PR —
  those need the private laptop setup first (see
  `probe-live-test-setup-brief.md`).
- If the code on staging has moved since `6aca9a0`, re-pin to the current
  tip and record what differed (mismatch rule) — do not stop on a stale pin.
- If Copilot has already opened a PR against main instead of staging, do
  not open a second one — review the open one first and retarget if needed.

## Later, if No wants it (not tomorrow's step)

The fixes discussed late on 7 Dec for why the process keeps biting:

- Only count attempts that actually reach a site. A run that crashes
  before the internet should not burn the attempt budget — that is what
  happened in Phase 2b, when the first 650 attempts failed locally and
  the budget was gone before anything was learned.
- Loosen the gates on staging. Staging is for learning; the strict caps
  only need to bite on the live path.
- Fix the one runbook line that says the assistant must not run live
  tests — it is written in No's own docs that live checks are the
  operator's job, which is why Copilot keeps refusing them.
- The private setup (ledger, manifests, controls, capture key) only
  needs doing once and keeping — the setup brief is already written.

None of that blocks tomorrow's one line.

## Sources

- Phase 2b/3a report: `~/workspace/your_files/probe-maigret-phase2b-3a-report.md`
- Live-test setup brief: `~/workspace/your_files/probe-live-test-setup-brief.md`
- Staging tip verified via GitHub 8 Dec ~00:50 AEST: `6aca9a0`, no open PRs.
