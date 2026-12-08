# Maigret engine integration investigation

## Snapshot and approval record

The brief's pinned Maigret hash (`cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`) did not match the refreshed upstream file used: SHA-256 `a3b1f0a0a5e0003f8b5f8e5741a0abdc013912007cccedf8000d8fc08ee7ebfd`, upstream commit `4ed975e5db7d7f5ef2cad3930280a44df956f48f`. That snapshot contains 16,656 sites, 36 engine definitions, 13,084 engine-tagged records, 483 disabled records, and 12,601 enabled records.

The available conversation record has a user go-ahead to retrieve the missing data (turn 1 of the local investigation conversation), but I cannot locate a recorded approval specifically accepting the hash mismatch. The earlier investigation summary says approval was given; I cannot independently point to its message or log entry. Operator confirmation is needed. **Every count and finding below applies to the refreshed snapshot, not the pinned file.**

## Executive summary

Maigret's 36 template engines describe reusable patterns, but PROBE currently consumes individual static catalog entries. An engine definition is therefore not a drop-in catalog entry: its URL templates, inherited engine/site options, and classification rules must be resolved into a safe, supported per-instance check.

The refreshed snapshot has 12,601 enabled engine-tagged records. That is a candidate pool, not a reliable-source count. Discourse and XenForo need conditional handling (private-account ambiguity and login walls respectively); DiscourseJson separated all three sampled pairs; phpBB/Search failed an independently verified claimed-profile marker check; and two Gitea independent API checks were unavailable under robots.txt.

The counting and admission recommendation is presented as an operator decision below, not as approved policy. The engine sample is a smoke test; it does not certify 12,601 individual instances.

No repository, catalog, PR, branch, or deployment changes were made. No Zyte or paid requests were used.

## Snapshot context and scope

- Maigret source: `soxoj/maigret` commit `4ed975e5db7d7f5ef2cad3930280a44df956f48f`.
- Local dataset SHA-256: `a3b1f0a0a5e0003f8b5f8e5741a0abdc013912007cccedf8000d8fc08ee7ebfd`.
- The brief's expected hash (`cceeaa2baa760de44c4ea11e94a6a99725bf0fe031b142b46ed233f8e528667c`) did not match. See the approval record above; I cannot locate a separate recorded acceptance of this mismatch.
- Refreshed snapshot: 16,656 sites, 36 engine definitions, 13,084 engine-tagged records, 483 disabled engine records, and 12,601 enabled engine-site records. The brief's 16,668 / 869 figures do not describe this snapshot.
- One engine, `engine404message`, has a definition but zero site records and therefore no enabled instances.
- PROBE staging pin and remote staging tip both resolved to `a2fcf92828973748c364612469aa9bb532574557`. Its catalog had 318 active entries: 274 automatic and 44 manual.
- Sherlock local data matched upstream byte-for-byte. Local WMN data differed from upstream; count alone did not establish which was newer. These sources informed context only; neither was imported.
- No source usernames, hostnames, or identifying sample details are included here. The detailed local run log remains separate.

## Current PROBE compatibility

This is the principal integration gap: PROBE loads a static `sites.json` array and executes flattened checks. It does not have a Maigret engine registry or resolve `{urlMain}` / `{urlSubpath}` templates. The runtime selects `site.url` or `apiUrl || checkUrl || url`, and current checks are deliberately narrower than arbitrary Maigret definitions.

Supported building blocks include status checks, one positive and one error message, username-bound positive identity markers, bounded GET/HEAD/POST request adapters, static safe headers/body templates, and JSON predicates. Current constraints that affect import:

- A 200 response is treated as found for status-only checks; `expectedStatus` mismatches abstain and `notFoundStatus` can express an explicit absence status.
- Message checks do not support Maigret's arbitrary `errors` maps or lists of alternative markers. A failed positive marker is not automatically proof of absence.
- PROBE blocks 401/403/429 before body classification. Maigret `ignore403` cannot be applied globally; any exception would need narrow engine-specific review and tests.
- Redirects are capped, re-enter SSRF checks, and must retain identity for a found result. External redirects are not proof that the requested account exists.
- Response classification is bounded to 32 KiB. DNS/private-address guards must remain in force for initial URLs and redirects.
- API-oriented engines may map cleanly after flattening, but only through the supported, validated request adapter. No imported engine should execute source-defined code or unrestricted request templates.

