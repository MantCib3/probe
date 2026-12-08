# Brief: honour `positiveMissingStatus` in the classifier's `expectedStatus` branch

**For:** Copilot (hands-on implementation)
**From:** Muse (review / verification)
**Date:** 1 Dec 2026
**Repo:** `MantCib3/probe`, branch `fix/hn-gitlab-positive-missing` (local only, on top of `9e8dfed`)
**Scope:** one small change in `lib/classifier.js` + tests. The catalog fix is already committed; do not re-do it.

## §0 Working rules

- **No merges without No's go-ahead in his own words.** Open a PR; do not merge it.
- **No has now authorised this classifier change** (1 Dec 2026) — this brief supersedes the previous brief's "classifier change would be needed, outside the brief's scope" limitation.
- Workspace is `C:\dev\probe` itself. Work in `C:\dev\probe\random-new`. Git Bash, forward slashes only.
- Verify every edit landed (re-read the file after editing; do not assume).
- Do not touch any other classifier logic, any other catalog entry, or the nightly/lab repos.
- Never set `PROBE_TEST_ALLOW_PRIVATE_HOSTS` outside tests.

## §1 Why this is needed (what the first fix proved)

The catalog fix (two lines, commit `9e8dfed`, "Restore absent-user decisions for Hacker News and GitLab") is correct and committed, but the 58-pair re-probe on a fresh checkout returned **all 58 still `unknown`**. The verification worked as designed — it caught a wrong assumption in the first brief.

Muse has since read `lib/classifier.js` on staging `9385bf8` and confirmed the cause. The main `classify()` function has **two** missing-positive-message paths, and only one of them reads `positiveMissingStatus`:

- **Plain 200 path** (in the `sc === 200` block): when the positive marker is missing from a complete body, it consults the field —
  ```js
  const missingStatus = site.positiveMissingStatus === 'not_found' ? 'not_found' : 'unknown';
  return makeClassifiedResult(base, missingStatus,
    [missingStatus === 'unknown' ? 'site_positive_message_missing' : 'site_positive_message'],
    missingStatus === 'unknown' ? 0.3 : 0.9);
  ```
- **`expectedStatus` branch** (the `if (expectedStatus && sc === expectedStatus)` block, around line 311): when the positive marker is missing, it hardcodes the answer —
  ```js
  if (site.positiveMsg && !positive) {
    return makeClassifiedResult(base, 'unknown',
      [bodyIncomplete ? 'site_positive_message_missing_incomplete_body' : 'site_positive_message_missing'], 0.3);
  }
  ```
  It never reads `positiveMissingStatus`.

Hacker News and GitLab both carry `expectedStatus: 200` and return 200 for absent users, so they take the second branch and never reach the first. That is the whole bug.

## §2 The change

In the `expectedStatus` branch only, replace the hardcoded missing-marker return with the same semantics as the 200 path. Intended replacement for that block (verify it reads correctly in context — locate it by the code, not by line number):

```js
if (site.positiveMsg && !positive) {
  if (bodyIncomplete) {
    return makeClassifiedResult(base, 'unknown', ['site_positive_message_missing_incomplete_body'], 0.3);
  }
  // A missing marker on a complete body is evidence of nothing by default;
  // a site opts back into a confident not_found only by explicitly setting
  // positiveMissingStatus to 'not_found' (mirrors the 200 path below).
  const missingStatus = site.positiveMissingStatus === 'not_found' ? 'not_found' : 'unknown';
  return makeClassifiedResult(base, missingStatus,
    [missingStatus === 'unknown' ? 'site_positive_message_missing' : 'site_positive_message'],
    missingStatus === 'unknown' ? 0.3 : 0.9);
}
```

Notes on the shape of the change:

- The `bodyIncomplete` case keeps returning `unknown` 0.3 with the incomplete-body reason — a partial body must never produce a confident `not_found`, exactly as the 200 path already does.
- The reason code for the confident case is `site_positive_message`, matching the 200 path (not `site_positive_message_missing`).
- **Blast radius is opt-in.** Only a source that explicitly sets `positiveMissingStatus: 'not_found'` changes behaviour. Today that is exactly Hacker News and GitLab (commit `9e8dfed`). Every other source with an expected status keeps returning `unknown` 0.3 exactly as before.
- **Do not touch** the mismatch branch (`sc !== expectedStatus` → unknown), the marker-conflict branch, the `found` branch, or `classifyVerifyResponse` (it hardcodes `positiveMissingStatus: 'unknown'` on its synthetic site by design; it delegates to `classify()` and is unaffected).

## §3 Where it goes

- Continue on the existing local branch `fix/hn-gitlab-positive-missing` (head `9e8dfed`, based on `origin/staging` at `9385bf8`). Do **not** create a new branch. Confirm with `git log --oneline -3` and `git status -sb` that you are on that branch and the tree is clean before editing.
- Commit the classifier change + tests on top of `9e8dfed`, push the branch, open a PR to `staging`. **Do not merge.**

## §4 Tests (required, before the re-probe)

Add cases to `test/expected-status.test.js` (the file from PR #5). Minimum:

1. Site with `expectedStatus` + `positiveMsg` + `positiveMissingStatus: 'not_found'`, response 200, complete body without the marker → **`not_found`, 0.9, reason `site_positive_message`**.
2. Same fixture **without** `positiveMissingStatus` → **`unknown`, 0.3, reason `site_positive_message_missing`** (regression guard for current behaviour).
3. Same fixture with `positiveMissingStatus: 'not_found'` but `bodyIncomplete: true` → **`unknown`, 0.3, reason `site_positive_message_missing_incomplete_body`**.
4. Same fixture with the marker present in the body → **`found`, 0.9** (present-user case still works).

Then run the full suite. Baseline on `9e8dfed` is **321 passed, 1 skipped**; expect that plus the new tests, zero failures. Any new failure stops the PR.

## §5 Verification — re-probe the 58 pairs

Same method as the first verification: fresh clone/checkout of the new commit, `npm ci`, server on a spare port (3739 was used last time — check it is free first), fingerprint check against `/version.json`.

- `catalogSha256` must still be `e4338f384866febdb2246e3b06be9b354f0c69d8434d3a3446345cd18821cebd` (`sites.json` is unchanged by this step).
- `classifierSha256` will be **new** — record it. (It was `303be541…` on the catalog-only verification build; PR #8's net-guard change is why it differs from the AFTER run's `a4c3b31a…`.)
- Probe the 58 HN + GitLab verified pairs from `C:\dev\probe\probe-falsification\artifacts\2026-12-01\verified-pairs.json` (HN 30 + GitLab 28, same pairs, no substitutions).
- Expected: **all 58 decide `not_found`, 0 false-founds, 0 unknowns.** Any pair that does not decide `not_found` stops the PR — report it, do not explain it away.

## §6 Report back

To No (via Muse):

1. The diff (classifier change + tests; the catalog lines are already in `9e8dfed`).
2. The full suite result.
3. The 58-pair re-probe outcome (counts + any pair that did not decide `not_found`).
4. The new `classifierSha256` (and confirmation the catalog SHA is unchanged).
5. The PR link.

Do **not** start wave 2, do not re-probe the other 45 pairs, do not touch the nightly, the lab, or any other repo.

## §7 Consequences (for No, not Copilot)

- Merging this changes the classifier fingerprint, so wave 2 pins to the new build (classifier + catalog SHAs recorded from the verification server).
- If the PR merges before tonight's 20:04 laptop nightly, the nightly runs the fixed code — that is fine; HN and GitLab should decide again in the canary.
