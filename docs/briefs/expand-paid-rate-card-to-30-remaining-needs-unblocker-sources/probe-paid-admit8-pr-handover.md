# Handover: push the admit-8 fix branch and open the PR

**For Copilot. The operator has given the go-ahead to open the PR. No merges by Copilot — the operator merges.**

## What to push

- Branch **`feat/paid-admit8`**, worktree `C:\dev\probe\probe-paid-admit8`, off staging `bd25e84`.
- The 7 source changes are committed (one commit per source + a test commit, 8 total): 7cup (stable ID), Cloudflare (same-host profile card API), CodePen (HTTPS profile template), Kickstarter (HTTPS profile template), Newgrounds (reviewed GET adapter + one validated username label under newgrounds.com), diigo (same-host profile lookup API), Redbubble (same-host shop path, custom target bound to catalog entry).
- **Before pushing, commit the Peerlist classifier change** (implemented in the worktree, currently uncommitted) as its own commit: HTTP 500 is `not_found` only when the JSON has `success: false` and the exact `error.message` "User Not found"; other Peerlist 500s are `unknown`; other sources' `notFoundStatus` behaviour unchanged. Focused regression cases are already added in `test/classifier.test.js`. Run the classifier/billing tests + `npm run check` after committing and record the result.

## Base has moved — re-pin, do not stop

- Staging is now **`a2fcf92`** (PR #14 full-page storage and PR #15 testing templates merged after this branch was cut). Rebase the branch onto `a2fcf92` (or merge staging in) and record exactly what changed. A moved pin is never a reason to stop.
- Note: `lib/classifier.js` is byte-identical between `bd25e84` and `a2fcf92` (verified 6 Dec 2026), so the Template D replay result for the Peerlist change still stands: exactly one intended verdict change (bare Peerlist 500 → `unknown`), replay classifier hash `8dbeb4cfd0797824f5b4cd7c9f4362671d5eb83614c0de0665926faf7153365f`.
- Re-run the verification after the rebase: billing tests + `npm run check` must pass. No Zyte calls, no paid requests, no new capture runs needed for the rebase.

## The PR

- Open against **`staging`** (the probe repo's staging branch — not `main`, not the stale `probe-staging` repo). Title: `feat: admit 7 paid sources + Peerlist classifier fix` (or similar).
- PR description must state: the 7 source changes and what each does; the Peerlist classifier change and its replay result; **fee verification NOT done and NOT waived; platform permission NOT established** — those are the operator's calls and are not resolved by this PR; no rate-card changes beyond the 7; no push of anything else.
- **Do not merge. The operator merges.**

## Not in this PR

- The pilot-proven sources (Avid Community, Beacons, Playstation Network, Udemy, Znanija, peoople — found via Zyte in the 3 Dec pilot) are **not** in this branch and are **not** admitted by this PR. They need a separate admission step (Template C battery + allowlist + the same fee/permission gates). Do not add them here.
- Muck Rack and PyPI are held (inconclusive / economics) and are not in this PR.

## Report back

- The PR number and URL, the branch tip commit, confirmation the base is staging, test results after the rebase, and confirmation that no fee/permission state changed.