Detailed per-engine definitions, counts, PROBE mappings, evidence links, and quality notes are in the Maigret engine capability mapping.

## Enabled-volume overview

| Engine | Enabled instances | Initial read |
|---|---:|---|
| Discourse | 2,135 | Conditional: missing and private can be conflated |
| XenForo | 1,395 | Conditional: member lookup must be public; scope 403 behavior |
| phpBB/Search | 1,329 | High volume, but sampled marker behavior was unreliable |
| DiscourseJson | 1,230 | Strong status-pair result; status-only evidence still needs per-site checks |
| Gitea | 717 | Status pairs separated; independent verification incomplete |
| uCoz | 597 | Marker/regex complexity; external redirect observed |
| Flarum | 579 | JSON-style marker; one alive-looking response, no pair |
| MediaWikiJson | 556 | Structured JSON-text markers; one redirect, no pair |
| Discuz | 522 | Theme/profile variants and marker alternatives |
| GitLab | 497 | Positive profile marker; found-only unless a sound absence signal is added |

Counts are inherited from Maigret's current dataset, not estimates of sites that are reachable, policy-compliant, safe to query, or proven to work with PROBE. The full count table, including all 36 definitions and disabled counts, is in the mapping.

## Live sample and quality assessment

The original persisted fresh run used 99 of its 105-request allowance: 22 robots reads, 30 top-five claimed/control checks, 10 separate independent-verification fetches, 30 single-instance aliveness checks across the other engines, and 7 redirect/follow-up fetches (5 associated with top-five XenForo redirects, 2 additional redirect hops; 22+30+10+30+7=99). No retries or Zyte were used in that run.

The two earlier aborted runner attempts have no recoverable request log in the available session files or shell history. Their exact request counts cannot be reconstructed, so the 105-request cap cannot be shown to hold across all attempts. If each earlier attempt was itself capped at 105 (not verifiable), the conditional ceiling is 327 attempts total: 105+105+99+18. No unconditional upper bound is available.

The fix-pass recheck used 18 of the separately authorized 20 free-path attempts: 6 initial robots attempts got no response; 6 repeated robots reads returned 200 four times and 404 twice; then 6 claimed-profile reads returned 200 (3 Discourse, 3 XenForo). Each allowed path was checked against robots.txt and requests to a host were spaced by at least one second. No controls were re-fetched. The aggregate is retained in the private `maigret-fixpass-recheck.json`; its request count is included in neither the original 99 nor the fresh-run allowance. Thus 117 attempts are itemized for the persisted fresh run plus this fix pass, apart from the two unrecoverable attempts.

## Top-five instance classes

The top-five sample consists of 3 distinct instances per engine; repeated randomized slots did not reduce these distinct counts. All were classified alive. No sample was classified dead, parked/wildcard, redirected off-host, or blocked. Parked/wildcard detection was not conclusive, so all 15 parked/wildcard states remain undetermined rather than proven absent.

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
| Discourse | 3 distinct claimed/control pairs; 3 claims independently verified | Original sample showed 200/404 and marker separation. Fresh claimed-page rereads found the combined missing/private marker on 0/3. No private account was sampled. | Conditional; false-`not_found` risk remains if an account is private |
| XenForo | 3 distinct claimed/control pairs; 3 claims independently verified | Original pairs were distinguishable. Fresh claimed-page rereads found explicit login-wall presence strings on 0/3; all 3 returned 200. This does not rule out login-walled instances elsewhere. | Conditional: strong only when member lookup is public |
| phpBB/Search | 3 distinct claimed profiles; 1 independently verified | Marker matched 2/3. The independently verified claim failed the markers; the other two claims are unverified, not controls. | Weak; marker failure must not imply absence |
| DiscourseJson | 3 distinct claimed/control pairs; 3 claims independently verified | All 3 pairs separated by 200/404. | Strong smoke signal; status-only behavior still needs instance admission |
| Gitea | 3 distinct claimed/control pairs; 1 claim independently verified | All 3 pairs separated by 200/404; two independent API verifications were disallowed by robots.txt. | Moderate; unresolved verification is not a pass |

