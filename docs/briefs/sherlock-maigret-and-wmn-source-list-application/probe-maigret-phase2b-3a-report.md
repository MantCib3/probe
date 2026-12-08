# Maigret engine integration investigation

## Snapshot and approval record

The initial brief pinned `cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`, which did not match the refreshed snapshot used: SHA-256 `a3b1f0a0a5e0003f8b5f8e5741a0abdc013912007cccedf8000d8fc08ee7ebfd`, upstream commit `4ed975e5db7d7f5ef2cad3930280a44df956f48f`. The operator accepted the refreshed snapshot in the Phase 2 kickoff message dated 2026-12-06 and directed that the brief be re-pinned; no old-hash re-run was made. It contains 16,656 sites, 36 engine definitions, 13,084 engine-tagged records, 483 disabled records, and 12,601 enabled records. **Every count and finding in this report applies to the accepted refreshed snapshot.**

## Executive summary

The operator has set the count baseline to 274 automatic sources, excluding 44 manual entries. The minimum target is 500 (226 additional); the stretch goal is up to about 950 (676 additional), subject to batch results and later pruning. Full and found-only instances count after passing battery v1.0 and are publicly labelled by mode. A one-run admission check is a separate, non-counting tier. Held, robots-blocked, parked/wildcard, unsafe, or under-seeded instances do not count.

The refreshed snapshot has 12,601 enabled engine records. That is a raw upper bound, not a forecast. Offline URL-host dedupe yields 12,583 parseable distinct hosts, partitioned by rule-shape potential into 5,326 full-capable candidates and 7,257 found-only candidates; no candidate has been promoted to the countable production tier. Phase 2b's first 650 attempt entries failed locally before HTTP and consumed the single 650-attempt cap the operator approved. The later 650 pre-HTTP entries and 396 HTTP requests are logged, but authorization for attempts after that first failure cannot be confirmed. Phase 3a corrected the DiscourseJson found-only mapping and completed the follow-up batteries: 8/9 DiscourseJson cases and 4/6 XenForo cases passed all three rounds.

The 5,344 full-capable records (5,326 distinct hosts) are not uniformly promising: phpBB/Search contributes 1,329 records despite a weak live marker result, and uCoz contributes 597 after an off-host redirect. XenForo is the strongest full-capable candidate (1,395 enabled records), conditional on public member lookup and login-wall detection. DiscourseJson has the strongest paired evidence and an 8/9 found-only battery result, but private-profile behavior remains undocumented; Gitea has paired status evidence but lacks verified account identity, so it is status-only.

The pilot denominators remain small and selection-sensitive. DiscourseJson passed 8/9 screening-eligible batteries (exact 95% interval 51.75%-99.72%) and yielded 8/13 across candidate selections including replacements (31.58%-86.14%); XenForo passed 4/6 (22.28%-95.67%) and yielded 4/17 including replacements (6.81%-49.90%). The screening-inclusive point estimates imply 368 and 961 candidate selections, respectively, for 226 admissions; the corresponding full-pool point projections are about 757/1,230 for DiscourseJson and 328/1,395 for XenForo. These are not calibrated forecasts. Re-verification is planned as a rotating weekly light-check slice and a monthly full battery; at the minimum 226-source target, this implies roughly 32 light checks and 8 full batteries nightly (about 265-280 requests before canaries, retries, or extra controls, assuming four light-check requests and 18 battery requests plus up to two robots/liveness requests per full battery). For 950 sources, the corresponding average is about 1,113-1,176 requests nightly. These are workload estimates, not demonstrated capacity; Phase 3b must verify the sharding system. The raw pools must not be described as “reachable on paper.”

The prior investigation used 99 requests, its fix-pass recheck used 18, and two earlier aborted attempts have no recoverable request counts. The former 105-request cap cannot be demonstrated across all attempts; this is disclosed as a possible breach, not excused. Phase 2 made zero live requests. Phase 2b records 1,696 attempt entries: 1,300 local pre-HTTP failures and 396 HTTP requests. Only the first 650-attempt cap is confirmed as operator-approved; authorization for the remaining entries cannot be confirmed. Phase 3a recorded 199 request entries (198 reached HTTP; one robots read remained unresolved before transport). Counting the separate preflight runner failure conservatively, 200 of 300 attempts were used. All 12 hosts receiving non-robots requests had a recorded robots policy, maximum host load was 27, same-host spacing was at least 3.584 seconds, and successive battery rounds were at least one hour apart. No Phase 3a rate limit was observed. No PROBE code, catalog, tests, branch, PR, or deployment changed; no Zyte or paid path was used.

## Snapshot context and scope

- Maigret source: `soxoj/maigret` commit `4ed975e5db7d7f5ef2cad3930280a44df956f48f`.
- Local dataset SHA-256: `a3b1f0a0a5e0003f8b5f8e5741a0abdc013912007cccedf8000d8fc08ee7ebfd`.
- The brief’s expected hash (`cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`) did not match; the operator accepted the refreshed hash in the Phase 2 kickoff message dated 2026-12-06. Re-pin the brief to the accepted hash in the record above.
- Refreshed snapshot: 16,656 sites, 36 engine definitions, 13,084 engine-tagged records, 483 disabled engine records, and 12,601 enabled engine-site records. The brief’s 16,668 / 869 figures do not describe this snapshot.
- One engine, `engine404message`, has a definition but zero site records and therefore no enabled instances.
- PROBE staging pin and remote staging tip both resolved to `a2fcf92828973748c364612469aa9bb532574557`. The count baseline is 274 automatic entries; 44 manual entries bring the active catalog total to 318 but do not count toward 500.
- Sherlock local data matched upstream byte-for-byte. Local WMN data differed from upstream; count alone did not establish which was newer. These sources informed context only; neither was imported.
- No source usernames, hostnames, or identifying sample details are included here. The detailed local run log remains separate.
- The checkout and available local history contain no copies of plan v1.3 or v1.4. The v1.0 battery itself states it derives from plan v1.4 and records plan hash `d4b960349523e6b370a2e9f78cf8cb341a1ef6c89af507199a5f72270ccc2f3b`; the actual v1.3-to-v1.4 plan differences cannot be demonstrated from available files.

## Current PROBE compatibility

This is the principal integration gap: PROBE loads a static `sites.json` array and executes flattened checks. It does not have a Maigret engine registry or resolve `{urlMain}` / `{urlSubpath}` templates. The runtime selects `site.url` or `apiUrl || checkUrl || url`, and current checks are deliberately narrower than arbitrary Maigret definitions.

Supported building blocks include status checks, one positive and one error message, username-bound positive identity markers, bounded GET/HEAD/POST request adapters, static safe headers/body templates, and JSON predicates. Current constraints that affect integration:

- A 200 response is treated as found for status-only checks; `expectedStatus` mismatches abstain and `notFoundStatus` can express an explicit absence status.
- Message checks do not support Maigret’s arbitrary `errors` maps or lists of alternative markers. A failed positive marker is not automatically proof of absence.
- PROBE blocks 401/403/429 before body classification. Maigret `ignore403` cannot be applied globally; any exception would need narrow engine-specific review and tests.
- Redirects are capped, re-enter SSRF checks, and must retain identity for a found result. External redirects are not proof that the requested username exists.
- Response classification is bounded to 32 KiB. DNS/private-address guards must remain in force for initial URLs and redirects.
- API-oriented engines may map cleanly after flattening, but only through the supported, validated request adapter. No imported engine should execute source-defined code or unrestricted request templates.

Detailed per-engine definitions, counts, PROBE mappings, evidence links, and quality notes are in the [Maigret engine capability mapping](./maigret-engine-mapping.md).

## Enabled-volume overview

| Engine | Enabled instances | Initial read |
|---|---:|---|
| Discourse | 2,135 | Conditional: missing and private can be conflated |
| XenForo | 1,395 | Conditional: member lookup must be public; scope 403 behavior |
| phpBB/Search | 1,329 | High volume, but sampled marker behavior was unreliable |
| DiscourseJson | 1,230 | 3/3 sampled pairs separated; exact two-sided 95% lower bound about 29% |
| Gitea | 717 | Status pairs separated; independent verification incomplete |
| uCoz | 597 | Marker/regex complexity; external redirect observed |
| Flarum | 579 | JSON-style marker; one alive-looking response, no pair |
| MediaWikiJson | 556 | Structured JSON-text markers; one redirect, no pair |
| Discuz | 522 | Theme/profile variants and marker alternatives |
| GitLab | 497 | Positive profile marker; found-only unless a sound absence signal is added |

Counts are inherited from Maigret’s current dataset, not estimates of sites that are reachable, policy-compliant, safe to query, or proven to work with PROBE. The full count table, including all 36 definitions and disabled counts, is in the mapping.

## Deduplicated pool and per-site overrides

The analysis lowercases and strips a trailing dot from each parseable `urlMain` hostname. Of 12,601 enabled records, 12,584 have a `urlMain` host occurrence; these reduce to **12,583 distinct hosts** (one same-engine duplicate). Seventeen enabled records lack a parseable `urlMain` and cannot be deduplicated by host.

| Candidate capability from static rule shape | Enabled records | Distinct hosts | Interpretation |
|---|---:|---:|---|
| Full-capable candidate rules | 5,344 | 5,326 | Explicit profile/absence or final-URL rules are present, sometimes conditional on public access or future extensions |
| Found-only-capable rules | 7,257 | 7,257 | No safe, identity-bound `not_found` signal is established in the current rule |
| Total with host | 12,601 | 12,583 | Upper bounds only; no instance is admitted by these counts |

For this partition, full-capable rule shapes are XenForo (public member lookup only), phpBB/Search, phpBB, phpBB2/Search, uCoz, Flarum, the four MediaWikiJson variants, Discuz, Vanilla, Wordpress/Author, engineRedirect, and the descriptively labelled MOBA search engine. Discourse and DiscourseJson are found-only until private-account behavior is safely resolved. The other status-only or positive-only rules are found-only. These labels describe potential verdict scope, not a battery pass, safe path, or forecast. The engine host sets have no cross-engine overlap in this snapshot: Discourse and DiscourseJson overlap on 0 hosts; the four MediaWikiJson variants have 0 pairwise overlaps and 811 hosts in their union.

Enabled records overriding a field in the engine's inherited `site` object were counted only when a site-level field differed from the engine default; per-site `urlMain`/`urlSubpath` are instance inputs, not overrides:

| Engine | Enabled records with changed inherited fields |
|---|---:|
| Discourse | 1 |
| XenForo | 6 |
| phpBB/Search | 1 |
| DiscourseJson | 1 |
| uCoz | 2 |
| vBulletin | 3 |
| Mastodon | 14 |
| **Total** | **28** |

The future schema should retain these as a validated, allowlisted `overrides` object with provenance. Do not silently flatten or exclude them; hold any record whose override field or value is unsupported by the certified engine template.

## Account identity and namespace collisions

The pinned Maigret rules for these nine engines do not, by themselves, establish that every HTTP 200 is a user account. The checked-out repository and the pinned snapshot contain no platform-route documentation proving a specific non-user path returns 200. Therefore no concrete 200 collision can be claimed from offline evidence; the paths below are the source-rule shapes and namespace risks to cover with reserved-name filtering or exact identity predicates.

| Engine | Maigret request shape | Collision/identity concern | Required gate |
|---|---|---|---|
| Gitea | `/{username}` | Single-segment namespace may represent an organization or other route, not a user | Exact API/user-type and requested-handle match; never accept status alone |
| GitLab | `/{username}` | User/group namespace overlap; the rule has a page marker but no observed group-vs-user separation | Require an exact user-profile identity marker and exclude group result types |
| bbPress | `/users/{username}/` | Status-only response does not prove a user object | Match a user-specific ID/slug in the response |
| BuddyPress | `/members/{username}/` | Status-only response may be a shell or directory route | Match an exact user ID/slug, not page status |
| NodeBB | `/user/{username}` | Status-only response does not prove a user record | Require an exact profile identity or user API object |
| Chevereto | `/{username}` | Username root slug can map to non-profile content | Require an exact uploader/user object and handle |
| Mastodon | `/api/v1/accounts/lookup?acct={username}` | API status alone does not assert that returned `acct` equals the requested handle | Parse the account object and compare normalized `acct` and stable ID |
| PeerTube | `/api/v1/accounts/{username}` | API status alone does not assert returned user identity | Parse the user object and compare exact name/ID |
| Lemmy | `/api/v3/user?username={username}` | API status alone does not assert a matching person | Parse the returned user/person object and compare exact name |

