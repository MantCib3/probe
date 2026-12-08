# Brief: store the full page body for extraction and enrichment

**For Copilot. Approved by No 3 Dec 2026.**

## Background

The engine currently reads only the first 32 KB of each page. This loses site-specific information that appears later in the page (e.g. Upwork and VSCO missed in the pilot because their marker sits past 32 KB). No wants the full page stored so it can be used for better analysis, extraction, and enrichment.

## Scope: lab/test checks only

**Full-page storage is for explicitly opted-in lab/test checks only.** The privacy notice promises that free profile details are not stored and that terminal paid job content is scrubbed after seven days — customer scans keep exactly that behaviour and are out of scope for this brief. The lab explicitly avoids retaining raw supplier responses. Nothing in this work changes the privacy notice, the retention design, or what customer scans store. The nightly observer calls hosted staging, and the lab is a separate repository from the app, so the storage integration for the nightly lives on a separate lab feature branch (see below).

## What to build

### 1. Fetch and store the full response body

- The engine (free and paid) should fetch and retain the full response body for each opted-in lab/test check, not just the first 32 KB.
- Apply a sensible upper bound (e.g. 1 MB) and a timeout, so a single huge page cannot stall the engine. Record when the body was truncated by the cap.
- Store the full body alongside the existing verdict record (status, verdict, reason codes). Do not change the verdict logic in this work — the classifier still decides from the same signals; the full body is stored for later analysis, not for changing the verdict yet.

### 2. Scope: store for "found" and "unknown" verdicts

- To limit storage volume, store the full body when the verdict is `found` (the profile exists and has data to extract) or `unknown` (the engine could not decide — these are the most valuable for analysis, because the signal that would decide them may sit past 32 KB, as it did for Upwork and VSCO in the pilot). For `not_found` and `blocked`, keep the current behaviour (first 32 KB only, no full-body storage) — those pages carry little worth extracting.
- If this proves too restrictive, the scope can be widened later.

### 3. Storage and retention

- Store the bodies in the lab database (or as files in the lab, whichever fits the existing storage). State the choice in the PR.
- Retain for 30 days (matching the review-queue row staleness), then expire. State the retention rule in the code.

### 4. Extraction (follow-up, not in this brief)

- This brief only stores the bodies. Building extraction/enrichment (bio, avatar, follower counts, etc.) on top of them is a separate piece of work, to be briefed after storage is in place.

## Constraints

- Staging branch `bd25e84` is the base (updated 5 Dec 2026: staging moved from `2d2baf7` when PR #12 real paid path and PR #13 Threads/Wellfound merged). Confirm with `git ls-remote` before starting; stop if staging has moved.
- **Lab/test checks only (see Scope above).** Do not store full bodies for customer scans, do not change the privacy notice or the paid scrubbing rule, and do not retain raw supplier responses outside opted-in lab/test checks.
- **Two branches, reported together.** The engine change lives on a feature branch off staging in the app repo; the nightly storage integration lives on a separate feature branch in the private lab repo. Report both changes. No merges by Copilot; No merges.
- No merges, no changes to `main`, no changes to the verdict/classifier logic, no Render changes.
- Do not store bodies for `not_found` / `blocked` verdicts in this work.
- Respect the existing request settings (timeouts, politeness). Do not hammer a site to fetch a full page.
- If the storage volume or performance impact is larger than expected, report the numbers and stop rather than silently degrading the nightly.

## Deliverable

- The engine change on a feature branch off staging, with a PR against staging (do not merge).
- The nightly storage integration on a separate feature branch in the private lab repo, with a PR against lab `main` (do not merge).
- A report: storage volume per nightly run, performance impact (time per check before/after), and the cap/truncation behaviour.

## Report back

- What was built and where.
- Storage and performance numbers.
- Anything that surprised you.
