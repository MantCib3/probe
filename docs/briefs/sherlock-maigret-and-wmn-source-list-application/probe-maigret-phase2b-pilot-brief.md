# Maigret engine integration: Phase 2b (fix pass and live pilot)

**Status:** authorized by the operator on 2026-12-06. This brief supersedes the "deferred" status in the Phase 2 request log. Changes no PROBE code, catalog, tests, branch, PR or deployment.

## Kickoff message (paste to the repo-manager Claude)

> Run Phase 2b per `maigret-phase-2b-pilot-brief.md`. First do the offline fix pass (section 1). Then run the live pilot (section 3) within its caps. The operator has explicitly authorized live free-path profile checks against public instances for this pilot; they were deferred in Phase 2 by the executing instance's own judgment, not by operator instruction, and that deferral no longer applies. Log every request to a new persisted request log before sending it. Report what cannot be demonstrated as such. Do not touch the repo, catalog, tests, branches or deployments.

## Operator decisions (2026-12-06)

1. **Battery threshold accepted as written in the v1.0 spec:** at least 5 known positives, of which at least 2 are independently verified. The "5 verified" wording in the earlier brief was an error in that brief, not an operator requirement. Correct the report: remove the "operator's kickoff" attribution and the discrepancy item.
2. **Live pilot approved,** with XenForo added so the full tier is tested alongside the found-only tier.
3. All earlier decisions stand: only automatic sources count; baseline 274; target 226; full and found-only both count after passing battery v1.0, labelled; hash accepted; one-run checks are a separate non-counting tier.

## 1. Offline fix pass (do first)

1. **Ranking tiers.** The tier definitions are live-evidence-only. Re-tier Flarum, Discuz, GitLab, MyBB, Wordpress/Author and phpBB2/Search from T1 to T0.5 (one alive-looking response, no pair). Keep T1 only where a profile-specific signal was actually observed live. Recompute scores and ranks and say what moved.
2. **Mapping strings.** The mapping uses "[paraphrased]" and "[omitted]" placeholders and rewritten sentences shown as quoted upstream text. Restore the exact upstream rule strings from the pinned snapshot (generic forum phrases are not hostnames or usernames). Omit only per-instance URLs and domains. If a specific string overlapped a sampled identifier, keep that one in the private session file and mark the shared copy "string withheld". Label every definition exact or partially withheld consistently.
3. **Threshold wording.** Apply decision 1 in the report, changelog and open-items list.
4. **Request log.** Replace the Phase 2 log's blanket deferral reason with: deferred by the executing instance, now authorized. Keep the zero-request record as history.
5. **Pool honesty.** In the report, state that the 5,344 full-capable pool is dominated by phpBB/Search (weak) and uCoz (off-host redirect), and that XenForo is the strongest full-capable candidate while DiscourseJson and Gitea, the best-evidenced engines, are found-only or status-only.

## 2. Authorization and limits for live work

- Free paths only; no Zyte or paid requests.
- robots.txt read and respected before any other request to a host; no overrides; robots redirects re-checked against the destination's policy and the network guard.
- At least 1 s between requests to a host; at most 35 requests to any one host; at most 1 retry, for network errors only.
- Only public, unauthenticated pages and APIs. No login, no private-account probing, no attempt to bypass blocks, challenges or login walls. If an instance gates lookup behind login, record it as a login wall and hold it.
- No hostnames, usernames or account identifiers in any shared deliverable. Identifiers live only in the private session log.
- Positives must be sourced independently of Maigret, Sherlock and WMN (for example, public member lists or recent-activity pages on the instance that robots allows). A handle taken from a source list is not verified.
- Stop immediately on repeated 429s or blocks from a host and record it.

## 3. Pilot

**Cap: 650 requests total** (separate from the 120-request core, which is not required for the pilot).

**Sample:** 10 random instances of DiscourseJson and 10 random instances of XenForo, drawn from the deduplicated pool. Record the random seed and the full draw in the private log. Replace robots-blocked or dead draws from the same seeded ordering and report how many were replaced.

**Stage 1 (about 150 requests):** for all 20 instances, robots read, liveness, parked/wildcard check (identical-body test against two high-entropy negatives), and a login-wall check for XenForo. Then run round 1 of the battery on up to 5 instances per engine. Review the log before continuing.

**Stage 2:** rounds 2 and 3, at least 1 hour apart, on instances still eligible, with the final positive re-check each round. Use the battery's fixed positives and negative shapes, interleaved.

**Modes:**
- DiscourseJson is tested as found-only: positives must return found, and no negative may return not_found.
- XenForo is tested as full: positives found, all three high-entropy negatives consistently not_found, and login walls returning unknown.

**Stop rules:** stop at 650 requests; stop an engine if fewer than 2 of its 10 instances are eligible after stage 1 and report that as the result; stop any host on repeated 429s or blocks.

## 4. Deliverables

1. Revised report and mapping with section 1 fixes, plus an updated changelog.
2. New persisted request log with every request (timestamp, host class, outcome), never including identifiers in shared copies.
3. Pilot results file: per engine, instances drawn, replaced, eligible, passed; failure reasons by class (robots, dead, parked or wildcard, login wall, fewer than 5 known or 2 verified positives, marker failure); pass rate with an exact confidence interval.
4. Forecast: candidates needed for 226, `ceil(226 / p)` per engine, with the sampling caveats and the capacity implication for nightly re-verification.

## Exit criteria

- Section 1 items are done or listed open with a reason.
- Pilot results exist with n and intervals, or an engine was stopped by a stop rule and that is reported as the finding.
- No repository changes. Request totals are within caps and reconcile with the log.

## After this

Certify the best-performing engine end to end (fixtures, then resolver implementation against that single engine), then widen engine by engine, promoting instances into the 500 as each passes battery v1.0.