For generic one-segment or namespace routes, candidate reserved classes include organization/group names, discovery pages, staff-only pages, sign-in and registration routes, and API/documentation routes. These are **prefilter candidates**, not documented 200 responses. The future admission test should classify them as `unknown` unless the response proves the exact requested user identity; preserve only the entries demonstrated by a reviewed platform source. Any other non-user 200 routes remain open until documented or safely tested.

## Live sample and quality assessment

The prior persisted fresh run records 99 requests: 22 robots reads, 30 top-five claimed/control checks, 10 separate independent-verification fetches, 30 single-instance probes across other engines, and 7 redirect/follow-up requests (22+30+10+30+7=99). The earlier fix-pass recheck records 18 further attempts: 6 robots requests with no response, 6 repeat robots reads (4 HTTP 200, 2 HTTP 404), and 6 claimed-page rereads. Total persisted prior activity is 117 requests.

Verification accounting does not reconcile one-to-one: top-five result flags show 11 independently verified claims (Discourse 3, XenForo 3, phpBB/Search 1, DiscourseJson 3, Gitea 1), while the request ledger itemizes 10 separate verification fetches. The persisted log does not identify a shared fetch or other basis for the extra verified flag; the discrepancy cannot be resolved from available evidence.

Two earlier aborted runner attempts have no recoverable request log in available session files or shell history. Their exact request counts are unknown, so the earlier 105-request cap **cannot be demonstrated and may have been breached**. Do not infer a maximum for those attempts. Phase 2 made zero requests; [its persisted request log](./phase-2-request-log.json) records that no live work was performed.

### Selection bias and robots evidence

The prior top-five result of 15/15 alive is conditional: robots-skipped candidates were replaced, so it is not a random sample of all candidate instances. The 9 skipped candidates were XenForo 3, phpBB/Search 3, DiscourseJson 1, and Gitea 2. Six skips were disallowed paths and three were robots external redirects. The replacement sample still contained 3 distinct instances per top-five engine.

The persisted ledger has 22 robots reads across 22 hosts (17 returned 200, 3 returned 404, 2 returned 301). Among the 52 distinct host-bearing candidate/result records, 22 map to an explicit robots request; 30 do not. Nine skipped records have robots outcomes (six disallowed and three external redirects). There is no explicit cached-decision field, so cached coverage is not documented and cannot be inferred. The 30 unlinked decisions are undocumented; robots compliance cannot be demonstrated for those probes. No disallowance was overridden in the recorded top-five paths.

### Phase 2 and Phase 2b live-work status

Phase 2 made zero requests. For Phase 2b, the operator approved one total 650-attempt cap for public, unauthenticated, free-path checks. The first 650 attempt entries failed locally: 225 used a nonexistent address-guard method and 425 hit invalid-address validation, so the confirmed cap was exhausted before HTTP. The later 650 pre-HTTP entries and 396 HTTP requests are persisted, but the available approval record does not confirm authorization for attempts after the first failure. No Zyte, paid requests, login, or private-account probes were used. A loopback fixture reproduced the second runner failure. The runner was then corrected to support both Node lookup callback shapes, pin the guarded public address at connect time, and fail fast on an exhausted log.

The later 396 HTTP requests completed Stage 1 and XenForo rounds 2 and 3. They are distinct from the 1,696 total attempt entries: 1,300 entries failed locally before HTTP, and 396 HTTP requests were sent. The 396 requests produced 394 HTTP status responses and two network errors. Statuses were 228 HTTP 200, 53 HTTP 404, 53 HTTP 301, 15 HTTP 302, 42 HTTP 303, two HTTP 403, and one HTTP 429. No host had repeated 429/blocked responses; the per-host ceiling was 35 and the minimum same-host spacing was 1 second. The two 403s and the one 429 were each isolated to one response per host.

| Request purpose | Attempts |
|---|---:|
| Robots reads, including destination-policy reads after redirects | 49 |
| Liveness | 38 |
| Parked/wildcard high-entropy negatives | 56 |
| Independent positive-source pages | 37 |
| Positive profile verification | 59 |
| Battery round 1 (33 positive-purpose, 36 negative-purpose, 12 edge, 16 final-positive HTTP attempts) | 97 |
| Battery round 2 (15 positive-purpose, 12 negative-purpose, 7 final-positive HTTP attempts) | 34 |
| Battery round 3 (8 positive-purpose, 12 negative-purpose, 6 final-positive HTTP attempts) | 26 |
| **Total** | **396** |

The purpose totals reconcile exactly to the persisted log. The 1,696 attempt entries comprise the approved first 650 local failures, a further 650 local failures, and 396 HTTP requests; authorization for the latter 1,046 attempts cannot be confirmed. The separate 120-request core was not run. The two unlogged attempts from the earlier investigation remain unrecoverable, so the former 105-request cap still cannot be demonstrated across all prior work.

| Engine / mode | Seeded candidates (initial + replacements) | Replacements | Terminal screened classes | Screening eligible | Battery tested | Passed |
|---|---:|---|---|---:|---:|---:|
| DiscourseJson / found-only | 13 (10 + 3) | 3 robots-blocked lookup paths | 10 alive; 0 dead, parked/wildcard, redirected, or blocked | 10 | 9 full batteries; 1 not reached | 8 full-battery passes |
| XenForo / full | 17 (10 + 7) | 5 robots-blocked lookup paths; 2 robots-unavailable | 9 alive; 1 parked/wildcard; 0 dead or redirected | 6 | 6 full batteries | 4 full-battery passes |

DiscourseJson's five Phase 2b round-one instances all had found positives. Their `.json` 404 negatives map to `unknown` under found-only because private and missing profiles cannot be distinguished. The five Phase 2b cases plus four newly tested cases passed round 1 (9/9); 27 negative 404 outcomes map to `unknown`. Round 2 passed 8/9: one known positive returned 404/`unknown`, failing the positive requirement. Round 3 passed 9/9. Overall, 8/9 completed batteries passed. A tenth eligible instance was not tested because its robots read remained unresolved; its host was held and not retried. The battery uses five distinct positives across rounds as 2+2+1, with the first positive repeated for the final check in each round.

XenForo's original sample had three instances below the five-known/two-verified-positive threshold and one parked/wildcard instance. Six instances were eligible; all six now have a round-one result, five continued through rounds 2 and 3, and four passed the full battery. One failed on an `unknown` negative in round 1. Another had a positive classified `not_found` in round 2 and a blocked final-positive recheck in round 3 of the prior Phase 2b run. The new Phase 3a XenForo instance passed all three rounds. No login wall was observed, which does not prove that other instances permit public lookup. No private-account case was probed.

The false-negative investigation used eight of its 30 allowed attempts. The target was not independently verified in the prior screen. The original member search and its case variant both returned a matching profile link, while the direct profile page returned 404; the other tested username forms did not match, and no rate limit was observed. Because the original form already matched, case sensitivity is not demonstrated as the cause. The cause was not established within the cap.

| Engine / mode | Screening-eligible pass rate | Exact two-sided 95% Clopper-Pearson interval | Candidates for 226 after screening | Screening-inclusive yield | Exact two-sided 95% Clopper-Pearson interval | Candidate selections for 226 | Full-pool point projection (interval) |
|---|---:|---:|---:|---:|---:|---:|---:|
| DiscourseJson / found-only | 8/9 = 88.9% | 51.75%-99.72% | 255 | 8/13 = 61.5% | 31.58%-86.14% | 368 | 757/1,230 (388-1,060) |
| XenForo / full | 4/6 = 66.7% | 22.28%-95.67% | 339 | 4/17 = 23.5% | 6.81%-49.90% | 961 | 328/1,395 (95-696) |

The screening-eligible forecast conditions on passing the initial screen; the screening-inclusive yield counts every seeded draw, including replacements. Both remain smoke-test estimates from small, selection-sensitive samples, not calibrated forecasts. Pool projections use distinct enabled hosts and assume the observed yield generalizes to the entire pool. No instance is admitted to the production count by this pilot. Under the weekly-light/monthly-full sharding plan, the 226-source workload estimate remains about 265-280 requests nightly before canaries, retries, or extra controls; production egress and actual capacity remain unverified.

The minimum spacing from one completed battery round to the next start was 3,600.002 seconds for DiscourseJson and 3,600.012 seconds for XenForo, satisfying the v1.0 one-hour requirement. The Phase 3a request log reconciles 199 request entries (198 reached HTTP and one robots read remained pending before transport). Including the separate preflight runner failure conservatively, 200 of 300 attempts were used; it had no request target. The unresolved robots host was not contacted again. Maximum load was 27 requests per host, and same-host spacing was at least 3.584 seconds. The earlier unlogged attempts remain separate from this persisted pilot accounting.

## Top-five instance classes

The prior top-five sample consists of 3 distinct, robots-allowed instances per engine after skipped candidates were replaced. All 15 were classified alive **conditional on selection and robots allowance**. No prior sample was classified dead, parked/wildcard, redirected off-host, or blocked. The Phase 2 parked/wildcard check was not run, so all 15 states remain undetermined.

| Engine | Distinct instances | Alive | Dead | Parked/wildcard observed (unresolved) | Redirected | Blocked |
|---|---:|---:|---:|---:|---:|---:|
| Discourse | 3 | 3 | 0 | 0 (3 unresolved) | 0 | 0 |
| XenForo | 3 | 3 | 0 | 0 (3 unresolved) | 0 | 0 |
| phpBB/Search | 3 | 3 | 0 | 0 (3 unresolved) | 0 | 0 |
| DiscourseJson | 3 | 3 | 0 | 0 (3 unresolved) | 0 | 0 |
| Gitea | 3 | 3 | 0 | 0 (3 unresolved) | 0 | 0 |

XenForo had same-host 303 handling during the sample; all three resolved instances ended classified alive, not redirected. The classes above count terminal sample outcomes, not intermediate redirect responses.

### Five largest engines

| Engine | Distinct sample and independent verification | Result | Revised assessment |
|---|---|---|---|
| Discourse | 3 distinct claimed/control pairs; 3 claims independently verified | Original sample showed 200/404 and marker separation. Fresh claimed-page rereads found the combined missing/private marker on 0/3. No private account was sampled. | Found-only until missing/private is safely classified as unknown |
| XenForo | 3 distinct claimed/control pairs; 3 claims independently verified | Phase 2b/3a combined pilot passed full mode on 4/6 screening-eligible instances (exact 95% interval 22.28%-95.67%); 4/17 inclusive yield (6.81%-49.90%). One round-one case failed on an `unknown` negative; another had a positive miss and later 429 in the prior pilot. No login wall was observed. | Conditional full; admission must confirm public lookup and pass the battery |
| phpBB/Search | 3 distinct claimed profiles; 1 independently verified | Marker matched 2/3. The independently verified claim failed the markers; the other two claims are unverified, not controls. | Weak; marker failure must not imply absence |
| DiscourseJson | 3 distinct claimed/control pairs; 3 claims independently verified; 10 screened instances | All 3 historical pairs separated by 200/404. Under corrected found-only semantics, 9/9 tested cases passed round 1 and 8/9 passed the full battery (exact 95% interval 51.75%-99.72%); 8/13 inclusive yield (31.58%-86.14%). One eligible instance was not reached due to an unresolved robots read. | Found-only; a 404 on the `.json` endpoint is `unknown`, not a safe `not_found` signal |
| Gitea | 3 distinct claimed/control pairs; 1 claim independently verified | All 3 pairs separated by 200/404; two independent API verifications were disallowed by robots.txt. | Status-pair evidence only; not enough to claim identity for arbitrary 200 responses |

### Discourse private-account boundary

