# Brief: fix Hacker News + GitLab `positiveMissingStatus` (falsification wave-1 follow-up)

**For:** Copilot (hands-on implementation)
**From:** Muse (review / verification)
**Date:** 1 Dec 2026
**Repo:** `MantCib3/probe`, branch `staging` (base `cfef814`)
**Scope:** two one-line catalog changes in `sites.json`. Nothing else.

## §0 Working rules

- **No merges without No's go-ahead in his own words.** Open a PR; do not merge it.
- Verify bases with `git ls-remote` before branching. Base is `staging` at `cfef814`.
- Workspace is `C:\dev\probe` itself. Work in `C:\dev\probe\random-new` (the probe checkout, branch `staging`). Git Bash, forward slashes only. `C:\dev\probe` is not itself a repo.
- Verify every edit landed (re-read the file after editing; do not assume).
- Do not change any classifier code. Do not add markers. Do not touch any other catalog entry.
- Never set `PROBE_TEST_ALLOW_PRIVATE_HOSTS` outside tests.

## §1 Why this fix (the evidence)

The falsification AFTER run (staging `cfef814`, classifier `a4c3b31a`, 1 Dec 2026) probed 103 verified-absent pairs: **0 false-founds, 45 true negatives, 58 unknowns**. All 58 unknowns were Hacker News (30) and GitLab (28) — both previously true negatives on the BEFORE pin (`9f90b00`).

The raw run lines prove the mechanism. Every HN and GitLab unknown is:

- `probe_verdict: unknown`, `probe_confidence: 0.3`
- `probe_reason: site_positive_message_missing`, `probe_status_code: 200`

And the bodies are fixed, identical on every pair — proven by hash:

- **Hacker News:** body hash `44136fa3…` = SHA-256 of `{}`. The Firebase user API returns `{}` for an absent user (200). A present user returns an object containing `"id":`.
- **GitLab:** body hash `4f53cda1…` = SHA-256 of `[]`. The GitLab users API returns `[]` for an absent user (200). A present user returns an array containing `"id":`.

So both absence signals are real and definitive — but the catalog records neither, so PR #5's flipped default (`positiveMissingStatus` → `unknown` when missing) now abstains on both. This is the Task 1 regression already recorded for Hacker News; GitLab is the same fix class.

## §2 The fix

Current entries on staging `cfef814` (verified by Muse from `sites.json`):

**Hacker News** — `checkMethod: body`, `apiUrl: https://hacker-news.firebaseio.com/v0/user/{}.json?orderBy=%22%24key%22&startAt=%22about%22&endAt=%22id%22`, `positiveMsg: "\"id\":"`, `expectedStatus: 200`, no `positiveMissingStatus`.

**GitLab** — `checkMethod: body`, `apiUrl: https://gitlab.com/api/v4/users?username={}`, `positiveMsg: "\"id\":"`, `expectedStatus: 200`, no `positiveMissingStatus`.

Add to **each** entry, alongside the other fields:

```json
"positiveMissingStatus": "not_found"
```

That is the whole change: two lines in `sites.json`.

Why `not_found` and not a marker: the empty body (`{}` / `[]`) is itself the absence signal for these two APIs. A present user always returns an object/array containing `"id":`, so "positive message missing" can only mean absent here. (Rate-limit / error responses come back on a different status and take the `expectedStatus` mismatch path instead — this change does not touch that.)

## §3 Verification (do all of it before opening the PR)

1. **Live-check the absence signals first, before editing.** Curl each API with a known-absent username from `C:\dev\probe\probe-falsification\artifacts\2026-12-01\verified-pairs.json` and a known-present one:
   - HN Firebase: absent must return `{}` (200); present must contain `"id":`.
   - GitLab users API: absent must return `[]` (200); present must contain `"id":`.
   If either API does not behave as §1 says, **stop and report** — do not edit.
2. **Apply the two edits**, then re-read both entries to confirm they landed.
3. **Run the full probe suite** (`npm test` in the probe checkout). Expect green (known baseline on `cfef814`: 320 pass, 0 fail, 1 skip). Report the actual numbers; any new failure stops the PR.
4. **Re-probe the 58 HN + GitLab verified pairs on the fixed build.** Same method as the AFTER run: fresh clone/checkout of your branch, `npm ci`, server on a spare port, probe the 58 pairs from `verified-pairs.json` (HN 30 + GitLab 28). Expected: **all 58 decide `not_found`, 0 false-founds, 0 unknowns.** If any pair still returns `unknown` or anything else, stop and report.
5. **Record the new catalog SHA** (`catalogSha256` from the fixed build's `/version.json`). Note: the classifier SHA does **not** change (it hashes `server.js` + `lib/**/*.js` only); the catalog SHA does. Wave 2 will pin to the new catalog.

## §4 Branch, PR, report-back

- Branch off `staging` (e.g. `fix/hn-gitlab-positive-missing`), commit, push, open a PR to `staging`. **Do not merge.**
- Report back to No (via Muse):
  1. The diff (should be exactly 2 lines).
  2. The live API check results from step 1.
  3. The full suite result.
  4. The 58-pair re-probe outcome (counts + any pair that did not decide `not_found`).
  5. The new `catalogSha256`.
  6. The PR link.
- Do **not** start wave 2, do not re-probe the other 45 pairs, do not touch the nightly, the lab, or any other repo.

## §5 Consequences (for No, not Copilot)

- Merging this changes staging's catalog, so tonight's 20:04 laptop nightly (if merged before then) will run against the fixed catalog — that is fine, the preflight pulls staging. The nightly's canary should show HN and GitLab deciding again.
- Wave 2 is designed **after** this fix is verified, pinned to the new catalog SHA. The 58 restored pairs are what get the combined decided count from 146 toward the ~189 needed for a survival claim.