### Other engine probes

For the other 31 definitions, 30 single-instance requests were made; `engine404message` had no enabled claimed-profile candidate. The 30 terminal outcomes were 19 alive-looking, 3 redirected, 6 blocked, and 2 dead. Parked status was undetermined for every one. Each engine except `engine404message` therefore has only one unverified reachability sample, not a claimed/control classifier test.

Candidates skipped after robots checks included examples across XenForo, phpBB/Search, DiscourseJson, and Gitea. No robots disallowance was overridden. Some candidate slots repeated, but each top-five engine still had 3 distinct sampled instances. Do not interpret a blocked response, redirect, or robots exclusion as account absence.

### Ranked implementation priorities

1. **Discourse** — highest scale, but admit found-only unless missing/private ambiguity is explicitly classified as unknown.
2. **XenForo** — high volume and successful samples, conditional on public member lookup; detect login walls at instance admission and retain scoped 403 handling.
3. **DiscourseJson** — strongest sampled claimed/control separation; still requires a per-instance status-pair check.
4. **MediaWikiJson family** — specific API markers are promising, but the live probes were one instance each and no control pairs.
5. **Gitea** — promising status pairs but independent verification incomplete because robots excluded two API paths.
6. **GitLab, MyBB, Invision** — positive identity checks may support found-only, pending instance evidence and a negative policy.
7. **Flarum, Discuz, SMF, phpBB, uCoz** — possible after marker alternatives, error-map, login-wall, redirect, or 403 behavior is explicit.
8. **Remaining engines** — low priority until the rule proves meaningful claimed/control separation. A 200 alone establishes neither identity nor account existence.

### Full 36-engine implementation ranking

The sample column is the number of distinct instances with live probes, followed by independently verified claims. For the other 31 engines, a single aliveness request is not an independent verification or a claimed/control pair. Every quality rating is a smoke-test or rule-shape assessment, not a guarantee.