The Discourse HTML rule's absence text combines “doesn't exist” with “is private”; that outcome cannot safely mean `not_found` and must map to `unknown`. Discourse's [API documentation](https://docs.discourse.org/#tag/Users/operation/getUser) describes `GET /u/{username}.json` as retrieving a user and lists a 200 response. Discourse's [profile-privacy setting text](https://github.com/discourse/discourse/blob/main/config/locales/server.en.yml#L3017) says `hide_user_profiles_from_public` disables user cards and profiles for anonymous users. The API documentation does **not** specify whether the JSON endpoint returns 404 for such a hidden profile; no documentation found makes 404 a safe absence verdict. Phase 2b's 15 negative 404s therefore reclassify as `unknown`, not `not_found`. No private-account case was probed. Under the operator's rule, **both Discourse and DiscourseJson remain found-only** unless privacy behavior is documented sufficiently to distinguish a private profile from a missing account.

### Other engine probes

For the other 31 definitions, 30 single-instance requests were made; `engine404message` had no enabled claimed-profile candidate. The 30 terminal outcomes were 19 alive-looking, 3 redirected, 6 blocked, and 2 dead. Parked status was undetermined for every one. Each engine except `engine404message` therefore has only one unverified reachability sample, not a claimed/control classifier test.

The exact skipped-candidate counts and robots outcomes are listed in the selection-bias section above. No robots disallowance was overridden. Do not interpret a blocked response, redirect, or robots exclusion as account absence.

### Ranked implementation priorities

The evidence-weighted groups are Discourse, XenForo, DiscourseJson; Gitea; phpBB/Search; Flarum, Discuz, GitLab; then MediaWikiJson, PeerTube, Mastodon, and uCoz. Discourse retains rank 1 because its 2,135 enabled records combine with three historically separated, independently verified pairs; this is a volume-and-paired-evidence investigation priority, not a volume-only or full-mode endorsement. Its missing/private ambiguity limits it to found-only. Phase 3a adds 4/6 full-mode passes for XenForo and 8/9 found-only passes for DiscourseJson; these small per-instance battery samples are displayed separately from the ranking's historical evidence-tier scores and do not admit instances. The remaining 24 engines have lower scores because their live evidence is single-instance, status-only, blocked, redirected, or absent.

### Full 36-engine implementation ranking

**Formula:** priority score = enabled instance count * live-evidence tier. T4 = three distinct claimed/control pairs separated and all claims independently verified; T3 = three separated pairs with one verified claim; T1 = three claimed-profile checks where profile-specific markers were observed but did not consistently match; T0.5 = one alive-looking response without a live profile-specific signal, status-only/generic/redirect-only reachability; T0.25 = blocked/dead/blocked-looking or off-host-redirect evidence; T0 = no sample. Tiers exclude static rule-shape and measure the original persisted engine-level evidence; Phase 3a battery outcomes are reported alongside them but do not change this fixed score formula. Scores order implementation investigation and are not admission probabilities or forecasts.

| Rank | Engine | Enabled | Live observation | Sample (instances; verified claims) | Rule-shape | Evidence tier | Score | Reason |
|---:|---|---:|---|---|---|---:|---:|---|
| 1 | Discourse | 2,135 | 3 historical pairs; 200/404; no private case | 3; 3 | Conditional: private and missing are conflated; found-only | T4 | 8540 | Rank reflects both volume and three historically separated, independently verified pairs. The missing/private ambiguity limits it to found-only; this is investigation priority, not full-mode endorsement. |
| 2 | XenForo | 1,395 | 3 historical pairs; Phase 2b/3a full batteries 4/6 | 3; 3 | Conditional: public lookup, login-wall detection and scoped 403 handling required | T4 | 5580 | Exact pilot interval 22.28%-95.67%; one round-one negative was unknown and one prior case had a positive miss and later 429. The historical score is not a guarantee. |
| 3 | DiscourseJson | 1,230 | 3 historical pairs; Phase 3a found-only full batteries 8/9 | 3; 3 | Status-only API rule; found-only | T4 | 4920 | Exact conditional interval 51.75%-99.72%; one eligible instance was not reached, and one positive returned unknown in round 2. A 404 remains unsafe as `not_found`. |
| 4 | Gitea | 717 | 3 alive; 200/404 pairs | 3; 1 | Status-only; exact user identity still needs instance proof | T3 | 2151 | Pairs separated, but two independent API verifications were robots-disallowed. |
| 5 | phpBB/Search | 1,329 | 3 alive; all 200 | 3; 1 | Weak: marker miss on the verified claim; errors must map to unknown | T1 | 1329 | Highest remaining volume, but only 2/3 markers matched and the independently verified claim failed the markers. |
| 6 | Flarum | 579 | 1 alive-looking | 1; 0 | Profile and missing markers are plausible; no pair validation | T0.5 | 289.5 | One alive-looking response; no live profile-specific signal or control pair was recorded. |
| 7 | MediaWikiJson | 556 | 1 redirected | 1; 0 | JSON identity/absence markers are plausible; no pair validation | T0.5 | 278 | Specific JSON-text positive/absence markers; sample redirected and had no control pair. |
| 8 | Discuz | 522 | 1 alive-looking | 1; 0 | OR-list of profile selectors required | T0.5 | 261 | One alive-looking response; no live profile-specific signal or control pair was recorded. |
| 9 | GitLab | 497 | 1 alive-looking | 1; 0 | Positive profile marker only; found-only | T0.5 | 248.5 | One alive-looking response; its rule marker was not validated live and no control pair was tested. |
| 10 | PeerTube | 400 | 1 alive-looking | 1; 0 | Status-only; require exact user identity from API | T0.5 | 200 | Status-only API rule, no identity predicate or pair. |
| 11 | Mastodon | 374 | 1 alive-looking | 1; 0 | Status-only; require exact account identity from API | T0.5 | 187 | Status-only API rule; no pair. |
| 12 | uCoz | 597 | 1 redirected off-host | 1; 0 | Weak: guest wall, alternatives, and username preflight need explicit semantics | T0.25 | 149.25 | Multiple markers, guest gates, and username format need explicit handling; redirect is not account evidence. |
| 13 | bbPress | 246 | 1 alive-looking | 1; 0 | Status-only; require account-specific identity evidence | T0.5 | 123 | Status-only 200; no identity or absence distinction. |
| 14 | SMF | 227 | 1 alive-looking | 1; 0 | Generic platform marker and guest-hidden errors; found-only until identity signal | T0.5 | 113.5 | Absence text is specific, but guest-hidden and 403 cases need unknown semantics. |
| 15 | MediaWikiJson/w | 211 | 1 redirected | 1; 0 | JSON identity/absence markers are plausible; no pair validation | T0.5 | 105.5 | Same structured rule; one redirected sample, no pair. |
| 16 | Misskey | 382 | 1 blocked-looking | 1; 0 | POST shape maps; status does not establish identity | T0.25 | 95.5 | POST shape is supported, but the HTTP 200 response looked blocked; no account evidence. |
| 17 | Invision | 176 | 1 same-host redirect; alive-looking | 1; 0 | Username-bound positive marker; found-only | T0.5 | 88 | Username-bearing response could be identity-bound; no negative signal or pair. |
| 18 | MyBB | 139 | 1 alive-looking | 1; 0 | Username-bound positive marker; found-only | T0.5 | 69.5 | One alive-looking response; no live profile-specific signal or control pair was recorded. |
| 19 | DLE | 242 | 1 blocked-looking | 1; 0 | Status-only; no identity signal | T0.25 | 60.5 | HTTP 200 looked blocked; no identity evidence. |
| 20 | NodeBB | 75 | 1 alive-looking | 1; 0 | Status-only; require account-specific identity evidence | T0.5 | 37.5 | Status-only 200; no identity or absence distinction. |
| 21 | BuddyPress | 73 | 1 alive-looking | 1; 0 | Status-only; require account-specific identity evidence | T0.5 | 36.5 | Status-only 200; no identity or absence distinction. |
| 22 | Lemmy | 142 | 1 dead / HTTP 502 | 1; 0 | Status-only; require exact user object and handle | T0.25 | 35.5 | Only sample was unavailable; classifier quality remains unmeasured. |
| 23 | vBulletin | 70 | 1 alive-looking | 1; 0 | Absence/error rules exist; no positive identity marker | T0.5 | 35 | Localized absence strings exist; no positive/negative pair and error cases are untested. |
| 24 | phpBB | 65 | 1 alive-looking | 1; 0 | Login-wall text must be unknown, never positive | T0.5 | 32.5 | Login-wall text can be mistaken for presence; no wall/control test. |
| 25 | MediaWiki | 93 | 1 dead / HTTP 500 | 1; 0 | Positive page-shell markers are not identity-specific | T0.25 | 23.25 | Missing-user string is specific, but the only sample yielded no useful classification. |
| 26 | MediaWikiJson/wiki | 29 | 1 alive-looking | 1; 0 | JSON identity/absence markers are plausible; no pair validation | T0.5 | 14.5 | Same structured rule; one same-host redirect, no pair. |
| 27 | engine404 | 18 | 1 alive-looking | 1; 0 | Status-only; reachability is not identity | T0.5 | 9 | Status-only 200 proves reachability, not account existence. |
| 28 | MOBA search | 17 | 1 alive-looking | 1; 0 | Exact result identity required; similar results cannot count | T0.5 | 8.5 | Search may return similar users; exact-result identity is not proven. |
| 29 | Chevereto | 20 | 1 blocked-looking | 1; 0 | Status-only; require account-specific identity evidence | T0.25 | 5 | HTTP 200 looked blocked; no identity evidence. |
| 30 | Vanilla | 20 | 1 blocked-looking | 1; 0 | Profile-shell marker needs identity and soft-404 validation | T0.25 | 5 | HTTP 200 did not validate its page-shell markers. |
| 31 | MediaWikiJson/mediawiki | 15 | 1 blocked | 1; 0 | JSON identity/absence markers are plausible; no pair validation | T0.25 | 3.75 | Specific rule shape, but the only sample was 403-blocked. |
| 32 | Wordpress/Author | 4 | 1 alive-looking | 1; 0 | Author-path and absence markers are plausible; no pair validation | T0.5 | 2 | One alive-looking response; no live profile-specific signal or control pair was recorded. |
| 33 | phpBB2/Search | 2 | 1 alive-looking | 1; 0 | Search result and no-results markers are plausible; no pair validation | T0.5 | 1 | One alive-looking response; no live profile-specific signal or control pair was recorded. |
| 34 | engineRedirect | 3 | 1 blocked | 1; 0 | Final response-URL comparison required | T0.25 | 0.75 | Requires final-response-URL comparison, not supported as a generic verdict. |
| 35 | engine404get | 1 | 1 alive-looking after same-host 301 | 1; 0 | Status-only; redirect does not establish identity | T0.5 | 0.5 | Status-only and unpaired; redirect is not identity evidence. |
| 36 | engine404message | 0 | Not sampled | 0; 0 | Negative token only; no positive identity rule or instances | T0 | 0 | No enabled instances or live evidence. |

The six one-instance rows Flarum, Discuz, GitLab, MyBB, Wordpress/Author, and phpBB2/Search move from T1 to T0.5 because their live samples did not record a profile-specific signal. Their score reductions move MediaWikiJson from #9 to #7, Discuz from #7 to #8, GitLab from #8 to #9, and MyBB from #13 to #18; Flarum remains #6, Wordpress/Author #32, and phpBB2/Search #33. The formula ranks Gitea above the single-instance MediaWikiJson variants because its paired status evidence receives T3, while those variants have T0.5 or lower. uCoz ranks below PeerTube and Mastodon because its only sample redirected off-host and receives T0.25, despite its larger enabled count. MediaWikiJson ranks above PeerTube and Mastodon because its larger enabled count outweighs the shared T0.5 tier; the redirect remains a quality limitation, not evidence of account absence. The 36-row table sums to 12,601 enabled records. The 15/15 top-five alive observation remains conditional on robots-allowed candidate selection; see the robots audit above.

## Integration design

### Network guard and connect-time IP pinning

The current PROBE HTTP path supplies `publicLookup` as the Node request `lookup` callback and disables connection pooling (`agent: false`); each redirect re-enters the request guard, and IP literals are checked before opening a socket. This makes address validation part of connection setup rather than a separate preflight DNS lookup. The engine resolver must preserve that path. For a stronger explicit invariant, capture the vetted address chosen by `publicLookup`, bind the socket to that exact address, and verify the connected `remoteAddress` matches; preserve the original host for TLS SNI and the HTTP Host header. Re-resolve and re-pin on every redirect. No robots-fetch implementation was found in the checked-out code; any future robots client must use the same guarded, pinned transport, and robots redirects must be rechecked under the destination's policy. This is a design requirement only; no code was changed.

### Battery v1.0 per-instance path

One-run liveness/claimed-control checks remain a separate, non-counting tier. To count, an instance must pass all three free-path battery runs at least one hour apart, scheduled across three nightly cycles if necessary. Keep the same fixed positives/negatives and interleave requests; run 2+2+1 positive checks across the three rounds, include the required final positive re-check in each round, and run all three high-entropy negative shapes in every round. Source positive evidence independently of Maigret, Sherlock, and WMN; use current reviewed controls or a live check that confirms the exact account. A claimed handle from a source list alone is not verified. Fewer than five usable positives means hold/separate-tier, not a pass.

Full mode requires every negative to be consistently `not_found`; found-only mode requires all negatives to return the same non-`found` kind (such as `unknown`), with none returning `not_found`. Both modes require every positive and final re-check to be `found`, plus the source-derived soft-404/200-for-everything fixture, blocked and redirect checks, and robots permission. Found-only status is exposed in the public count breakdown.

**Battery threshold (v1.0 spec):** use at least five known positives per instance, including at least two independently verified positives. The 2 verified positives are included within the 5, not additional. No battery spec amendment is required for this threshold.

### Change surface and concrete resolution step

No repository files were changed in Phase 2. A scoped implementation under the resolved count policy would touch or add:

- Add `engine-templates.json` for a reviewed, finite set of declarative engine rules and `engine-sites.json` for individually approved `{engineRef, domain, urlSubpath}` instances and provenance. Do not vendor unreviewed upstream code or fetch rules at runtime.
- Add `lib/engine-resolver.js` with `resolveEngineReference(engineRef, instance, username)`. It validates the allowlisted engine ID and domain, applies only the engine’s approved URL template and placeholders, then returns an ordinary concrete PROBE check (`url`, `apiUrl`, `checkMethod`, supported markers/request adapter, and provenance).
- Change `lib/config.js` to validate and load those two files, reject disabled/unknown fields and invalid domains, and expose only normalized instances.
- Change `lib/probe-engine.js`: call the resolver in `probe(site, username, ...)` before `doRequest`; pass the concrete check through the existing request and classifier path. Every redirect must continue through the existing network guard and identity check.
- Change `lib/classifier.js` only for approved extensions: array-valued alternatives, engine-scoped ambiguous-absence/login-wall/error semantics, `response_url`, and any narrowly reviewed 403 policy. Do not reinterpret a global 403.
- `source-request-adapter.js` can remain unchanged for the existing GET/HEAD/POST and bounded username-body templates; change it only if the approved declarative fields cannot be represented by its current allowlist.
- Update `BACKEND_SOURCE_ADAPTERS.md` with the engine-reference schema, supported substitutions, and unsupported behaviors.
- Change `scripts/sync-counts.js` and `test/source-count.test.js` to add only individually battery-passing automatic instances to the 274 baseline; exclude the 44 manual entries and all raw candidates. Display full vs. found-only. The generated public-count surface is `index.html`, `script.js`, `script.min.js`, `package.json`, `llms.txt`, `roadmap.html`, `blog/index.html`, and `blog/maintaining-a-source-catalog.html`.
- Add `test/engine-resolver.test.js` for valid domain/subpath expansion, unknown IDs/fields, malformed URLs, and template injection rejection; `test/engine-classifier.test.js` for OR markers, login-wall/private ambiguity, and every new reason code; and `test/engine-battery.test.js` for each battery fixture and the three-run evidence record.
- Add `test/engine-admission.test.js` for robots/liveness/parked/wildcard/pair outcomes and full-vs-found-only eligibility. Add sanitized source-derived `test/fixtures/engine-soft-404.html` and `test/fixtures/engine-identical-200.html`.
- Extend `test/probe-ssrf.test.js` for private DNS answers and private redirect targets; `test/redirect-classification.test.js` for identity loss and response-URL checks; `test/source-request-adapter.test.js` for any new approved request fields; and `test/classifier.test.js` for blocked/private/login/ambiguous outcomes.
- Extend `test/source-count.test.js` only if the separate engine-tier count or the existing public count changes.

The battery document is `docs/testing/battery-v1.md`; it must not be edited in this investigation. No executable battery script was found in this checkout, so its future path/owner must be named before the operator approves a versioned change.

`resolveEngineReference(engineRef, instance, username)` converts a reviewed engine reference plus a domain and optional validated subpath to one concrete check. The hook is `lib/probe-engine.js:probe`, before the request enters `doRequest`. Existing outcomes/reasons include `found` (`site_status_code_200`, `site_positive_message`, `adapter_json_positive`), `not_found` (`http_404`, `site_error_message`, `adapter_json_negative`), `blocked` (`blocked_http_403`, `blocked_http_429`, `redirect_bot_challenge`), and `unknown` (`site_positive_message_missing`, `site_expected_status_missing`, `adapter_json_inconclusive`, `redirect_auth_login`, `redirect_profile_identity_lost`). Proposed extension reasons, not current classifier behavior, are `engine_login_wall`, `engine_private_or_missing_ambiguous`, `engine_error_map`, and `engine_response_url_mismatch`. Status-only 200 currently yields `found`; engine admission must reject 200-for-everything rules rather than trust that default.

### Required extensions and engine counts

The counts below refer to the current **10** definitions marked “needs a small extension” in the mapping. Categories overlap.

| Extension | Engines | Count |
|---|---|---:|
| OR-lists for profile/absence message markers | Discourse, XenForo, phpBB/Search, uCoz, Discuz, SMF, vBulletin, phpBB | 8 |
| Convert Maigret `errors` map entries (flood control, bans, outage, guest restrictions) to `unknown` | phpBB/Search, phpBB, vBulletin, SMF | 4 |
| Explicit login-wall / guest-private markers return `unknown` | XenForo, uCoz, phpBB | 3 |
| Narrow engine-scoped `ignore403` policy; default remains `blocked` | XenForo, SMF | 2 |
| Treat Discourse “missing or private” as ambiguous `unknown` (found-only until then) | Discourse | 1 |
| Compare final response URL as the requested check’s verdict (`response_url`) | engineRedirect | 1 |
| Search endpoint with exact-result identity; never accept similar results (`similarSearch`) | MOBA search | 1 |
| Map uCoz username regex semantics to a supported preflight rule | uCoz | 1 |

OR-lists and `errors` conversion have the broadest reuse. XenForo has no Maigret `errors` map; its specific issue is login-wall presence strings, alternative markers, and scoped 403 handling.

### Two-level admission bar

**Engine level — certify each declarative template revision with fixtures.** Test positive identity, true absence, the source-derived sanitized soft-404 body served as HTTP 200 for every handle, and the separate 200-for-everything fixture. Also test 401/403/429/5xx, identity-losing and identity-preserving redirects, 32 KiB marker bounds, and engine-specific login/private/error cases. XenForo/phpBB/uCoz login walls and Discourse missing/private responses must not become `found` or `not_found` incorrectly. A fixture pass certifies only that template revision; it does not admit any domain. Record rule/spec/script/fixture hashes and rerun the regression suite after rule changes.

**Instance level — all countable candidates pass battery v1.0.** First admission checks robots permission, liveness, parked/wildcard response behavior, and whether at least five known positives, including at least two independently verified positives, and safe controls exist. A one-run check, a robots-blocked path, an untestable account, or an instance with fewer than five known or fewer than two verified positives stays held/separate-tier and does not count. Eligible instances then run the same fixed, interleaved positive/negative controls in three rounds at least one hour apart, scheduled across nightly cycles when useful. Every round ends with a positive re-check; use the source-derived soft-404 and 200-for-everything fixtures as well as blocked/redirect checks.

For **full** mode, each of the three high-entropy negatives must consistently return `not_found`. For **found-only** mode, all negative controls must consistently return `unknown` across rounds; no negative may return `found` or `not_found`, and positives must still return `found`. Both modes count only after the battery passes and the public record is labelled with its mode. The threshold is the v1.0 spec as written: at least five known positives, of which at least two are independently verified.

### Retirement and re-verification

Rotate a light-check shard each night so each admitted instance is checked about weekly: robots permission, liveness, one known positive, and a newly generated high-entropy negative. Compare identity markers and response fingerprints to detect dead, parked, wildcard, or changed pages. Schedule each instance's full battery about monthly, spreading its three rounds across nights while retaining the one-hour minimum. Keep one canary per egress path; on a free-path canary pass, three consecutive wrong control verdicts may create an operator demotion proposal. A failed path canary discounts that night, while blocked, observation-error, or needs-seeding outcomes pause the counter. Revalidate stale positives independently before counting a miss. Do not auto-edit the catalog.

At 226 admitted instances, this schedule averages about 32 light checks and 8 full batteries nightly; 950 instances average about 136 light checks and 32 full batteries nightly. Assuming four requests for each light check and 18 profile requests plus up to two robots/liveness requests for each full battery, the workload is about 265-280 and 1,113-1,176 requests per night, respectively, before canaries, retries, or extra controls. These are planning estimates, not measured capacity. Do not extrapolate to all 12,601 raw candidates as if they were admitted. This investigation used local egress only; production egress remains unverified.

### Security for engine-supplied domains

Treat every engine-supplied domain, path, and response as untrusted, at least as strictly as bespoke catalog entries. Require normalized HTTP(S) domains; reject private, loopback, link-local, reserved, and non-routable addresses at DNS resolution and on every redirect. Keep the existing redirect hop cap and identity-retention rule. Do not follow robots redirects blindly; re-check the destination’s robots policy and SSRF guard. Never use 200 alone to admit a wildcard or parked domain: compare claimed and high-entropy control responses and require identity evidence. Treat response bodies as hostile text, never execute or render them, and preserve the existing response-size cap and blocked-status handling.

### Operator decisions and remaining open evidence

**Resolved decisions (operator, Phase 2 kickoff dated 2026-12-06):**

- Re-pin the brief to the accepted Maigret SHA-256 and upstream commit in the snapshot section; do not rerun against the old hash.
- Count each individually admitted **automatic** engine-backed instance. Baseline: 274 automatic sources; gap: 226. The 44 manual entries do not count. Engine definitions and raw candidates never count.
- Full and found-only instances both count after passing battery v1.0, with a public full/found-only breakdown. The user confirmed found-only is acceptable in the main count. One-run instances remain in a separate non-counting tier.
- Held instances—including robots-blocked, unsafe, parked/wildcard, or under-seeded instances—do not count.

**Later operator target (Phase 3a, 2026-12-06):** the 500-source minimum remains, with a stretch objective of up to about 950 admitted engine-backed sources (676 above the current baseline), subject to batch evidence and later pruning. Do not treat 950 as a guaranteed quota or infer admission from the raw pool.

**Open evidence and reconciliation items:**

- The battery file identifies plan v1.4 and gives its SHA-256, but neither v1.3 nor v1.4 plan text is present in the checkout or available local history. Their actual differences cannot be demonstrated.
- The persisted top-five record has 11 verified-claim flags but only 10 independent-verification fetches. The missing one-to-one trace cannot be reconstructed.
- Two prior aborted runs remain unlogged. The former 105-request limit may have been breached; compliance cannot be demonstrated.
- Phase 2 ran no live requests. Phase 2b's first 650-attempt cap is confirmed as operator-approved; authorization for later attempts cannot be confirmed. Phase 3a completed within its 300-attempt cap: 8/9 DiscourseJson found-only batteries and 4/6 XenForo full batteries passed. One eligible DiscourseJson instance was not reached because its robots read remained unresolved. The exact intervals are wide, seeded replacements limit forecasting, and no candidate has been promoted to production admission. The 120-request core was not run; production egress and nightly capacity remain unverified.

## Licensing

Maigret is MIT-licensed, Copyright 2020-2026 Soxoj. The standalone mapping includes the copyright and permission notice because it reproduces engine definitions. Preserve the notice and license with any future copied definitions; review the exact upstream license at the pinned source revision before distribution.

## Deliverables and limitations

- [Maigret engine capability mapping](./maigret-engine-mapping.md): all 36 engine definitions, counts, check definitions, PROBE compatibility, evidence links, and quality.
- This report: revised evidence/ranking, deduplicated pools, override counts, resolved counting policy, admission design, and open evidence.
- [Phase 2 changelog](./phase-2-changelog.md) records Phase 1 corrections and the Phase 2b/3a outcomes. [Phase 2 request log](./phase-2-request-log.json) records zero Phase 2 requests; the Phase 2b request log remains private and is not linked or copied because it contains hostnames and sampled identifiers.
- [Phase 2b pilot results](./phase-2b-pilot-results.json) records the anonymized completed pilot, reconciled request accounting, exact intervals, and caveated candidate forecast.
- [Phase 3a pilot results](./phase-3a-pilot-results.json) records anonymized outcomes, exact intervals, request-cap reconciliation, forecasts, and the inconclusive XenForo false-negative investigation.
- The Phase 3a request log remains private in local session storage; it contains the draw, sampled identifiers, and per-request URLs. It reconciles 199 request entries (198 HTTP requests and one unresolved pre-transport robots attempt).
- The raw Phase 3a sampling log remains in local session storage and is intentionally not linked or copied; it contains hostnames and usernames. The shared report, mapping, changelog, and anonymized Phase 3a results contain no sampled identifiers.
- The engine labelled “MOBA search” in the tables is named descriptively; its upstream identifier matched a sampled hostname and is omitted for privacy.
- No repository files changed. No catalog change, battery-plan edit, PR, merge, or deployment was performed.   # Maigret engine capability mapping

**Purpose:** Phase 2 offline remediation of the Phase 1 investigation. No PROBE code or catalog changes were made. This file contains engine rules and capability analysis, not claimed/unclaimed usernames. One engine is labelled descriptively as “MOBA search” because its upstream identifier matched a sampled hostname; the identifier is omitted to preserve the no-hostnames constraint.

**Phase 2b/3a pilot update:** Phase 2b's first 650-attempt cap is confirmed as operator-approved; authorization for later attempts cannot be confirmed. Phase 3a completed within its 300-attempt cap: 8/9 DiscourseJson found-only and 4/6 XenForo full batteries passed. One eligible DiscourseJson instance was not reached because a robots read remained unresolved. DiscourseJson's negative `.json` 404s map to `unknown`; private-profile behavior remains undocumented. See the [report](./maigret-engine-design-report.md) and [anonymized Phase 3a results](./phase-3a-pilot-results.json) for exact intervals, forecasts, and limitations.

## Input and pins

- Maigret snapshot: `soxoj/maigret` `maigret/resources/data.json` at commit `4ed975e5db7d7f5ef2cad3930280a44df956f48f`; local SHA-256 `a3b1f0a0a5e0003f8b5f8e5741a0abdc013912007cccedf8000d8fc08ee7ebfd`.
- The original brief hash was `cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`. The operator accepted the refreshed snapshot in the Phase 2 kickoff message dated 2026-12-06; the brief should be re-pinned to the snapshot hash above. No re-run against the old hash was made.
- Snapshot facts: 16,656 sites, 36 engines, 13,084 engine-tagged sites, 483 disabled engine sites, 12,601 enabled engine-site records. Upstream claims of 16,668 / 869 disabled therefore do not describe this snapshot.
- PROBE staging pin and remote tip both resolve to `a2fcf92828973748c364612469aa9bb532574557`.
- Maigret instance `urlMain` and `urlSubpath` are supplied by each site record; the engine nested `site` object supplies check defaults. Outer engine-level `presenseStrs` is an engine fingerprint, not per-user profile evidence. Site records may override inherited fields.

## Counts and summary verdicts

| Engine | Original engine-site count | Enabled | PROBE mapping | Rule-shape quality | Live evidence |
|---|---:|---:|---|---|---|
| Discourse | 2161 | 2135 | needs a small extension | Found-only: private and missing are conflated; documentation does not establish a safe 404 absence signal | n=3; 3 verified; 3/3 pairs separated; private case untested |
| XenForo | 1501 | 1395 | needs a small extension | Conditional: login-wall detection and scoped 403 handling required | n=3 historical pairs; combined pilot 4/6 full-battery passes; no wall observed |
| phpBB/Search | 1354 | 1329 | needs a small extension | Weak: marker miss on the verified claim; errors must map to unknown | n=3; 1 verified; only 2/3 claims matched markers |
| DiscourseJson | 1252 | 1230 | directly expressible after flattening | Status-only API rule; found-only; endpoint docs do not make 404 safe for private profiles | n=3 historical pairs; 9/9 corrected round 1; 8/9 full batteries passed |
| Gitea | 740 | 717 | directly expressible after flattening | Status-only; exact user identity still needs instance proof | n=3; 1 verified; 3/3 status pairs separated |
| uCoz | 709 | 597 | needs a small extension | Weak: guest wall, alternatives, and username preflight need explicit semantics | n=1; 0 verified; sample redirected off-host |
| Flarum | 583 | 579 | directly expressible after flattening | Profile and missing markers are plausible; no pair validation | n=1; 0 verified; alive-looking only |
| MediaWikiJson | 565 | 556 | directly expressible after flattening | JSON identity/absence markers are plausible; no pair validation | n=1; 0 verified; redirected |
| Discuz | 527 | 522 | needs a small extension | OR-list of profile selectors required | n=1; 0 verified; alive-looking only |
| GitLab | 499 | 497 | directly expressible after flattening | Positive profile marker only; found-only | n=1; 0 verified; alive-looking only |
| PeerTube | 402 | 400 | directly expressible after flattening | Status-only; require exact user identity from API | n=1; 0 verified; status-only alive-looking |
| Misskey | 382 | 382 | directly expressible after flattening | POST shape maps; status does not establish identity | n=1; 0 verified; blocked-looking response |
| Mastodon | 377 | 374 | directly expressible after flattening | Status-only; require exact account identity from API | n=1; 0 verified; status-only alive-looking |
| bbPress | 252 | 246 | directly expressible after flattening | Status-only; require account-specific identity evidence | n=1; 0 verified; status-only alive-looking |
| DLE | 246 | 242 | directly expressible after flattening | Status-only; no identity signal | n=1; 0 verified; blocked-looking response |
| SMF | 235 | 227 | needs a small extension | Generic platform marker and guest-hidden errors; found-only until identity signal | n=1; 0 verified; guest/403 behavior untested |
| MediaWikiJson/w | 211 | 211 | directly expressible after flattening | JSON identity/absence markers are plausible; no pair validation | n=1; 0 verified; redirected |
| Invision | 183 | 176 | directly expressible after flattening | Username-bound positive marker; found-only | n=1; 0 verified; same-host redirect, no pair |
| Lemmy | 144 | 142 | directly expressible after flattening | Status-only; require exact user object and handle | n=1; 0 verified; HTTP 502 |
| MyBB | 139 | 139 | directly expressible after flattening | Username-bound positive marker; found-only | n=1; 0 verified; alive-looking only |
| MediaWiki | 94 | 93 | directly expressible after flattening | Positive page-shell markers are not identity-specific | n=1; 0 verified; HTTP 500 |
| NodeBB | 76 | 75 | directly expressible after flattening | Status-only; require account-specific identity evidence | n=1; 0 verified; status-only alive-looking |
| BuddyPress | 75 | 73 | directly expressible after flattening | Status-only; require account-specific identity evidence | n=1; 0 verified; status-only alive-looking |
| vBulletin | 161 | 70 | needs a small extension | Absence/error rules exist; no positive identity marker | n=1; 0 verified; alive-looking only |
| phpBB | 73 | 65 | needs a small extension | Login-wall text must be unknown, never positive | n=1; 0 verified; login behavior untested |
| MediaWikiJson/wiki | 30 | 29 | directly expressible after flattening | JSON identity/absence markers are plausible; no pair validation | n=1; 0 verified; same-host redirect |
| Chevereto | 21 | 20 | directly expressible after flattening | Status-only; require account-specific identity evidence | n=1; 0 verified; blocked-looking response |
| Vanilla | 20 | 20 | directly expressible after flattening | Profile-shell marker needs identity and soft-404 validation | n=1; 0 verified; blocked-looking response |
| engine404 | 23 | 18 | directly expressible after flattening | Status-only; reachability is not identity | n=1; 0 verified; HTTP 200 only |
| MOBA search | 17 | 17 | needs a small extension | Exact result identity required; similar results cannot count | n=1; 0 verified; similar-result behavior untested |
| MediaWikiJson/mediawiki | 15 | 15 | directly expressible after flattening | JSON identity/absence markers are plausible; no pair validation | n=1; 0 verified; blocked (403) |
| Wordpress/Author | 8 | 4 | directly expressible after flattening | Author-path and absence markers are plausible; no pair validation | n=1; 0 verified; alive-looking only |
| engineRedirect | 4 | 3 | needs a small extension | Final response-URL comparison required | n=1; 0 verified; blocked |
| phpBB2/Search | 3 | 2 | directly expressible after flattening | Search result and no-results markers are plausible; no pair validation | n=1; 0 verified; alive-looking only |
| engine404get | 2 | 1 | directly expressible after flattening | Status-only; redirect does not establish identity | n=1; 0 verified; same-host 301 |
| engine404message | 0 | 0 | directly expressible after flattening | Negative token only; no positive identity rule or instances | n=0; 0 verified; not sampled |

Rule-shape quality describes only the static rule and its PROBE mapping. Live evidence is a separate observation; a single instance with zero verified claims is not assigned a live-quality rating.

## Per-engine rule, PROBE mapping, and quality

Ratings are provisional rule-quality judgments. Live sample size and independently verified claims are stated in every engine section and summary-table rating; a one-instance reachability probe is not a classifier test. These small-sample observations are smoke tests, not guarantees. Citations below were re-read at the pinned PROBE commit shown in each section.

Verdict describes current per-source catalog expressibility. **Every engine still needs the shared engine-reference/resolution layer to apply `urlMain`/`urlSubpath` templates across instances; PROBE currently has no engine-reference field.** “Directly expressible” means a flattened per-instance entry, not that an instance passes admission.

### 1. Discourse

- Counts: 2161 original; 2135 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "<meta name=\"generator\" content=\"Discourse"
  ],
  "siteCheck": {
    "presenseStrs": [
      "<meta name=\"generator\" content=\"Discourse"
    ],
    "absenceStrs": [
      "Oops! That page doesn’t exist or is private.",
      "wrap not-found-container"
    ],
    "checkType": "message",
    "url": "{urlMain}/u/{username}/summary"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. Flatten the profile URL and positive platform marker, but the absence phrase conflates missing and private accounts. Add an engine-scoped ambiguous-absence policy that returns `unknown`; safest initial tier is found-only.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **conditional rule shape**.
- Live evidence: 3 distinct instances; 3 independently verified. Fresh claim-page rereads found the combined missing/private marker on 0/3; private-account behavior remains untested.

### 2. XenForo

- Counts: 1501 original; 1395 enabled.
- Maigret check definition (partially withheld upstream rule text; identifier-overlapping string withheld; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "XenForo"
  ],
  "siteCheck": {
    "ignore403": true,
    "absenceStrs": [
      "The requested page could not be found.",
      "[string withheld]",
      "Указанный пользователь не найден. Пожалуйста, введите другое имя.",
      "Le membre spécifié est introuvable. Veuillez saisir le nom complet d'un membre.",
      "Belirtilen üye bulunamadı. Lütfen bir üyenin tam adını giriniz.",
      "Das angegebene Mitglied kann nicht gefunden werden. Bitte gib",
      "Het gespecificeerde lid kan niet gevonden worden."
    ],
    "presenseStrs": [
      "Вы должны быть авторизованы, чтобы выполнить это действие или просмотреть эту страницу.",
      "Для того, чтобы это сделать, нужно сначала войти на форум.",
      "You must be logged-in to do that.",
      "You must be logged in to do that.",
      "הינך נדרש להתחבר כדי לבצע פעולה זו.",
      "برای انجام این کار باید به انجمن ورود کنید",
      "memberHeader-content",
      "profilePage",
      "Du musst eingeloggt sein, um das zu tun.",
      "Dazu muss man eingeloggt sein.",
      "Je moet ingelogd zijn om dat te doen."
    ],
    "checkType": "message",
    "url": "{urlMain}{urlSubpath}/members/?username={username}"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. The member-search URL has multiple profile and absence markers, login-wall markers, and `ignore403`. Add explicit login-wall-to-unknown handling, marker alternatives, and a reviewed per-engine 403 policy; never treat a login wall as a match. XenForo has no Maigret `errors` map.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:224` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:267` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **conditional rule shape**.
- Live evidence: 3 distinct instances; 3 independently verified. Fresh claim-page rereads found an explicit login-wall marker on 0/3; combined Phase 2b/3a pilot passed 4/6 eligible full batteries (exact 95% interval 22.28%-95.67%; inclusive yield 4/17, 6.81%-49.90%). One round-one case failed on an `unknown` negative; another had a positive miss and later 429 in the prior pilot. No login wall was observed; other instances may still gate lookup.

### 3. phpBB/Search

- Counts: 1354 original; 1329 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "./memberlist.php?mode=viewprofile"
  ],
  "siteCheck": {
    "absenceStrs": [
      "Подходящих тем или сообщений не найдено.",
      "Er zijn geen resultaten gevonden."
    ],
    "presenseStrs": [
      "postprofile",
      " username-coloured"
    ],
    "checkType": "message",
    "url": "{urlMain}{urlSubpath}/search.php?author={username}",
    "errors": {
      "Sorry but you cannot use search at this time.": "Search flood control",
      "Вы не можете произвести поиск сразу после предыдущего.": "Search flood control",
      "К сожалению, использование поиска в настоящий момент невозможно.": "Search flood control",
      "Die Suche steht dir momentan leider nicht zur Verfügung.": "Search flood control",
      "Sorry, je kunt het zoeksysteem momenteel niet gebruiken.": "Search flood control",
      "对不起您现在不能使用搜索": "Search flood control"
    }
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. The search endpoint has OR-lists for profile/absence strings and flood-control `errors`. Preserve marker alternatives and map every flood-control error to `unknown`, not `not_found`.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 3 distinct instances; 1 independently verified. Only 2/3 original claimed pages matched markers, and the verified claim was the one that failed; controls were not reliable absence evidence.

### 4. DiscourseJson

- Counts: 1252 original; 1230 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "status_code",
    "url": "{urlMain}/u/{username}",
    "urlProbe": "{urlMain}/u/{username}.json"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Resolve `urlProbe` as the API target and map status 200/404 only if the individual instance proves that split; current 404 classification cannot distinguish private accounts.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:209` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **status-only API rule; identity still requires instance validation**.
- Live evidence: 3 distinct instances; 3 independently verified; all 3 claimed/control pairs separated by 200/404. Phase 3a passed 8/9 full found-only batteries (exact 95% interval 51.75%-99.72%; inclusive yield 8/13, 31.58%-86.14%); one eligible instance was not reached after an unresolved robots read, and one known positive returned `unknown` in round 2. Two-sided exact 95% interval for historical pair separation is approximately 29%-100%; private-account behavior remains undocumented.

### 5. Gitea

- Counts: 740 original; 717 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}/{username}",
    "checkType": "status_code"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after flattening the profile URL as a status check. A per-instance 200/404 pair is required; status 200 alone is not identity evidence.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 3 distinct instances; 1 independently verified. All 3 status pairs separated, but two independent API checks were disallowed by robots.txt.

### 6. uCoz

- Counts: 709 original; 597 enabled.
- Maigret check definition (partially withheld upstream rule text; identifier-overlapping string withheld; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "absenceStrs": [
      "<title>HTTP 404",
      "Пользователь не найден"
    ],
    "presenseStrs": [
      "udtlb\">Пользователь:</div>",
      "Гостям запрещено просматривать данную страницу, пожалуйста войдите на сайт как пользователь.",
      "<center><b>Личные данные</b>",
      "Гостям запрещено просматривать данную страницу, пожалуйста, войдите на сайт как пользователь.",
      "[string withheld]",
      "Гостям запрещено просматривать персональные страницы пользователей.",
      "profile-section-name",
      "webo4ka_dannii",
      "Дата регистрации"
    ],
    "checkType": "message",
    "regexCheck": "^[^\\.\\-]+$",
    "url": "{urlMain}/index/8-0-{username}"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. Resolve the profile URL, preserve its multi-marker OR set and username-format rule, and treat guest-login/personal-page gates as `unknown` rather than `found`.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The only profile probe redirected off-host; no claim/control behavior was established.

### 7. Flarum

- Counts: 583 original; 579 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "flarum-loading-error"
  ],
  "siteCheck": {
    "presenseStrs": [
      "\"attributes\":{\"username\""
    ],
    "absenceStrs": [
      "NotFound"
    ],
    "checkType": "message",
    "url": "{urlMain}/u/{username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Map its JSON-style username marker and explicit not-found text to supported message markers; missing positive evidence must remain `unknown`.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response, with no control pair; the JSON-style markers remain unvalidated live.

### 8. MediaWikiJson

- Counts: 565 original; 556 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/User:{username}",
    "urlProbe": "{urlMain}/api.php?action=query&list=users&ususers={username}&usprop=editcount|registration|groups|gender&format=json",
    "checkType": "message",
    "presenseStrs": [
      "\"userid\":"
    ],
    "absenceStrs": [
      "\"missing\":",
      "\"invalid\":"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Use `urlProbe` as the API target; the literal JSON `userid` and missing/invalid keys fit one positive and one error marker, but are not parsed JSON predicates.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:209` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. The probe redirected; the source rule has specific JSON text markers, but no pair was tested.

### 9. Discuz

- Counts: 527 original; 522 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "discuz_uid"
  ],
  "siteCheck": {
    "checkType": "message",
    "presenseStrs": [
      "id=\"a_sendpm_",
      "id=\"a_friend_li_",
      "id=\"uhd\""
    ],
    "absenceStrs": [
      "id=\"messagetext\""
    ],
    "url": "{urlMain}{urlSubpath}/home.php?mod=space&username={username}"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. Flatten the profile URL and retain the three alternative profile selectors; one positive marker is insufficient for the current Maigret OR-list.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:224` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; no pair or theme-variant behavior was tested.

### 10. GitLab

- Counts: 499 original; 497 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}/{username}",
    "checkType": "message",
    "presenseStrs": [
      "js-user-profile-actions"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened URL with one positive profile marker. Leave absence as `unknown` (found-only) until a sound negative signal is proven.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; the rule remains found-only without a tested absence signal.

### 11. PeerTube

- Counts: 402 original; 400 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "<title>PeerTube",
    "/client/assets/images/"
  ],
  "siteCheck": {
    "checkType": "status_code",
    "url": "{urlMain}/a/{username}",
    "urlProbe": "{urlMain}/api/v1/accounts/{username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened API/profile URL and status check; no identity predicate is present in the rule.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking status-only response; no claimed/control separation was tested.

### 12. Misskey

- Counts: 382 original; 382 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "misskey"
  ],
  "siteCheck": {
    "checkType": "status_code",
    "url": "{urlMain}/@{username}",
    "urlProbe": "{urlMain}/api/users/show",
    "requestMethod": "POST",
    "requestPayload": {
      "username": "{username}"
    },
    "headers": {
      "Content-Type": "application/json"
    }
  }
}
```
- PROBE mapping and verdict: **directly expressible** using the validated POST body template and static Content-Type header after URL flattening; status alone remains provisional.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:105` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `source-request-adapter.js:232` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The single HTTP 200 was blocked-looking; no account evidence was established.

### 13. Mastodon

- Counts: 377 original; 374 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "status_code",
    "url": "{urlMain}/@{username}",
    "urlProbe": "{urlMain}/api/v1/accounts/lookup?acct={username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened API URL and status check; this rule has no identity predicate.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking status-only response; no pair was tested.

### 14. bbPress

- Counts: 252 original; 246 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/users/{username}/",
    "checkType": "status_code"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened profile URL and status check; it has no positive/negative identity marker.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking status-only response; it proves reachability, not account identity.

### 15. DLE

- Counts: 246 original; 242 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "DataLife Engine"
  ],
  "siteCheck": {
    "checkType": "status_code",
    "url": "{urlMain}{urlSubpath}/index.php?subaction=userinfo&user={username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened profile URL and status check, but no identity marker is supplied.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The single HTTP 200 was blocked-looking; no useful account evidence was established.

### 16. SMF

- Counts: 235 original; 227 enabled.
- Maigret check definition (partially withheld upstream rule text; identifier-overlapping string withheld; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "Simple Machines"
  ],
  "siteCheck": {
    "checkType": "message",
    "ignore403": true,
    "presenseStrs": [
      "Simple Machines"
    ],
    "absenceStrs": [
      "The user whose profile you are trying to view does not exist.",
      "Het lid waar je het profiel van wilt bekijken bestaat niet!",
      "von dem du das Profil aufrufen wolltest existiert nicht",
      "von dem sie das Profil anschauen",
      "[string withheld]",
      "di cui stai cercando di visualizzare il profilo",
      "El usuario cuyo perfil est",
      "Пользователя не существует.",
      "Profilini görüntülemek istediğiniz üye bulunamadı.",
      "您查询的帐号资料不存在。",
      "العضو الذي تحاول أن مشاهد معلوماته الشخصية غير موجود.",
      "আপনি যে ব্যবহারকারীর প্রোফাইলটি দেখতে চেষ্টা করছেন তা বিদ্যমান নেই।"
    ],
    "errors": {
      "Many apologies, but you can't view profiles.": "Profiles are hidden from guests"
    },
    "url": "{urlMain}{urlSubpath}/index.php?action=profile;user={username}"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. Preserve the localized absence set and map guest-hidden-profile `errors` to `unknown`; `ignore403` must be a reviewed, narrowly scoped policy.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:267` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; guest-hidden and 403 cases remain untested.

### 17. MediaWikiJson/w

- Counts: 211 original; 211 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/User:{username}",
    "urlProbe": "{urlMain}/w/api.php?action=query&list=users&ususers={username}&usprop=editcount|registration|groups|gender&format=json",
    "checkType": "message",
    "presenseStrs": [
      "\"userid\":"
    ],
    "absenceStrs": [
      "\"missing\":",
      "\"invalid\":"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Use the `urlProbe` API target and map literal JSON profile/missing keys to message markers.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:209` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. The probe redirected; the JSON text markers were not pair-tested.

### 18. Invision

- Counts: 183 original; 176 enabled.
- Maigret check definition (partially withheld upstream rule text; identifier-overlapping string withheld; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "ipsLayout"
  ],
  "siteCheck": {
    "checkType": "message",
    "presenseStrs": [
      "\"value\":\"{username}\""
    ],
    "url": "{urlMain}{urlSubpath}/index.php?app=core&module=search&controller=search&type=core_members&q={username}",
    "urlProbe": "[string withheld]"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Its username-bearing response can use a username-bound identity marker; absence remains `unknown` (found-only).
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:224` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One same-host redirect looked alive; no pair or identity-marker behavior was tested.

### 19. Lemmy

- Counts: 144 original; 142 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}/u/{username}",
    "urlProbe": "{urlMain}/api/v3/user?username={username}",
    "checkType": "status_code"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened API URL and status check; status does not establish a username match.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The sole probe returned 502; account-check quality is unmeasured.

### 20. MyBB

- Counts: 139 original; 139 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "var my_post_key"
  ],
  "siteCheck": {
    "checkType": "message",
    "presenseStrs": [
      "\"id\":\"{username}\""
    ],
    "url": "{urlMain}{urlSubpath}/memberlist.php?username={username}",
    "urlProbe": "{urlMain}{urlSubpath}/xmlhttp.php?action=get_users&query={username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after flattening the XMLHTTP URL; map its username-bound `id` value as identity evidence and keep missing evidence unknown.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:224` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; no pair tested the username-bound field.

### 21. MediaWiki

- Counts: 94 original; 93 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "wgCanonicalNamespace",
    "mw-body-content"
  ],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/User:{username}",
    "checkType": "message",
    "presenseStrs": [
      "ns-2",
      "mw-body-content"
    ],
    "absenceStrs": [
      "mw-userpage-userdoesnotexist"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. A specific missing-user phrase can map to `errorMsg`; generic MediaWiki structure is not sufficient positive identity evidence.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The probe returned 500; no classifier evidence was obtained.

### 22. NodeBB

- Counts: 76 original; 75 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/user/{username}",
    "checkType": "status_code"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened profile URL and status check, but it has no identity-specific marker.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking status-only response; it does not demonstrate account separation.

### 23. BuddyPress

- Counts: 75 original; 73 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/members/{username}/",
    "checkType": "status_code"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened profile URL and status check, but it has no identity-specific marker.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking status-only response; it does not demonstrate account separation.

### 24. vBulletin

- Counts: 161 original; 70 enabled.
- Maigret check definition (partially withheld upstream rule text; identifier-overlapping string withheld; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "content=\"vBulletin "
  ],
  "siteCheck": {
    "absenceStrs": [
      "Пользователь не зарегистрирован и не имеет профиля для просмотра.",
      "Bu Üye kayıtlı Üyemiz değildir. Bu sebebten dolayı Üyeye ait Profil gösterilemiyor.",
      "This user has not registered and therefore does not have a profile to view.",
      "Користувач не зареєстрований і не має профілю, який можна переглянути.",
      "Deze gebruiker is niet geregistreerd, zodat je zijn of haar profiel niet kunt bekijken.",
      "Deze gebruiker is niet geregistreerd en heeft daardoor geen profiel om te bekijken.",
      "Этот пользователь ещё не зарегистрирован, поэтому его профиль недоступен."
    ],
    "checkType": "message",
    "errors": {
      "Простите, но ваш IP в списке запрещенных администрацией форума": "IP ban",
      "[string withheld]": "IP ban",
      "The administrator has banned your IP address": "IP ban",
      "Извините, сервер перегружен. Пожалуйста, попробуйте зайти позже.": "Server is overloaded"
    },
    "url": "{urlMain}{urlSubpath}/member.php?username={username}"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. Preserve localized absence alternatives, map IP-ban/overload errors to `unknown`, and add positive identity evidence; without that, do not interpret a 200 as a match.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; localized absence and ban/error behavior were not tested.

### 25. phpBB

- Counts: 73 original; 65 enabled.
- Maigret check definition (partially withheld upstream rule text; identifier-overlapping string withheld; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "phpBB"
  ],
  "siteCheck": {
    "absenceStrs": [
      "No members found for this search criterion.",
      "Не найдено ни одного пользователя по заданным критериям"
    ],
    "presenseStrs": [
      "You must be logged in to do that.",
      "./memberlist.php?mode=viewprofile"
    ],
    "errors": {
      "Je moet geregistreerd en aangemeld zijn om toegang te hebben tot de ledenlijst.": "[string withheld]"
    },
    "checkType": "message",
    "url": "{urlMain}{urlSubpath}/memberlist.php?username={username}"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. The presence list includes a login-required wall and a profile-link marker; detect authentication walls as `unknown`, retain absence alternatives, and map `errors` to `unknown`.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; login-wall behavior was not tested.

### 26. MediaWikiJson/wiki

- Counts: 30 original; 29 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/User:{username}",
    "urlProbe": "{urlMain}/wiki/api.php?action=query&list=users&ususers={username}&usprop=editcount|registration|groups|gender&format=json",
    "checkType": "message",
    "presenseStrs": [
      "\"userid\":"
    ],
    "absenceStrs": [
      "\"missing\":",
      "\"invalid\":"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Resolve `urlProbe` and use literal JSON profile/missing markers; require an instance control pair.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:209` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One same-host redirect looked alive; no pair tested the JSON text markers.

### 27. Chevereto

- Counts: 21 original; 20 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "chevereto"
  ],
  "siteCheck": {
    "checkType": "status_code",
    "url": "{urlMain}{urlSubpath}/{username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened profile URL and status check, but it has no identity-specific marker.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The sole HTTP 200 was blocked-looking; it did not establish account evidence.

### 28. Vanilla

- Counts: 20 original; 20 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "gdn.meta"
  ],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/profile/{username}",
    "checkType": "message",
    "presenseStrs": [
      "Dashboard Profile",
      "\"DefaultAbout\"",
      "Section-Entry"
    ],
    "absenceStrs": [
      "filenotfound"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** after flattening with one supported positive and absence marker; both markers need instance validation because they identify page shell structure.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The HTTP 200 response was blocked-looking; profile and absence markers were not validated.

### 29. engine404

- Counts: 23 original; 18 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "status_code"
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened status-only check; it can express reachability but not account identity.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. One HTTP 200 showed reachability only; no positive/negative pair.

### 30. MOBA search

- Counts: 17 original; 17 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "message",
    "absenceStrs": [
      ">“No search results for"
    ],
    "urlMain": "https://www.op.gg/",
    "alexaRank": 331,
    "similarSearch": true
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. The rule is a search/no-results check with similar results enabled, not a profile URL; add exact-username result selection and refuse near-match inference.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:209` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response, but similar-search results were not checked for exact identity.

### 31. MediaWikiJson/mediawiki

- Counts: 15 original; 15 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "url": "{urlMain}{urlSubpath}/User:{username}",
    "urlProbe": "{urlMain}/mediawiki/api.php?action=query&list=users&ususers={username}&usprop=editcount|registration|groups|gender&format=json",
    "checkType": "message",
    "presenseStrs": [
      "\"userid\":"
    ],
    "absenceStrs": [
      "\"missing\":",
      "\"invalid\":"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Resolve the API target and map literal JSON profile/missing markers; the one blocked instance does not validate the rule.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `source-request-adapter.js:209` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The only probe was blocked (403); no account-rule evidence.

### 32. Wordpress/Author

- Counts: 8 original; 4 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "/wp-admin",
    "/wp-includes/wlwmanifest.xml"
  ],
  "siteCheck": {
    "presenseStrs": [
      "author-",
      "author/"
    ],
    "absenceStrs": [
      "error404"
    ],
    "checkType": "message",
    "requestHeadOnly": false,
    "url": "{urlMain}{urlSubpath}/author/{username}/"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening. Map its author-page marker and 404 message; the rule uses GET, not a HEAD-only check.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; no control pair.

### 33. engineRedirect

- Counts: 4 original; 3 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "response_url"
  }
}
```
- PROBE mapping and verdict: **needs a small extension**. Implement the Maigret `response_url` comparison as an explicit final-URL verdict; redirect handling currently returns `unknown` or follows identity-preserving redirects.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/probe-engine.js:286` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/probe-engine.js:227` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. The sole probe was blocked; response-URL behavior was not tested.

### 34. phpBB2/Search

- Counts: 3 original; 2 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [
    "phpBB 2.0"
  ],
  "siteCheck": {
    "absenceStrs": [
      "Подходящих тем или сообщений не найдено"
    ],
    "presenseStrs": [
      "\"postdetails"
    ],
    "checkType": "message",
    "url": "{urlMain}{urlSubpath}/search.php?search_author={username}"
  }
}
```
- PROBE mapping and verdict: **directly expressible** after URL flattening with one narrow positive and one no-results message; retain unknown for all unrecognized responses.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **plausible from rule shape only; live classifier quality is unproven**.
- Live evidence: 1 instance; 0 independently verified. One alive-looking response only; no control pair tested the post-search markers.

### 35. engine404get

- Counts: 2 original; 1 enabled.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "status_code",
    "requestHeadOnly": false
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a flattened GET/status check (GET is already the default); one 301 is not a user-existence signal.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 1 instance; 0 independently verified. One same-host 301 was alive-looking; status-only behavior was not paired.

### 36. engine404message

- Counts: 0 original; 0 enabled. The engine is defined upstream but has no referencing site in this dataset snapshot.
- Maigret check definition (exact upstream rule text; per-instance URL/domain values omitted):

```json
{
  "engineFingerprint": [],
  "siteCheck": {
    "checkType": "message",
    "absenceStrs": [
      "404"
    ]
  }
}
```
- PROBE mapping and verdict: **directly expressible** as a literal error-message check only if the classifier does not fall back to a generic found verdict; the token is generic and there are no enabled instances.
- PROBE evidence (checked at PROBE commit `a2fcf92828973748c364612469aa9bb532574557`): `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`)
- Rule-shape quality: **weak rule shape**.
- Live evidence: 0 instances; 0 requests; no live evidence.

## Shared PROBE capability constraints

- Catalog loading expects a JSON array from `sites.json`; runtime chooses fixed `site.url` or `apiUrl || checkUrl || url`, not engine or `{urlMain}` / `{urlSubpath}` templates: `lib/config.js:20` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/probe-engine.js:422` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/probe-engine.js:484` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`).
- `checkMethod: status_code` treats HTTP 200 as found; `expectedStatus` mismatch abstains and `notFoundStatus` can declare a site-specific absence status: `lib/classifier.js:240` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:289` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:429` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`).
- Message checks support one `positiveMsg`, one `errorMsg`, and username-bound `positiveIdentityMarkers`; missing positive evidence defaults to unknown. There is no `errors` map or OR-list for generic positive/absence text: `lib/classifier.js:224` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:368` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/classifier.js:389` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`).
- `requestAdapter` validates GET/HEAD/POST, static safe headers, bounded POST body templates, and JSON predicates: `source-request-adapter.js:80` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `source-request-adapter.js:104` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `source-request-adapter.js:127` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`).
- 401/403/429 are blocked before body evidence; Maigret `ignore403` cannot become a broad behavior: `lib/classifier.js:267` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`). Request-time checks reject private/non-routable addresses, and every redirect re-enters the guard; a found redirect must retain identity: `lib/net-guard.js:35` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/probe-engine.js:262` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/probe-engine.js:344` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`), `lib/probe-engine.js:228` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`).
- Classification reads at most 32 KiB: `lib/config.js:28` (PROBE commit `a2fcf92828973748c364612469aa9bb532574557`).

## License notice

Engine definitions are derived from Maigret, licensed under MIT. Copyright (c) 2020-2026 Soxoj. Keep this notice and the license text with any copied engine definitions. Source license: https://github.com/soxoj/maigret/blob/4ed975e5db7d7f5ef2cad3930280a44df956f48f/LICENSE

MIT License

Copyright (c) 2020-2026 Soxoj

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.  # Phase 2 changelog

Date recorded: 2026-12-06. Changes are confined to the session files; the repository, catalog, tests, branch, PR, and deployment were not changed.

## Mapping

- Updated the accepted snapshot record to the refreshed hash and commit, and removed the Phase 1 request for hash approval.
- Split all 36 summary rows into PROBE mapping, rule-shape quality, and live evidence. Reframed per-engine notes to separate static rule shape from small-sample observations; removed the prior overconfident label.
- Replaced absolute citation links with repository-relative file/line references and the full pinned PROBE commit.
- Added the exact 95% two-sided interval for the three-of-three DiscourseJson pair separations (lower bound about 29%); stated privacy behavior remains untested.
- Preserved the privacy-safe “MOBA search” label. Its upstream engine ID is in a separate non-shared session file.
- Restored all rule strings exactly from the accepted snapshot, omitting only per-instance URL/domain values and consistently marking any withheld string; no paraphrased upstream sentences remain. Six identifier-overlapping strings are withheld in XenForo, uCoz, SMF, Invision, vBulletin, and phpBB; their definition labels now say "partially withheld." The shared deliverables contain no sampled usernames or hostnames.
- Updated the mapping's Phase 2b status note with the corrected DiscourseJson round-one result and XenForo pilot result while retaining the distinction between earlier per-engine live evidence and the small pilot sample.

## Investigation report

- Recorded the operator's 2026-12-06 hash acceptance and re-pinning instruction.
- Rebased the 500-source calculation on 274 automatic entries, a gap of 226, and the decision that full and found-only instances count only after battery v1.0, with public mode labels; manual entries and held sources do not count.
- Added host deduplication (12,583 parseable distinct hosts), full/found-only rule-shape upper bounds, Discourse/DiscourseJson and MediaWikiJson overlap results, and 28 per-site override records with per-engine counts and a nested `overrides` schema recommendation.
- Added namespace-collision and exact-identity requirements for the nine requested engines. No local documentation proves a concrete non-user 200 route, so those cases are explicitly not claimed as observed.
- Restored all engine rule text from the accepted Maigret snapshot, omitting only per-instance URLs/domains and withholding any string that overlaps a sampled identifier; definition labels distinguish exact from partially withheld rules.
- Documented connect-time address pinning requirements and the existing request-transport guard; robots transport reuse remains an implementation requirement.
- Treated both Discourse variants as found-only until private-account behavior is safely established.
- Rebuilt the full ranking with `enabled count * evidence tier`, separate rule-shape and evidence columns, explicit sample sizes, and the selection-bias caveat. Corrected its explanation: Gitea outranks MediaWikiJson variants on evidence tier; uCoz ranks below PeerTube and Mastodon; MediaWikiJson ranks above them on volume within the same T0.5 tier.
- Re-tiered Flarum, Discuz, GitLab, MyBB, Wordpress/Author, and phpBB2/Search to T0.5 because their one-instance samples did not record profile-specific evidence; recomputed scores and ranks.
- Reconciled robots coverage as read, skipped, undocumented, and uncached-not-demonstrated. Recorded the 11 verified-claim flags versus 10 verification fetches as an unresolved one-fetch discrepancy.
- Moved the earlier two unlogged attempts and the unprovable 105-request cap into the executive summary.
- Corrected the battery-v1.0 threshold to the accepted spec: five known positives, at least two independently verified.
- Added the later Phase 3a stretch objective of up to about 950 admitted sources, subject to batch evidence and pruning; the minimum remains 500.
- Replaced the per-instance nightly estimate with the operator's weekly rotating light-check and monthly full-battery schedule. The resulting 226-source estimate is about 265-280 requests/night, and the 950-source estimate about 1,113-1,176; actual sharding and capacity remain unverified.
- Checked available files/history for plan v1.3 and v1.4. The v1.0 battery references v1.4 and its hash; actual plan differences cannot be demonstrated because neither plan file is available.
- Phase 2's zero-request record is retained as history. Corrected the Phase 2b authorization accounting: only the first 650-attempt cap is confirmed as operator-approved. Its 650 attempt entries failed before HTTP; authorization for the later 650 pre-HTTP entries and 396 HTTP requests cannot be confirmed. The aggregate 1,696 attempt entries and 396 HTTP requests are reported separately.
- Clarified that Phase 2's live-work deferral was the executing instance's decision, not an operator refusal; retained the zero-request history and recorded the separate Phase 3a authorization.
- Corrected the Phase 2b DiscourseJson round-one classification offline. The five tested instances had found positives and 15 negative `.json` 404s; mapping those 404s to `unknown` under found-only makes the corrected result 5/5 for round one, not a full-battery pass rate. Official Discourse API docs describe `GET /u/{username}.json` but do not document hidden-profile status semantics; the profile-privacy setting applies to anonymous users, so a 404 is not a safe `not_found` verdict.
- Confirmed that the harness assigned five distinct positives as 2+2+1 across rounds and repeated the first positive as the required final check in each round. The old 33 count is positive-purpose HTTP attempts, including 13 redirect follow-up attempts, not 33 distinct positives or planned checks. The round-one plan was 20 positive checks plus 10 final rechecks across ten instances.
- XenForo tested five full-mode instances and passed 3/5 through all three rounds; seven candidates were replaced, one final instance was parked/wildcard, and six met the positive-evidence screen. The exact round-two miss is not among the two independently verified screening positives recorded for that instance; Phase 3a investigates it as a reported positive.
- Added anonymized candidate classes, failure reasons, request-purpose reconciliation, status totals, per-host cap/spacing checks, minimum round spacing (3,603.36 seconds), exact two-sided 95% intervals, and the explicitly caveated candidate forecast. The tested-sample intervals are wide; they are smoke-test evidence, not guarantees. The former 105-request cap remains unprovable across earlier unlogged attempts.
- The private runner uses PROBE's guarded `publicLookup`, handles both Node lookup callback shapes, pins the vetted address into the connection lookup, and refuses to run against an exhausted log. Syntax, stubbed address selection, and a loopback HTTP fixture pass; the old callback reproduced the failure with zero fixture requests received. All three attempt ledgers remain private because they contain hostnames and sampled identifiers.

## Phase 3a closure

- Completed Phase 3a within the single 300-attempt cap. The private log reconciles 199 request entries (198 reached HTTP, one robots read remained pending before transport), plus a separate preflight runner-error event with no request target; counting that local failure conservatively gives 200 of 300 attempts. Maximum host load was 27, same-host spacing was at least 3.584 seconds, all 12 hosts receiving non-robots traffic had a recorded robots policy, and battery rounds were at least one hour apart.
- Reclassified the corrected five Phase 2b DiscourseJson round-one cases and four newly tested cases under found-only semantics: 9/9 passed round 1, 8/9 passed round 2, and 9/9 passed round 3. One eligible instance was not reached because its robots read remained unresolved; one known positive returned `unknown` in round 2.
- Completed the combined XenForo pilot with 4/6 full-battery passes (exact 95% interval 22.28%-95.67%; screening-inclusive yield 4/17, interval 6.81%-49.90%). Updated the DiscourseJson estimate to 8/9 (51.75%-99.72%; inclusive yield 8/13, 31.58%-86.14%), with candidate forecasts and pool projections in the anonymized results.
- Investigated the reported XenForo false negative in eight attempts. The target was not independently verified; original and case-variant member searches both matched, the direct profile returned 404, and no rate limit was observed. The case-form heuristic was not supported, so the cause is reported as not established.
- Updated the report ranking, five-largest-engine table, and mapping with the pilot results; added anonymized [Phase 3a pilot results](./phase-3a-pilot-results.json). The private request log retains the draw and request identifiers and is not copied into shared deliverables. No instance was admitted to production.

## Remaining evidence gaps

- The top-five verification-flag/fetch discrepancy cannot be causally reconciled from the persisted ledger.
- The old cap cannot be demonstrated for two unlogged attempts.
- The battery threshold is resolved to the spec. The unavailable plan-version comparison remains an explicit open item.   {
  "phase": "3a",
  "status": "complete",
  "sampling": {
    "source": 
"Reused the seeded Phase 2b draw and replacement order"
,
    "drawIdentifiers": 
"Retained only in the private request log"
,
    "candidateSelectionsIncludeReplacements": true
  },
  "accounting": {
    "attemptCap": 300,
    "requestEntries": 199,
    "httpRequestsStarted": 198,
    "unresolvedPreTransportRobotsAttempt": 1,
    "separatePreflightErrorEvents": 1,
    "preflightErrorHadNoRequestTarget": true,
    "conservativeCapCountIncludingPreflightError": 200,
    "roundsSkippedBeforeRequestsForHeldHost": 3,
    "requestEntriesReconcile": true,
    "maximumRequestsPerHost": 27,
    "minimumSameHostSpacingSeconds": 3.584,
    "minimumRoundSpacingSeconds": {
      "DiscourseJson": 3600.002,
      "XenForo": 3600.012
    },
    "robotsReadAttempts": 17,
    "nonRobotsHostsWithRecordedRobotsPolicy": 12,
    "nonRobotsHostsMissingRobotsPolicy": 0,
    "rateLimitsObservedDuringPhase3a": 0,
    "paidOrZyteRequests": 0
  },
  "engines": {
    "DiscourseJson": {
      "mode": "found-only",
      "enabledPool": {
        "records": 1230,
        "distinctHosts": 1230
      },
      "sample": {
        "initialDraw": 10,
        "replacements": 3,
        "candidateSelectionsIncludingReplacements": 13,
        "terminalInstances": 10,
        "screeningEligible": 10,
        "fullBatteryTested": 9,
        "notReached": 1,
        "passedFullBattery": 8
      },
      "roundResults": {
        "round1": "9/9 passed after reclassifying the five Phase 2b negative .json 404s as unknown",
        "round2": "8/9 passed; one known positive returned unknown (HTTP 404)",
        "round3": "9/9 passed"
      },
      "failureReasons": {
        "robotsAttemptUnresolvedBeforeBattery": 1,
        "round2PositiveMarkerFailure": 1
      },
      "screeningEligiblePassRate": {
        "successes": 8,
        "trials": 9,
        "estimate": 0.8889,
        "exactTwoSided95PercentClopperPearson": [
          0.5175,
          0.9972
        ],
        "candidatesNeededFor226AlreadyScreenEligible": 255
      },
      "screeningInclusiveYield": {
        "successes": 8,
        "trials": 13,
        "estimate": 0.6154,
        "exactTwoSided95PercentClopperPearson": [
          0.3158,
          0.8614
        ],
        "candidateSelectionsNeededFor226": 368,
        "projectedAdmissionsFromEnabledPool": 757,
        "projectedPoolInterval": [
          388,
          1060
        ]
      }
    },
    "XenForo": {
      "mode": "full",
      "enabledPool": {
        "records": 1395,
        "distinctHosts": 1395
      },
      "sample": {
        "initialDraw": 10,
        "replacements": 7,
        "candidateSelectionsIncludingReplacements": 17,
        "replacementReasons": {
          "robotsBlockedLookup": 5,
          "robotsUnavailable": 2
        },
        "terminalInstances": 10,
        "screeningEligible": 6,
        "parkedOrWildcard": 1,
        "insufficientKnownOrVerifiedPositives": 3,
        "fullBatteryTested": 6,
        "passedFullBattery": 4
      },
      "roundResults": {
        "round1": "5/6 passed",
        "round2": "4/5 passed among continued instances",
        "round3": "4/5 passed among continued instances",
        "phase3aNewInstance": "1/1 passed all three rounds"
      },
      "failureReasons": {
        "round1NegativeUnknown": 1,
        "round2PositiveReturnedNotFound": 1,
        "priorRound3FinalPositiveBlocked429": 1
      },
      "screeningEligiblePassRate": {
        "successes": 4,
        "trials": 6,
        "estimate": 0.6667,
        "exactTwoSided95PercentClopperPearson": [
          0.2228,
          0.9567
        ],
        "candidatesNeededFor226AlreadyScreenEligible": 339
      },
      "screeningInclusiveYield": {
        "successes": 4,
        "trials": 17,
        "estimate": 0.2353,
        "exactTwoSided95PercentClopperPearson": [
          0.0681,
          0.499
        ],
        "candidateSelectionsNeededFor226": 961,
        "projectedAdmissionsFromEnabledPool": 328,
        "projectedPoolInterval": [
          95,
          696
        ]
      }
    }
  },
  "xenforoFalseNegativeInvestigation": {
    "requestAttempts": 8,
    "limit": 30,
    "priorScreenIndependentlyVerified": false,
    "cause": "Not established within the cap",
    "observations": {
      "originalMemberSearch": "Matching profile link observed",
      "directProfileStatus": 404,
      "caseVariantMemberSearch": "Matching profile link observed",
      "otherUsernameVariants": "No matching profile link observed",
      "rateLimitObserved": false
    },
    "runnerHeuristicCorrection": "The original form and case variant both matched, so case sensitivity was not demonstrated as the cause."
  },
  "limitations": [
    "Small, seeded samples with adaptive replacements are not calibrated population forecasts.",
    "The DiscourseJson full-battery rate is found-only and does not resolve private-profile status semantics.",
    "One eligible DiscourseJson instance was not battery-tested because its robots attempt remained unresolved.",
    "The XenForo diagnostic target was not independently verified in the prior screen.",
    "No instance is admitted to the production count by this pilot."
  ]
}
