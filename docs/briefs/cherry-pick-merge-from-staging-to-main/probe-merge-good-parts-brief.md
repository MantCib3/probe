# Brief: merge the good parts of staging to main, leaving billing behind

**For Copilot. Draft for No's approval — do not start until No says so.**

## The problem

Staging (`d8726a1`) is ahead of main (`4d85456`) with good work in it — security patches, classifier fixes, review-sync — but it also carries the unfinished billing/paid infrastructure. Merging the whole staging branch to main would put broken billing code into production (the billing review found `reconcile()` throws 403, no rate card, no worker, no refund path). That is why a staging→main merge is banned.

This brief does **not** lift that ban. It merges only the good parts, selectively, and leaves billing on staging.

## Goal

A clean branch off main that contains the good PRs from staging and **no billing code**, ready as a PR to main for No to merge.

## Pins — confirm before starting

- Confirm with `git ls-remote` that main is still `4d85456` and staging is still `d8726a1`. **Stop if either differs** and report it.
- Work in the probe checkout (`C:\dev\probe\random-new`). The lab checkout is not involved.
- Branch off **main**, not staging. Suggested name: `merge/staging-good-parts`.

## What to include (cherry-pick from staging)

Cherry-pick the merge commits for these PRs, in order, onto the branch off main:

| PR | What it is |
|----|-----------|
| #2, #3 | Security patches — static-file allowlist, SSRF DNS guard |
| #4 | SSRF `agent: false` + `publicLookup`, hermetic tests |
| #5 | `expectedStatus` → classifier; `positiveMissingStatus` default flipped to `unknown` |
| #6 | Review-sync endpoint |
| #7 | `reviewStore` wiring |
| #8 | NAT64 blocklist; dead `isSafeUrl` removed |
| #9 | HN/GitLab classifier fix (`expectedStatus` branch consults `positiveMissingStatus`; catalog `positiveMissingStatus: "not_found"` for HN + GitLab) |

Also include the post-merge combination fix `cfef814` **only if** it touches non-billing files (it fixed the PR #5 + PR #4 combination). If it touches billing files, leave it out and say so.

Resolve the exact merge-commit SHAs from the staging branch on the laptop — do not guess them.

## What to exclude — no billing code in this branch

Billing lives in its own files and must **not** appear in the branch. Verify none of these are present after the cherry-picks:

- `lib/billing/` (whole directory: `config.js`, `zyte.js`, `zyte-stats.js`, `store.js`, `db.js`, `stripe.js`, `acceptance.js`, `allocation-posting.js`, `supplier-acceptance.js`, `supplier-trial.js`, `usage-allocation.js`)
- `lib/routes/billing.js`
- `lib/source-benchmark.js` (Package F manifest — it validates paid eligibility and references billing)
- `migrations/billing/` (whole directory)
- `scripts/billing-*.js`, `scripts/zyte-stats-import.js`, `scripts/zyte-stats-import.ps1`
- `test/billing-*.test.js`
- `BILLING_SETUP.md`
- The billing wiring in `server.js` (the `createBillingHandler` require and the `/api/staging-billing-*` endpoint list) — this branch's `server.js` must not include them.

Check with a file listing and a grep for `billing` / `zyte` across the branch. Any hit outside an obvious non-billing context must be explained or removed.

## How to handle conflicts

- If a cherry-pick lands cleanly, take it as-is.
- If a cherry-pick conflicts **because of billing code** (e.g. the PR touched `server.js` where billing is wired, or touched a file billing also touches), resolve it by keeping the non-billing change and dropping the billing part. Say which PRs needed this and what was dropped.
- If a cherry-pick conflicts for any other reason, **stop and report it** — do not force it or rewrite the change. List the conflicting PR and the files involved.
- Do not modify the good PRs' behaviour to make them fit. The branch must be those PRs, faithfully, on main.

## Verification (before reporting done)

1. `git log --oneline` on the branch shows it based on main `4d85456` plus the cherry-picked PRs, nothing else.
2. No billing files present (file listing + grep, as above).
3. Full test suite passes with no new failures. Known baseline at staging `9f90b00` was 302 tests / 299 pass / 1 known DNS fail — the branch must match that or better, with any new failure explained.
4. `sites.json` in the branch carries the PR #9 catalog change (HN + GitLab `positiveMissingStatus: "not_found"`).
5. No changes to staging, no changes to main directly, no merge performed.

## Deliverable

- A branch in `MantCib3/probe` (off main) and a **PR targeting main**, with a description that lists exactly which PRs are included, that billing is excluded and stays on staging, and any conflicts encountered and how they were resolved.
- **Do not merge.** No merges the PR himself.

## Report back

- Branch name and PR number.
- Which PRs cherry-picked cleanly, which needed conflict resolution (and what was dropped), and any that could not be cherry-picked.
- Confirmation that no billing files are present (with the check you ran).
- Test results.
- Anything that surprised you — especially any good PR that turns out to depend on billing code.

## Constraints

- Staging pin `d8726a1` only as the **source** of the cherry-picks. No changes to staging.
- No merges, no pushes to main, no Render changes. The PR is the end of this job.
- Do not run this during the 20:04 nightly window — the PR can wait until after.
- The staging→main ban on the **whole** branch still stands. This job is the selective exception, and only for the PRs listed above.