| Rank | Engine | Enabled | Aliveness evidence | Check quality | Sample (instances; verified claims) | Reason |
|---:|---|---:|---|---|---|---|
| 1 | Discourse | 2,135 | 3 alive; 200/404 pairs | Conditional | 3; 3 | Largest volume; positive platform signal works, but missing/private is ambiguous; use found-only or map ambiguous absence to unknown. |
| 2 | XenForo | 1,395 | 3 alive; 200/404 pairs | Conditional | 3; 3 | High volume and verified pairs; only public lookup is safe. Login-wall markers were absent on 3 rechecked claims, not proven absent on all instances. |
| 3 | DiscourseJson | 1,230 | 3 alive; 200/404 pairs | Strong smoke | 3; 3 | Every sampled pair separated and every claim verified; status-only behavior still needs per-instance testing. |
| 4 | MediaWikiJson | 556 | 1 redirected | Moderate | 1; 0 | Specific JSON-text positive/absence markers; sample redirected and had no control pair. |
| 5 | MediaWikiJson/w | 211 | 1 redirected | Moderate | 1; 0 | Same structured rule; one redirected sample, no pair. |
| 6 | MediaWikiJson/wiki | 29 | 1 alive-looking | Moderate | 1; 0 | Same structured rule; one same-host redirect, no pair. |
| 7 | MediaWikiJson/mediawiki | 15 | 1 blocked | Weak | 1; 0 | Specific rule shape, but the only sample was 403-blocked. |
| 8 | Gitea | 717 | 3 alive; 200/404 pairs | Moderate | 3; 1 | Pairs separated, but two independent API verifications were robots-disallowed. |
| 9 | GitLab | 497 | 1 alive-looking | Moderate | 1; 0 | Positive profile marker supports found-only; no tested absence signal. |
| 10 | Invision | 176 | 1 same-host redirect; alive-looking | Moderate | 1; 0 | Username-bearing response could be identity-bound; no negative signal or pair. |
| 11 | MyBB | 139 | 1 alive-looking | Moderate | 1; 0 | Username-bound response field is promising; no pair tested it. |
| 12 | Flarum | 579 | 1 alive-looking | Moderate | 1; 0 | JSON-style marker and missing signal; no live control pair. |
| 13 | Discuz | 522 | 1 alive-looking | Moderate | 1; 0 | Multiple theme selectors need OR-list support; no pair. |
| 14 | SMF | 227 | 1 alive-looking | Moderate | 1; 0 | Absence text is specific, but guest-hidden and 403 cases need unknown semantics. |
| 15 | phpBB | 65 | 1 alive-looking | Moderate | 1; 0 | Login-wall text can be mistaken for presence; no wall/control test. |
| 16 | uCoz | 597 | 1 redirected off-host | Weak | 1; 0 | Multiple markers, guest gates, and username format need explicit handling; redirect is not account evidence. |
| 17 | MediaWiki | 93 | 1 dead / HTTP 500 | Weak | 1; 0 | Missing-user string is specific, but the only sample yielded no useful classification. |
| 18 | Wordpress/Author | 4 | 1 alive-looking | Moderate | 1; 0 | Profile marker and 404 message map cleanly, but no pair. |
| 19 | PeerTube | 400 | 1 alive-looking | Moderate | 1; 0 | Status-only API rule, no identity body predicate or pair. |
| 20 | Mastodon | 374 | 1 alive-looking | Moderate | 1; 0 | Status-only API rule; no pair. |
| 21 | Misskey | 382 | 1 blocked-looking | Weak | 1; 0 | POST shape is supported, but the HTTP 200 response looked blocked; no account evidence. |
| 22 | phpBB/Search | 1,329 | 3 alive; all 200 | Weak | 3; 1 | Highest remaining volume, but only 2/3 markers matched and the independently verified claim failed the markers. |
| 23 | vBulletin | 70 | 1 alive-looking | Moderate | 1; 0 | Localized absence strings exist; no positive/negative pair and error cases are untested. |
| 24 | phpBB2/Search | 2 | 1 alive-looking | Moderate | 1; 0 | Narrow positive and no-results strings; no pair. |
| 25 | Vanilla | 20 | 1 blocked-looking | Weak | 1; 0 | HTTP 200 did not validate its page-shell markers. |
| 26 | MOBA search | 17 | 1 alive-looking | Weak | 1; 0 | Search may return similar users; exact-result identity is not proven. |
| 27 | engineRedirect | 3 | 1 blocked | Weak | 1; 0 | Requires final-response-URL comparison, not supported as a generic verdict. |
| 28 | engine404 | 18 | 1 alive-looking | Weak | 1; 0 | Status-only 200 proves reachability, not account existence. |
| 29 | engine404get | 1 | 1 alive-looking after same-host 301 | Weak | 1; 0 | Status-only and unpaired; redirect is not identity evidence. |
| 30 | engine404message | 0 | Not sampled | Weak | 0; 0 | Definition exists, but no enabled instance or live evidence exists. |
| 31 | bbPress | 246 | 1 alive-looking | Weak | 1; 0 | Status-only 200; no identity or absence distinction. |
| 32 | BuddyPress | 73 | 1 alive-looking | Weak | 1; 0 | Status-only 200; no identity or absence distinction. |
| 33 | NodeBB | 75 | 1 alive-looking | Weak | 1; 0 | Status-only 200; no identity or absence distinction. |
| 34 | DLE | 242 | 1 blocked-looking | Weak | 1; 0 | HTTP 200 looked blocked; no identity evidence. |
| 35 | Chevereto | 20 | 1 blocked-looking | Weak | 1; 0 | HTTP 200 looked blocked; no identity evidence. |
| 36 | Lemmy | 142 | 1 dead / HTTP 502 | Weak | 1; 0 | Only sample was unavailable; classifier quality remains unmeasured. |

