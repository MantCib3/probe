# Maigret engine integration: Phase 3b

**Status:** implementation branch for review; no engine instances are active. No live or paid requests, admissions, user-facing catalog/public-count changes, or deployments were made.

**Base:** `a2fcf92828973748c364612469aa9bb532574557` (pinned staging snapshot). The branch templates are disabled by default.

## Sharding and current operations

The existing private `probe-lab` observer has a deterministic five-day rotation: 43 tier-1 entries run nightly; the remaining active entries are distributed across five slices. On the pinned catalog (318 active entries: 274 automatic and 44 manual), the slice sizes were 52, 54, 57, 65, and 47. The Dec 6 plan selected 108 entries, 90 automatic and 18 manual.

The latest nightly observer run (#6, Dec 6) completed its sharding pass in 2,244 seconds, but the workflow failed because `lab-regression-tests` failed. The latest fully successful scheduled workflow was Dec 3. The local daily task failed preflight with `spawnSync git ETIMEDOUT` and did not reach sharding. A separate full campaign last persisted state on Nov 30; it is not the battery v1.0.

The operator-approved engine cadence is a weekly light check and a monthly full battery. `lib/engine-maintenance.js` computes deterministic weekly and monthly slices. The private lab nightly invokes the maintenance entry point only when `PROBE_ENGINE_EGRESS_ENABLED=1`, and skips it for quick runs. It is off by default.

## Templates, resolution, classification, and count gate

- `engine-templates.json` defines DiscourseJson as found-only and XenForo as full. Both templates are `enabled: false`; `engine-sites.json` has no instances.
- Every instance must be explicitly approved, automatic, free-path, and battery-passing. The gate requires five distinct known positives (at least two independently verified among the five actually scheduled), three negatives, three final-positive re-checks, three rounds at least one hour apart, a full pass within 35 days, and a light pass within seven days. Admission also pins the current battery spec and script hashes and requires current sanitized source-derived soft-404 or hard-404 contrast evidence and 32 KB marker-position evidence. Blocked-response and lost-identity redirect evidence are optional, but validated when supplied. One-run checks cannot count.
- DiscourseJson maps `.json` 404/410 to `unknown`; a 200 only counts as found when `/user/username` exactly equals the requested name. XenForo login-wall and configured error markers map to `unknown`; its alternative positive markers still require a matching same-origin member link inside a member/profile container. Absence markers can produce `not_found`.
- XenForo's member-link DOM rule is a conservative implementation contract based on the upstream rule shape, not a source-derived live fixture. No instance is enabled until sanitized response bodies confirm it.
- Records with unsupported overrides are held out of runtime and counts; malformed supported overrides fail validation. Cross-engine duplicate hosts fail validation. Overrides must be explicitly listed by the template.
- Engine results use the existing `forum` category, displayed as **Forums and communities**. No public catalog entry was added.
- `scripts/sync-counts.js` includes only current admitted automatic entries and does not double-count a registry entry after it is promoted to a static entry with `engineProvenance`. Stale promoted entries are excluded. The current public count remains 318 total / 274 automatic / 44 manual.

## Robots, network safety, and request ledger

The normal request path retains the existing connect-time `publicLookup` SSRF guard and `agent: false`. For engine entries it sends the explicit `PROBE` user-agent used when selecting robots groups, requires a fresh, origin-bound cached robots policy before sending a request, checks each path (including same-origin redirects), spaces requests to the same host by at least one second, logs each HTTP attempt before sending, suppresses status-based retries, and holds cross-origin redirects. The persistent JSONL ledger omits handles, URLs, response bodies, and hostnames; it records opaque instance ID, engine, egress path, operation, status class, and timestamp.

Limits enforced by the ledger are 100 requests per instance/host per rolling 30 days, one-second persisted per-instance spacing, plus an operator-configured global daily cap. Exclusive file locking serializes quota reservations and retries brief contention; stale lock files and pending outcomes older than two minutes fail closed and need operator recovery. The configured ledger must be on durable storage shared by every egress replica and must support exclusive file creation. To initialize it, set `PROBE_ENGINE_LEDGER_PATH` to an absolute persistent path and run `node scripts/engine-ledger-init.js`; initialization never overwrites an existing file, and a missing previously initialized ledger pauses egress. Enabling egress also requires explicit `PROBE_ENGINE_EGRESS_ENABLED=1`, absolute paths for `PROBE_ENGINE_LEDGER_PATH` and `PROBE_ENGINE_ROBOTS_CACHE_PATH`, and a positive `PROBE_ENGINE_MAX_DAILY_ATTEMPTS`. These settings are absent by default. A failed/missing ledger or robots policy stops the check.

The off-by-default `node scripts/engine-robots-refresh.js` job refreshes robots policies for enabled, admitted sources. It uses HTTPS with the honest `PROBE` user-agent, the connect-time `publicLookup` SSRF guard, bounded response size and redirect count, destination-origin policy checks, 24-hour cache expiry, and atomic cache replacement. Missing `404`/`410` policies allow access; other unavailable, blocked, malformed, oversized, private-target, or destination-policy failures fail closed. Attempts, including local rejections and the single network-error retry, are recorded before sending or proceeding. The durable ledger enforces 100 attempts per instance and opaque hostname key per rolling 30 days, one-second host spacing, and the configured global daily cap. The private lab runs robots refresh before engine maintenance when the feature flag is enabled; no active instances exist by default.

The battery runner writes each attempt before the production adapter invokes the guarded PROBE request path. The adapter verifies the pending ledger reservation and the exact engine-derived control path, uses no credentials or retries, and holds every redirect rather than sending an unlogged second request. Two blocks from the same host stop battery egress. Its evaluator cannot pass without the required sanitized fixture evidence and current spec/script hashes.

The maintenance entry point requires the existing egress flag, absolute `PROBE_ENGINE_LEDGER_PATH` and `PROBE_ENGINE_ROBOTS_CACHE_PATH`, and a positive `PROBE_ENGINE_MAX_DAILY_ATTEMPTS`. It also requires absolute `PROBE_ENGINE_CONTROLS_PATH` and `PROBE_ENGINE_MAINTENANCE_STATE_PATH`. The controls file must exist outside both worktrees; restrict its filesystem access to the operator. Its JSON schema is `{ "schemaVersion": 1, "instances": { "<instance-id>": { "positiveControls": [...], "negativeControls": [...], "edgeProbe": {...}, "fixtureEvidence": {...} } } }`. Control objects use `id`, `handle`, and the exact path-and-query generated by the instance check template; positives also need `independentlyVerified` flags, negatives need `kind: "high-entropy"`. Fixture evidence has the shape enforced by `validFixtureEvidence` in `lib/engine-catalog.js`. Never commit this file or put its contents into logs.

The maintenance entry point consumes the fresh cache produced by the preceding refresh job; it does not fetch robots itself. The state path's parent must already exist and be private and durable. An exclusive `<state>.lock` prevents concurrent scheduler runs; remove a stale lock only after verifying no run remains active. Completed passes are stored there for scheduling only, not applied to the registry or admission provenance. A full pass also satisfies that day's light check; failures and interrupted batteries do not advance recency. Full-battery rounds are interleaved across due instances, at least one hour apart; a given battery therefore takes at least two hours, and the nightly's overall budget can leave later work uncompleted. Recency state does not update runtime admission: promotion, admission and any provenance update remain operator actions. Changing the battery runner changes its script hash, so existing admission evidence must be revalidated rather than silently reused.

## Battery and maintenance volume

The battery plan uses the corrected 2+2+1 allocation for the five positives; at least two must be independently verified. Each round tests all three high-entropy negatives and ends with a positive re-check. A separate fourth-handle edge probe is logged but excluded from the verdict. The plan totals 17 verdict checks plus one edge probe (18 attempts), before any robots refresh.

For capacity planning, a weekly light check is budgeted at two requests per instance (robots refresh if due plus one known-positive/liveness check; a synthetic absent handle may be used only when no positive control exists). A monthly battery is budgeted at 18–20 attempts, allowing for robots/liveness overhead.

| Admitted instances | Weekly light slice | Monthly full slice | Average light requests/night | Average full requests/night | Average total/night |
|---:|---:|---:|---:|---:|---:|
| 250 | 35–36 | 8–9 | 71.4 | 150–166.7 | 221.4–238.1 |
| 950 | 135–136 | 31–32 | 271.4 | 570–633.3 | 841.4–904.8 |

This keeps the expected per-instance monthly monitoring load below the 100-attempt rolling limit (about 27–29 requests, before exceptional retries). Engine tests currently use zero retries.

Each user search adds approximately one outbound request per eligible engine instance before redirects; at the two requested scales that is about 250 or 950 additional requests, plus the 274 existing automatic-source checks (about 524 or 1,224 total). Up to three same-origin redirect hops can add requests, with a four-attempt per-scan engine cap. Existing deadlines and concurrency are 15 seconds and 20 probes. If every automatic check timed out at the full deadline, an upper bound is about 405 seconds for 524 checks and 930 seconds for 1,224 checks. These are code-derived worst cases, not measured latency; no production-egress measurements were made.

## Paid assist, metadata, promotion, and discovery

- The free/paid comparison helper is disabled unless explicitly enabled with a cap and injected transports. It compares only status and duration; no Zyte client, credentials, or paid path is wired in. A paid result never satisfies admission.
- Phase 3a request logs retain response byte counts and hashes, not bodies. Therefore profile-field safety, membership visibility, and PII leakage cannot be demonstrated from the pilot. Engine sources currently return no profile metadata and trigger no metadata follow-up request. Source-derived sanitized fixtures were not fabricated.
- Promotion is an explicit helper: it creates a normal catalog entry, preserves mode, battery version, rounds, and recency in `engineProvenance`, and removes the dynamic registry record. Count logic deduplicates during the transition. No instance has been promoted.
- Status-only engines remain out of scope for active templates. The following are the exact predicates proposed for later resolver work; **the endpoints and response paths are design targets, not verified Maigret contracts**:

  | Engine | Required identity predicate | Candidate reserved paths/names to reject before probing |
  |---|---|---|
  | Gitea | `/api/v1/users/{name}` must return exact `login` plus a stable `id` | `admin`, `explore`, `orgs`, `repo`, `login`, `register` |
  | GitLab | `/api/v4/users?username={name}` must contain an object whose `username` exactly matches | `admin`, `dashboard`, `explore`, `groups`, `search`, `users` |
  | bbPress | A member object must match exact `user_login` and stable user ID | `admin`, `forums`, `members`, `topics`, `wp-admin`, `wp-login.php` |
  | BuddyPress | A member object must match exact username and stable member ID | `activity`, `activate`, `groups`, `members`, `register`, `wp-admin` |
  | NodeBB | `/api/user/{name}` must return exact `user.username` plus a stable user ID | `admin`, `categories`, `groups`, `login`, `popular`, `recent`, `register`, `search`, `tags`, `unread`, `users` |
  | Chevereto | A user object must match exact username and stable user ID | `admin`, `dashboard`, `explore`, `login`, `register`, `search` |
  | Mastodon | Account lookup must match the exact local `acct` and instance host | `about`, `admin`, `auth`, `explore`, `inbox`, `login`, `oauth`, `settings`, `share`, `tags`, `web` |
  | PeerTube | Account lookup must match exact account `name` and host | `about`, `accounts`, `admin`, `channels`, `login`, `register`, `search`, `signup`, `videos` |
  | Lemmy | User lookup must match exact `person.name` and actor host | `comment`, `communities`, `inbox`, `instances`, `login`, `modlog`, `post`, `signup` |

  These prefilters are candidate path words, not evidence that every listed path returns HTTP 200 on sampled instances. Before any template is enabled, verify the documented endpoint, exact response field, and reserved routes against the pinned source rule and sanitized fixtures. A reserved-name match is always held; it is never sufficient evidence for either verdict.
- Engine discovery is a proposal only: periodically diff the pinned Maigret engine set and existing forum/community catalog, deduplicate by canonical host, reject disabled or overridden records until their override is supported, require a public unauthenticated endpoint and exact identity predicate, then send candidates through the same admission battery. Discovery never auto-adds or counts a candidate.

## Approval and remaining work

No production requests were sent. The initial production-egress canary still needs an operator-approved cap; no recurring search or maintenance cap has been approved. A proposed one-time canary is **300 free-path attempts total**, including robots reads and local failures, with no paid requests. At the 950-instance planning scale, maintenance alone averages up to about 905 requests/night, and user searches add up to 950 per search; the recurring daily cap must therefore be set separately from observed traffic and an approved canary.

Before any instance can be enabled:

1. Capture and sanitize source-derived DiscourseJson and XenForo response bodies using an approved cap; verify exact identity/absence markers and metadata behavior.
2. Provision and verify private controls, persistent ledger, maintenance state, robots cache and shared global egress budget across replicas; ensure the nightly has sufficient time for the desired number of full batteries.
4. Approve an initial canary cap and, after measuring traffic/latency, a recurring production cap.
5. Promote instances only after their battery passes; update the public count only from the freshness-gated count script.