The full table contains 12,601 enabled instances. The top-five instance-class table above and this ranking use the same distinct samples; all untested parked/wildcard states remain undetermined.

## Integration design

### Change surface and concrete resolution step

No files are changed in this investigation. A scoped implementation would touch or add:

- Add `engine-templates.json` for a reviewed, finite set of declarative engine rules and `engine-sites.json` for individually approved `{engineRef, domain, urlSubpath}` instances and provenance. Do not vendor unreviewed upstream code or fetch rules at runtime.
- Add `lib/engine-resolver.js` with `resolveEngineReference(engineRef, instance, username)`. It validates the allowlisted engine ID and domain, applies only the engine's approved URL template and placeholders, then returns an ordinary concrete PROBE check (`url`, `apiUrl`, `checkMethod`, supported markers/request adapter, and provenance).
- Change `lib/config.js` to validate and load those two files, reject disabled/unknown fields and invalid domains, and expose only normalized instances.
- Change `lib/probe-engine.js`: call the resolver in `probe(site, username, ...)` before `doRequest`; pass the concrete check through the existing request and classifier path. Every redirect must continue through the existing network guard and identity check.
- Change `lib/classifier.js` only for approved extensions: array-valued alternatives, engine-scoped ambiguous-absence/login-wall/error semantics, `response_url`, and any narrowly reviewed 403 policy. Do not reinterpret a global 403.
- `source-request-adapter.js` can remain unchanged for the existing GET/HEAD/POST and bounded username-body templates; change it only if the approved declarative fields cannot be represented by its current allowlist.
- Update `BACKEND_SOURCE_ADAPTERS.md` with the engine-reference schema, supported substitutions, and unsupported behaviors.
- Change `scripts/sync-counts.js` and `test/source-count.test.js` only if the operator chooses to count engine instances; the generator's current public-count surface is `index.html`, `script.js`, `script.min.js`, `package.json`, `llms.txt`, `roadmap.html`, `blog/index.html`, and `blog/maintaining-a-source-catalog.html`. For a separate tier, add a separate count rather than changing the existing 318/500 claim.
- Add `test/engine-resolver.test.js` for valid domain/subpath expansion, unknown IDs/fields, malformed URLs, and template injection rejection; `test/engine-classifier.test.js` for OR markers, login-wall/private ambiguity, and every new reason code; and `test/engine-battery.test.js` for each battery fixture and the three-run evidence record.
- Add `test/engine-admission.test.js` for robots/liveness/parked/wildcard/pair outcomes and full-vs-found-only eligibility. Add sanitized source-derived `test/fixtures/engine-soft-404.html` and `test/fixtures/engine-identical-200.html`.
- Extend `test/probe-ssrf.test.js` for private DNS answers and private redirect targets; `test/redirect-classification.test.js` for identity loss and response-URL checks; `test/source-request-adapter.test.js` for any new approved request fields; and `test/classifier.test.js` for blocked/private/login/ambiguous outcomes.
- Extend `test/source-count.test.js` only if the separate engine-tier count or the existing public count changes.

The battery document is `docs/testing/battery-v1.md`; it must not be edited in this investigation. No executable battery script was found in this checkout, so its future path/owner must be named before the operator approves a versioned change.

`resolveEngineReference(engineRef, instance, username)` converts a reviewed engine reference plus a domain and optional validated subpath to one concrete check. The hook is `lib/probe-engine.js:probe`, before the request enters `doRequest`. Existing outcomes/reasons include `found` (`site_status_code_200`, `site_positive_message`, `adapter_json_positive`), `not_found` (`http_404`, `site_error_message`, `adapter_json_negative`), `blocked` (`blocked_http_403`, `blocked_http_429`, `redirect_bot_challenge`), and `unknown` (`site_positive_message_missing`, `site_expected_status_missing`, `adapter_json_inconclusive`, `redirect_auth_login`, `redirect_profile_identity_lost`). Proposed extension reasons, not current classifier behavior, are `engine_login_wall`, `engine_private_or_missing_ambiguous`, `engine_error_map`, and `engine_response_url_mismatch`. Status-only 200 currently yields `found`; engine admission must reject 200-for-everything rules rather than trust that default.

### Required extensions and engine counts

The counts below refer to the current **10** definitions marked "needs a small extension" in the mapping. Categories overlap.

| Extension | Engines | Count |
|---|---|---:|
| OR-lists for profile/absence message markers | Discourse, XenForo, phpBB/Search, uCoz, Discuz, SMF, vBulletin, phpBB | 8 |
| Convert Maigret `errors` map entries (flood control, bans, outage, guest restrictions) to `unknown` | phpBB/Search, phpBB, vBulletin, SMF | 4 |
| Explicit login-wall / guest-private markers return `unknown` | XenForo, uCoz, phpBB | 3 |
| Narrow engine-scoped `ignore403` policy; default remains `blocked` | XenForo, SMF | 2 |
| Treat Discourse "missing or private" as ambiguous `unknown` (found-only until then) | Discourse | 1 |
| Compare final response URL as the requested check's verdict (`response_url`) | engineRedirect | 1 |
| Search endpoint with exact-result identity; never accept similar results (`similarSearch`) | MOBA search | 1 |
| Map uCoz username regex semantics to a supported preflight rule | uCoz | 1 |

OR-lists and `errors` conversion have the broadest reuse. XenForo has no Maigret `errors` map; its specific issue is login-wall presence strings, alternative markers, and scoped 403 handling.

### Two-level admission bar

**Engine level — certify a template revision once, not every instance.**

1. Run deterministic positive and true-absence fixtures for the rule; include an actual source-derived soft-404 body captured from a random negative, sanitized, and served locally as HTTP 200 for every handle. The marker must not produce `found`. Add the battery's separate 200-for-everything fixture using that same source soft-404 body, not a generic page.
2. Verify blocked/challenge fixtures (401, 403, 429, 5xx) are never `not_found`; verify redirects that lose identity return `unknown` and identity-preserving redirects do not transfer a different account. Exercise the 32 KiB marker bound.
3. Add engine-specific ambiguity fixtures: XenForo and phpBB/uCoz login walls must return `unknown`; a Discourse "doesn't exist or is private" response must not return `not_found`, and a real private account must not be represented as absent. For Discourse, the first admitted mode should be found-only with all absence outcomes unknown.
4. Require a live template sample across 3 distinct, robots-allowed instances: at least 5 independently verified positives total and 3 high-entropy negative shapes, with positive re-check and interleaving. Run 3 times at least 1 hour apart, using the same fixed admission controls and final positive re-check as battery v1.0. A claimed handle present only in Maigret is not a verified positive.
5. Record the engine rule revision, fixture hashes, battery/spec/script hashes, each instance, and each outcome. Certification is for that exact declarative rule revision; a rule change reruns fixtures and regression tests.

**Instance level — cheap check for each candidate domain.**

- At admission, run one instance check: read robots.txt, require an allowed path, check liveness, and issue one independently verified claimed-profile request plus one high-entropy unclaimed control. Space requests to that host by at least 1 second. The pair also detects parked/wildcard pages that return 200 for everything (matching status/body or missing the claimed identity signal).
- If the pair is impossible, record the concrete reason (for example robots disallowance or no safe public check). The instance is `hold` and is not admitted until the operator approves a substitute; inability to test is not a pass.
- A **full** instance may claim `found` and `not_found` only if its certified engine rule passes the positive/control pair, the positive identity is verified, and the negative is a stable explicit absence. A **found-only** instance may claim `found` only; controls must consistently return `unknown` or error, never a clean `not_found`. Discourse is found-only until private/missing ambiguity is safely resolved.
- This instance check is one run at admission, with at least 1 second between requests to a host; it does not have the battery's three one-hour-spaced runs. Do not imply it is a battery-v1 pass.

### Retirement and re-verification

At nightly, recheck each admitted instance's allowed path, liveness, one known positive, and a newly generated high-entropy negative; compare identity markers and response fingerprints to detect dead, parked, wildcard, or changed pages. The battery plan's nightly adds fresh negatives, rechecks fixed positives, and requires one canary per egress path. On a free-path canary pass, three consecutive wrong control verdicts may create an operator demotion proposal; a failed path canary discounts that night, while blocked, observation-error, or needs-seeding outcomes pause the counter. Revalidate stale positives independently before counting a miss. Do not auto-edit the catalog.

If every one of 12,601 candidate instances were later admitted and monitored individually, this implies substantial nightly volume (at minimum one negative per instance, plus positive and robots/liveness checks). Capacity and per-host throttling need an operator review before scaling; engine certification alone does not retire per-instance drift. This investigation used local egress only; production egress remains unverified.

### Security for engine-supplied domains

Treat every engine-supplied domain, path, and response as untrusted, at least as strictly as bespoke catalog entries. Require normalized HTTP(S) domains; reject private, loopback, link-local, reserved, and non-routable addresses at DNS resolution and on every redirect. Keep the existing redirect hop cap and identity-retention rule. Do not follow robots redirects blindly; re-check the destination's robots policy and SSRF guard. Never use 200 alone to admit a wildcard or parked domain: compare claimed and high-entropy control responses and require identity evidence. Treat response bodies as hostile text, never execute or render them, and preserve the existing response-size cap and blocked-status handling.

### Decision for the operator: counting toward 500 and battery version

**Counting options (not yet approved):**

1. **Count each admitted instance.** Public count starts at 318 and becomes `318 + number of individually admitted instances`; 182 additional instances would reach 500. A claim of 500 would mean 500 active checks, not 500 engine templates. Do not add all 12,601 candidate records automatically.
2. **Count engine definitions.** At most `318 + 36 = 354`; this counts reusable rules as if they were live sources, misstates user-visible coverage, and still falls short of 500.
3. **Separate engine-backed tier (recommended).** Keep the existing public 318/500 measure unchanged; show an explicitly separate count of admitted engine-backed instances and label them found-only/full. Promote an individual instance into the existing count only after the operator approves its admission bar.

**Battery choice (not yet approved):** Battery v1.0, derived from plan v1.4, requires 5 positives, 3 negatives, and 3 free-path runs at least an hour apart. The brief cites plan v1.3. A one-run instance check changes the pass bar, so it cannot silently be called a v1.0 pass. Operator must choose either (a) approve a separately named, versioned engine-instance variant with its own scope/evidence limits, or (b) amend the battery/plan and bump the version before admission (a changed pass/fail bar implies a major bump under the existing version rule). Resolve the v1.3 versus v1.4 reference at the same time. Neither document is changed here.

**Operator decision list:**

- Confirm whether work may proceed using the refreshed Maigret snapshot: no hash-specific approval was recoverable from the available message or log history.
- Choose the public-count policy: recommended separate engine-backed tier; do not count raw candidate records or engine definitions as live checks.
- Choose the engine-instance evidence bar: approve a separately versioned variant or amend the battery/plan; resolve the v1.3 versus v1.4 reference.

## Licensing

Maigret is MIT-licensed, Copyright 2020-2026 Soxoj. The standalone mapping includes the copyright and permission notice because it reproduces engine definitions. Preserve the notice and license with any future copied definitions; review the exact upstream license at the pinned source revision before distribution.

## Deliverables and limitations

- Maigret engine capability mapping: all 36 engine definitions, counts, check definitions, PROBE compatibility, evidence links, and quality.
- This report: integration recommendation, live sample summary, ranked priorities, and admission design.
- The raw sampling log remains in local session storage and is intentionally not linked or copied; it contains usernames. Neither deliverable contains sampled usernames.
- The engine labelled "MOBA search" in the tables is named descriptively; its upstream identifier matched a sampled hostname and is omitted for privacy.
- No repository files changed. No catalog import, test-plan edit, PR, merge, or deployment was performed.

---
*Saved by Muse from the revised (v2) Phase 1 deliverable pasted by the operator, 6 Dec 2026. Supersedes the v1 report saved earlier the same day. The companion mapping file lives in Copilot's session workspace on the laptop.*
