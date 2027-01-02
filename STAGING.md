# Brief B operator gates

## Opt-in rich clues

The authenticated staging probe accepts `captureRichClues: true` for a GitHub
or Keybase scan. GitHub requires a found, identity-matched public API response,
then makes at most one guarded request to the
[public social accounts endpoint](https://docs.github.com/en/rest/users/social-accounts#list-social-accounts-for-a-user).
It examines at most 100 records, emits at most 12 public self-asserted links,
and does not fetch or scan those links. A handle is supplied only for a
recognized service and single-component profile path. HTTPS, public-host and
sensitive-host suppression apply. Pagination beyond the first page is not
retrieved, so the total denominator is unknown.

Keybase extracts up to 12 public claims only if the existing, identity-matched
lookup response already contains `proofs_summary.all`. The current catalog
requests `fields=basics`, so proofs may be absent and this path does not
guarantee collection; it does not change the lookup or fetch proof URLs.
The separate Keybase work remains responsible for its API and display gap.

For an explicit public SSH comparison, send the staging probe an `sshMatch`
object containing `left` and `right`, each with only `provider` (`GitHub`,
`GitLab`, or `Codeberg`) and `username`. It fetches at most two fixed-host
public `.keys` endpoints, with no redirects; each response is limited to 64 KiB
and 64 lines. It compares structurally valid RSA, Ed25519 and NIST ECDSA
public keys and returns fingerprints only, not key material. Other key types
are not covered; an empty result is not proof of no shared keys. Matching
published keys are a key-control clue, not proof of control or person identity.
No key material or request is stored by this feature.

Both operations share the staging handler's two concurrent requests and
hourly limit; at most four new outbound requests can be in flight per host
through this handler. Each has a five-second timeout and public DNS guard.
Clues are unscored and do not alter any scan verdict or evidence. No discovered
handle is automatically probed. These operator-only API paths do not add a
browser panel or change production or paid behavior.

These are operator-only dashboard actions, not completed by this change. Do not
share secret values, monitor URLs, or screenshots. Paid features remain disabled;
do not change repository visibility or run campaigns to validate these changes.

Before any staging-to-main merge:

1. On production, confirm `NODE_ENV=production`, `TRUST_PROXY=1`, and
   `NODE_VERSION=24.11.1`; remove the dead `CF_FRONTEND` typo. Set
   `CF_FRONTED=1` only if Cloudflare actually proxies the production domain.
   Confirm production `TURNSTILE_SECRET` and, after checking the domain,
   configure `TURNSTILE_HOSTNAMES` for its production hostnames.
2. On staging, remove `RESEND_KEY`; confirm `TRUST_PROXY=1` and
   `PROBE_STAGING=1`. Create a separate staging Turnstile widget and a separate
   Resend key; configure `TURNSTILE_SITEKEY`, `TURNSTILE_SECRET`,
   `TURNSTILE_HOSTNAMES`, `RESEND_API_KEY`, `RESEND_FROM`, and `RESEND_TO`.
   Do not reuse production secrets. The email-recovery migration is separate.
3. Record whether each Render service is blueprint-managed, and check any sync
   will preserve `sync: false` values. If not blueprint-managed, set the health
   check path to `/version.json` in the service settings.
4. Run `node scripts/env-check.js production` or `node scripts/env-check.js
   staging` in the corresponding service environment, or compare the profile's
   names with the dashboard if a shell is unavailable. The checker only checks
   names, not values; `NODE_VERSION` is required even if platform-injected.
   Record pass/fail without values. Missing `NODE_ENV` is configuration drift,
   not a fail-open. An incorrectly configured proxy trust mode can make visitors
   share one IP limit or allow spoofing.
5. After the changes are deployed with operator approval, verify production and
   staging scans separately, including the real staging Turnstile widget and
   the `aux` action, and confirm staging contact delivery. These real-provider
   proofs have not been performed. Automated tests do not require live Siteverify.

### PAID-ENABLE-GATE operator items (pending)

The full checklist is in BILLING_SETUP.md ("PAID-ENABLE-GATE"); the
verdict there is NOT READY TO ENABLE and paid stays disabled. These
staging-side proofs are operator-only and remain pending until the
operator performs and dates them; automated tests do not evidence
any of them:

- **Alert demonstration — pending.** Log lines such as
  `ALERT_EMAIL_FAILED` are not a proven alert channel. The operator
  must verify the Resend sending domain for `RESEND_FROM`, trigger
  a test operator alert to `RESEND_TO` through the staging alert
  path, confirm inbox receipt, and confirm a recovery email
  reaches a user address. Record the date and pass/fail in
  BILLING_SETUP.md; until then, do not describe alerts as proven.
- **Staging test-mode prefix check — pending.** Confirm by prefix
  class only that staging Stripe keys are test mode (`sk_test_`,
  `whsec_`); if a live key is present, stop and rotate before any
  paid work. Never record key values.
- **Radar, fees and end-to-end — pending.** Radar rules record and
  dashboard proof, Stripe fee verification for the USD 5 pack, the
  migration preflight attestation and the staging test-mode
  end-to-end run (including the rollback webhook drill) are all
  operator items in BILLING_SETUP.md, as is the final enabling
  decision. Live keys require an explicit code change plus that
  decision; they are never a flag flip.

Railway's documented commit variable is `RAILWAY_GIT_COMMIT_SHA`:
[Railway variables](https://docs.railway.com/reference/variables). On Railway,
set `TRUST_X_REAL_IP=1`: its edge overwrites `X-Real-IP` with the client IP.
Do not set `CF_FRONTED`, since the directly reachable origin makes
`CF-Connecting-IP` spoofable. `TRUST_PROXY` is not required on Railway.
Railway is not considered proven until 14 days including a restore and a
rollback.

| Deployment | Client IP trust flags |
| --- | --- |
| Render behind Cloudflare | `CF_FRONTED=1` and `TRUST_PROXY=1` |
| Render without Cloudflare | `TRUST_PROXY=1` only |
| Railway | `TRUST_X_REAL_IP=1` only; never `CF_FRONTED` |
| Direct/local | None of the three |

Use the Cloudflare mode only when requests cannot bypass Cloudflare and supply
their own `CF-Connecting-IP`. Header precedence is `CF-Connecting-IP`, then
`X-Real-IP`, then the rightmost `X-Forwarded-For` entry, then the socket
address. Each header is considered only when its flag is enabled.
Changing actual Render or Railway environment values is a separate operator
action after this code and documentation land; this change does not modify them.

### Guarded dispatch and private conversion

Manual dispatch is the approval act, by the operator or an explicitly
authorized delegate. `expected_commit` must be the full reviewed deployed SHA,
matching the workflow ref; `confirm` is `RUN-CENSUS` or `RUN-CONTROLS`.
Validation precedes checkout and secret use. The seven-day audit artifact
records a numeric actor ID, validated inputs, a numeric-repository GitHub API
run link and job status before audit upload; GitHub run history provides
attribution. The future dashboard must
add its own append-only audit store. The staging key and controls manifest
remain repository secrets; verify their scope and do not reuse a production key.
The census uses the workflow's permission-limited GitHub token.

The operator must inventory push access, secret locations, and protections.
After the workflows are available, prove wrong confirmation and mismatched SHA
fail before campaign work. GitHub requires dispatchable workflows to exist on
the default branch; these workflows are absent from current `main`, so real
dispatch proof is blocked until that prerequisite is resolved without deploying
or changing main prematurely. This proof and the pre-merge env work are gates
for the staging-to-main decision. CI and operator discipline are not technical
branch protection. No dispatch or source probe was run for this change.

The dashboard may be a follow-on: operator-only strong identity, server-side
validated dispatch with a minimally scoped credential, append-only audit,
account billing/minutes and nightly/staging status, with no production mutation
or secret-value display. Do not convert private until dispatch proof and the
dashboard are operational, hosting/private checkout compatibility is verified,
and the operator records a choice of trimmed-free, Pro, or accepted overage.
Previously public history cannot be made unpublished.

### Account Actions ledger

An operator with appropriate read access may run
`node scripts/actions-minutes.js <account> [included-compute-credit-usd]`
with `GITHUB_TOKEN` supplied through their own secure environment. Do not share
the token. GitHub's account-level billing summary is authoritative and includes
usage beyond these repositories. The two repository workflow breakdowns are
estimates, not billed minutes: they include public/self-hosted jobs, exclude
runs created before the calendar month, and flag incomplete jobs. The calendar
month may differ from the billing cycle. Unknown compute SKUs suppress threshold
warnings until reviewed; absent allowance means no threshold warnings.
The supplied dollar credit produces 50/80/95% warnings against known gross
compute cost, not a fixed minute quota. Gross costs can include usage that is
not eligible for the credit, so these warnings are not an authoritative credit
balance. Verify current plan, billing cycle,
usage, payment method and spending limit in GitHub; validate ledger numbers
while still public. See [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
and [billing usage API](https://docs.github.com/en/rest/billing/usage).

### Production secret hygiene

The operator should remove `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`ZYTE_API_KEY`, `ZYTE_STATS_API_KEY`, `PAID_ORIGIN`, `PAID_RATE_CONFIG_PATH`,
`PROBE_CAPTURE_SECRET` and any other `PAID_*` names from production if present.
If `DATABASE_URL` is present, stop and confirm no live dependency before
removing it. Confirm the staging-only and guarded flags listed in
`scripts/env-check.js` are absent from production. Check staging Stripe mode by
prefix class only; if live, stop and rotate to test mode before paid work.
After approved deployment, verify a production scan, disabled paid endpoints,
and the production env check; record names and dates, never values. Do not
remove staging sandbox keys or rotate production Turnstile/Resend here.

# Isolated Render testing

## Suppression and retention operator gates

Before advertising the removal process, the operator must configure
`SUPPRESSION_HMAC_KEY` and `SUPPRESSION_HASHES` (possibly empty) on production
and staging and confirm the configured startup log. An optional
`SUPPRESSION_FILE` points outside the repository to newline-separated digests;
the file is checked at most once per minute. Invalid entries are counted only.
A list without a key is an error and suppression is off. File read errors are
logged; checks fail closed until the configured file can be read again.

Generate and back up a long-lived key of at least 32 random bytes in the
operator's secret manager. Losing it orphans the list; rotation requires
recollecting and re-hashing requests. Use `node scripts/suppression-hash.js
--help` for stdin-based digest generation; arguments can remain in shell
history. Values and usernames must not be put into the repository or PR.
Normalization lowercases usernames, which can over-suppress case-sensitive
sources. Operator lab and staging measurements bypass suppression. Link-only
pivots and direct URL captures cannot enforce username suppression.
Because dork results cannot be reliably restricted to one source, a
source-scoped entry suppresses the entire dork lookup for that target.

The explicit skipped/error result reveals a suppression exists; operator
confirmation is required. The operator must approve the privacy wording and
response targets before merge, and perform an owned synthetic request drill
before advertising the surface. The scheduled database scrub logs delayed
terminal and 90-day ceiling counts; these logs are not a proven alert channel.
`npm run billing:scrub` runs one pass against the configured database.
Migration 011 is reserved for email recovery; this change uses 012.

This private repository starts from PROBE commit `0cba21b`. Its test harness is
not deployed to the main production service. Detection, deadlines, username
rules and detection use the production functions. Source and metadata changes
in this repository are staging candidates, not production releases.
The harness bypasses frontend CAPTCHA only for
authenticated, catalog-bound single-source tests; it does not test the public
scan UI, its scheduling, CAPTCHA or scan rate limits.

Deploy the Render Blueprint in [render.yaml](render.yaml) with **Free** compute.
Keep `NODE_ENV=production`, `PROBE_STAGING=1`, and `TRUST_PROXY=1`.

The selected indexed-trace lookup is off by default. To enable it on staging,
set `PROBE_INDEXED_SEARCH_ENABLED=1` and provide `BRAVE_SEARCH_API_KEY` in the
environment. Brave is the default provider. To explicitly use the Exa adapter
instead, set `PROBE_INDEXED_SEARCH_PROVIDER=exa` and `EXA_API_KEY`. Keys remain
server-side. Enabling either provider may incur charges; do not enable it without
the operator's approval. The separate selected-engine dork search is unchanged.
Both adapters return only attributable URL/snippet observations, not negative
evidence; the total indexed coverage is unknown.
The Blueprint pins Node to `24.11.1`, matching the local baseline runtime.
Runtime files use LF line endings so Windows and Linux byte hashes agree.
`STAGING_PROBE_KEY` is generated by Render; store it only in secret storage and
send it as an `Authorization: Bearer` header, never in a URL or tracked file.
A missing/short key makes staging startup fail. With staging disabled, both
test routes return 404.

- `GET /api/staging-health` returns authenticated runtime hashes and the Render
  commit, region (when available), and provider.
- `POST /api/staging-probe` accepts JSON `{"site":"GitHub","username":"example"}`.
  It allows only automatic catalog entries and validated usernames, not
  arbitrary URLs. The JSON limit is 2 KB and body timeout is five seconds.
- Blocker census mode: the same route accepts
  `{"census":{"url":"https://…","username":"x","method":"GET","variant":"honest"}}`.
  The URL must be HTTPS on a registrable domain of an active catalog source,
  with no port or credentials. Redirects are not followed. It returns only the
  structured signals from [tools/census-observe.js](tools/census-observe.js)
  (status, redirect class, anti-bot vendor fingerprint, title, canonical,
  JSON-LD types, size, hash and username reflection), never the body.
  `variant: "browserlike"` is a diagnostic override. Normal requests currently
  use browser-style headers by default; some source adapters explicitly use
  the PROBE user-agent. Do not describe the default as honestly identified.
  Census requests share the same in-flight and hourly limits. The lab's
  `src/blocker-census.js` drives it; this mode is never ported to production.
- Tests have a global maximum of two in-flight requests and 120 attempts/hour.
  Requests over those limits return 429 with `Retry-After`.
- Results are returned with no-store headers. The harness does not persist
  profile fields, usernames, response bodies or authorization headers by default.
- An authenticated lab request may explicitly set `captureLabBody: true`.
  The response then carries a separate base64 `labBody` only for `found` and
  `unknown`; it never becomes a public scan result. The direct cap is 1 MiB,
  with completeness and cap-truncation flags. Capture uses the original
  classifier input and existing request deadline. After the verdict is ready,
  the remaining capture has at most ten seconds.
- Nightly lab view: `POST /api/staging-lab-report` (same bearer key, JSON up to
  256 KB) stores the lab's nightly summary in the separate `probe_lab` schema of
  `DATABASE_URL` (kept in memory if the database is unavailable). `GET /lab`
  shows it behind HTTP Basic auth: any username, password `LAB_VIEW_PASSWORD`.
  Both return 404 unless `PROBE_STAGING=1` and `LAB_VIEW_PASSWORD` is set.
  Ten wrong passwords from one address lock it out for 15 minutes.
- The original `/api/lab-probe` stays disabled in production. Public scans
  still fail closed without a separately configured Turnstile secret.

Run `node --test test/staging-probe.test.js` for harness regressions.

### Public auxiliary endpoints

The public phone data panel can additionally consult Google libphonenumber
prefix datasets. It is enabled automatically for a verified staging deployment
(`PROBE_STAGING=1` with a matching staging service identity in production), or
explicitly by `PROBE_GOOGLE_PHONE_ENABLED=1`. Only calling codes **+1 and +61**
are currently allowlisted; other codes report not wired. No phone number is
sent upstream: the server fetches fixed, commit-pinned English carrier and
geocoding files and the time-zone map from `raw.githubusercontent.com`.
The Apache-2.0 licensed data is © the libphonenumber authors; see
https://github.com/google/libphonenumber and
https://www.apache.org/licenses/LICENSE-2.0. Responses include the pinned
revision, snapshot date, fetch time, per-file SHA-256 and row count.

The in-memory cache refreshes after 24 hours, retries failures after five
minutes, and refuses data fetched more than 45 days ago. The first lookup
returns unknown while a background fetch runs. Fetch freshness does not mean
the pinned snapshot or underlying source observations are current: maintainers
must periodically update the revision, and the time-zone source notes that
its underlying statistics date from 2018. A missing match is unknown, not
proof of absence. Carrier labels refer to original allocation, not necessarily
the current carrier after porting; area and time-zone hints do not locate the
device or identify a subscriber. These are prefix lookups, not a complete
implementation of Google's number-type-aware mapper.

ACMA and NANPA number-allocation archives use fixed HTTPS URLs and are enabled
in staging or by the explicit `PROBE_PUBLIC_ACMA_ENABLED=1` /
`PROBE_PUBLIC_NANPA_ENABLED=1` operator flags (the latter are production
opt-ins). ZIP downloads are capped at 120 MiB; CSV expansion is capped at
512 MiB and 250,000 rows, parsed in a time-limited worker, and cached only as
normalized rows with source URL, fetch time and SHA-256. Data older than 45 days
is reported unknown. A schema mismatch or invalid range is surfaced as a
refresh error, not interpreted as an allocation. The fixed NANPA URL is
`https://reports.nanpa.com/public/CoCodeAssignment_Utilized_AllStates_Public.zip`;
the ACMA URL is `https://www.thenumberingsystem.com.au/download/EnhancedFullDownload.zip`.
Live vendor headers and reuse terms have not been independently verified in
this environment; fixture headers are invented examples, so these parsers are
not production-readiness evidence.

The research panel opens manual links directly. The separate quick, email,
phone and domain APIs also return links only; they do not check whether an
account exists or make upstream lookups. Quick uses `username`; the other
three use `q` and preserve their SSE start/result/done format.

These four APIs require a fresh `cf-token` for the `aux` Turnstile action.
Configure `TURNSTILE_HOSTNAMES` for the deployment: the aux gate fails closed
without an allowlist and requires the exact action and an allowed hostname.
Direct research links do not call these APIs. Dork-search and link-preview
do not require per-request Turnstile; they remain protected by the limits.

Public auxiliary requests share a 160-unit-per-hour IP budget. The weights and
per-endpoint hourly limits are quick 8/15, email 6/15, phone 3/20, domain 4/20,
dork-search 2/40, and link-preview 1/150. In-flight capacity is 24 units
globally, with at most 8 units and 4 requests per IP. Billing keeps its
separate existing 200-request hourly bucket. These are conservative admission
weights, not a count of upstream requests made by the link-only APIs.

### One-session guarded census on ephemeral staging

An authenticated `/api/staging-probe` request may set `guardedCensus: true`
with a catalog `site`, `username`, `campaignId` and `instanceId`, only when
`PROBE_GUARDED_CENSUS=1` is explicitly configured on staging and a one-shot
campaign has been started. This opt-in uses the production
classifier but checks robots for the profile and actual request paths before
each outbound GET. It holds non-GET requests, credentialed sources,
cross-origin redirects, unavailable or disallowing robots policies, and
private targets. Follow-up profile requests and body capture are disabled.
Held requests return an explicit `staging_guard_*` reason, not a block.
Normal scans and the existing staging modes do not use this guard.
Authenticated staging health includes the three `guardedCensus*Sha256`
helper hashes and the campaign's random process identity so an operator can
verify the deployed code and detect restarts.

The guard reserves each robots or profile request in a private SQLite file
before sending it. Reservations are never refunded, including after errors or
interrupted requests. The operator-approved lifetime limit for this campaign
is **1,500 requests total**, including robots fetches, profile requests,
redirect hops and transient retries. The file also enforces 800 requests in
any rolling hour and six per host in any rolling hour.
Atomic transactions coordinate processes using the same file. A missing,
replaced, corrupt or inaccessible file, a clock rollback or divergence, a
changed Linux boot identity, or a failed reservation holds the request; it
never falls back to in-memory counters. Rolling windows include clock-drift and
reservation-to-send safety margins; expired reservations cannot be used to
send a request. Robots policies alone are cached per process for at most one
hour.

The operator authorized ephemeral storage for one uninterrupted staging
process, not restart recovery. Configure these values on the staging service:

```
PROBE_GUARDED_CENSUS=1
PROBE_GUARDED_CENSUS_BUDGET_PATH=/tmp/probe-guarded-census/budget.sqlite
```

Deploy the reviewed branch without merging main or staging. Keep one process
and no redeploys, restarts or parallel campaigns during the run. The controller
creates a private budget directory and exclusively initializes the fixed file
only in response to a single authenticated start command:

```
{"guardedCampaign":{"action":"start","campaignId":"UUID","instanceId":"HEALTH_INSTANCE_UUID"}}
```

Send `status`, `stop` or `finish` with the same identity through that route.
All profile requests must carry that identity too. The process permits only
one start attempt. Another process cannot reuse the file or the previous
identity. If the file disappears or the process changes, abort the campaign;
never resume, retry start, delete a file, or initialize a replacement budget.
The low-level budget CLI is for isolated offline tests, not restarting this
campaign. These caps cover only requests through this guard, not unrelated
scans or other egress.

The `Guarded staging census` workflow uses the repository's
`STAGING_PROBE_KEY` secret and runs the Node 24 runner. Merely publishing the
review branch does not start it. After the operator deploys and approves the
run, push the **exact deployed commit** to a new `census/run-*` ref to trigger
it. Do not push another run ref to resume a campaign. Approval reruns are
allowed only when GitHub's attempt-specific jobs API proves every earlier
attempt had no jobs, or only completed skipped jobs with zero steps. Any
executed step, unknown outcome, missing permission or incomplete evidence
holds the campaign before contacting staging. This is not permission to
retry a started campaign. The runner also refuses existing output directories,
dirty checkouts, deployment/hash mismatches and previously attempted campaigns.

The runner performs sequential requests at least 15 seconds apart, monitors
the process identity and monotonically increasing budget count before and
after each profile probe, and logs usage against the 1,500 cap. A second pass
rechecks observed blocks, if budget remains. Robots holds, ineligible sources
and transport failures are not counted as blocked sources. Two blocked
observations mean only "all observed requests blocked," not a permanent
reachability claim. All profile observations originate from Render staging;
Actions only orchestrates the authenticated requests.

The workflow retains partial or complete CSV and JSON evidence as an Actions
artifact. Interrupted requests may consume reservations beyond the last
confirmed count, so partial reports label that count explicitly. A complete
measurement is not a resolution of the inventories or the 27-vs-36 discrepancy;
those still require reviewing the underlying evidence.

### One-session guarded controls

The separate control job is opt-in and does not use or reopen the closed
census budget. Configure `PROBE_STAGING=1`, `PROBE_GUARDED_CONTROLS=1` and an
absolute, new private `PROBE_GUARDED_CONTROLS_BUDGET_PATH`; disable
`PROBE_GUARDED_CENSUS` during this job. The control and census paths must
differ. The control campaign permits one start and at most **500** reservations
for robots, requests, redirects and retries combined. It uses the same durable
reservation checks, six-per-host hourly limit and guarded public GET path as
the census. Do not retry, resume, replace its budget, start parallel campaigns,
or restart/redeploy staging during the job.

The authenticated controls route accepts the existing guarded scope plus the
20 explicitly allowlisted defunct verification candidates, loaded separately
from the active scan catalogue. They remain unavailable to ordinary staging
probes and scans. Figma, every other defunct source, credentialed,
authenticated and engine sources are held;
custom request variants, bodies, cookies and authentication headers are not
allowed. During verification only, the handler can return redacted title
templates or JSON identity-field paths, then apply those identity predicates to
repeatability probes without changing the catalog. This remains inside the
same guarded campaign and request budget. Regular scans do not use this guard.
The runner stops probing a source after two blocked observations and marks the
remaining controls held. It waits at least 65 minutes before revisiting a host,
has a five-hour deadline, and stops on identity, budget, deployment or
transport uncertainty. HTTP failures retain recognized, length-capped staging
error messages in the report; unrecognized or invalid response details are
withheld to avoid exposing controls or secrets.

Store the private JSON manifest in the protected `guarded-controls` GitHub
Actions environment as `GUARDED_CONTROLS_MANIFEST_JSON`. The workflow writes
it with owner-only permissions to runner temp and deletes it after the job;
never commit real control handles or include them in uploaded artifacts. Do
not run without independently verified fresh controls. Use only public test
controls, never customer searches or credentials. Verification accepts up to
20 allowlisted sources with two positive and two missing controls each.
Every control must be attested with `independentlyVerified: true`, including in
verification mode. Record the independent basis privately; classifier results
do not establish it. Hold sources without independently verified controls
before the run. The following placeholders are intentionally invalid:

```json
{
  "schemaVersion": 1,
  "mode": "verification",
  "sources": [{
    "source": "REPLACE_WITH_CATALOGUE_SOURCE",
    "controls": [
      { "id": "p1", "username": "REPLACE_P1", "expected": "found", "independentlyVerified": true },
      { "id": "p2", "username": "REPLACE_P2", "expected": "found", "independentlyVerified": true },
      { "id": "n1", "username": "REPLACE_N1", "expected": "not_found", "independentlyVerified": true },
      { "id": "n2", "username": "REPLACE_N2", "expected": "not_found", "independentlyVerified": true }
    ]
  }]
}
```

For the four census reconciliation re-checks only (Trakt.tv, Patreon,
DeviantArt and Geocaching), an entry may instead set `"mode": "recheck"` and
provide a single independently verified `n1` missing control; it is checked
in both passes. This re-check is not conversion evidence. Credentialed Trakt
remains held unless an eligible public GET is independently implemented.

After review, deploy the exact run commit to staging without merging, then,
only with separate authorization, push that commit to a new
`guarded-controls/run-*` ref. The workflow uses the protected environment's
`STAGING_PROBE_KEY` secret and retains `campaign.json` and
`guarded-controls.csv`; neither contains control usernames or response
bodies. During the 65-minute per-host cooldown, the controller sends
authenticated staging-health keepalives every 10 minutes to prevent Render Free
from sleeping; these do not make source requests or consume the campaign
budget. A changed process identity still aborts the run. A partial report's
usage is only the last confirmed reservation count.
The job records diagnostic classifier outcomes, not conversion approval:
positive identity-specific markers, independent controls, repeatability and
regression tests remain mandatory before changing the catalogue.

## Authenticated integrated source benchmark

`POST /api/staging-source-benchmark` uses the same bearer key and exact full
runtime fingerprint as staging health (including profile extractor and metadata
hints). It requires `trialAllowed`: staging identity, all public spending gates
disabled, and a supplier key. Public scans, billing guests, customer charges and
debt are never activated. PostgreSQL is mandatory: benchmark records live only
in `probe_lab.benchmark_*`; database failure never falls back to memory.

The bounded JSON body (256 KB, five-second body timeout) supports:

- `{"action":"start","manifest":{...}}`: manifest fields are exactly
  `schemaVersion:1`, `runId` (UUID), `commit` (40 lowercase hex),
  `catalogSha256` (64 lowercase hex), `sources` and `limits`.
  `sources` contains at most 300 `{site,controls}` entries, each with one to
  three `{username,expected:"found"|"not_found"}` controls. Sources must be
  active automatic catalog entries; controls must be username-compatible and
  unique case-insensitively. Limits contain nonnegative integers `direct<=2000`,
  `http<=1000`, `browser<=100`. No URLs, headers or additional fields are accepted.
  Start is idempotent only for an identical manifest, run UUID and predecessor
  identity; one active run is permitted at a time. Runs expire after 72 hours.
  Optional top-level `predecessorRunId` creates an immutable versioned successor
  after a deployment fix, without waiting for the predecessor's expiry.
- `{"action":"observe","runId":"UUID","site":"GitHub","username":"example","mode":"direct","pass":1}`:
  modes are `direct`, `http`, `browser`; pass is 1, 2 or 3. Exact manifest
  control identity is required. Direct uses the real 15-second engine;
  supplier modes use the existing guarded Zyte executor and do not support
  API/check URL, credential or request-adapter sources. No adapter is broadened.
- `{"action":"status","runId":"UUID","offset":0}`: offset is optional.
  Returns `{run,attempts,nextOffset,metadataFieldYield}` (up to 100 attempts); start returns the
  same page. Observe returns `{attempt,runtimeFingerprint}`. All are wrapped
  in `{ok:true,benchmark:...,runtimeFingerprint}`. Run and every attempt retain
  the pinned deployment identity. Observe/start writes require the current
  deployment; mixed-deployment writes fail with HTTP 409. Status remains
  available for superseded, expired or older-deployment runs without rewriting
  their manifests, fingerprints or observations. The outer response fingerprint
  identifies the serving deployment; `run.runtimeFingerprint` and each attempt's
  fingerprint identify the original measurement deployment.
  Run status also includes the pinned deployment region (or null locally),
  `supplierStopped`, `createdAt` and `expiresAt`.
  `metadataFieldYield` is computed from all already-recorded results in the run,
  independent of the attempt page. Per source, it reports the count of `found`
  outcomes and, for each registered profile field, the number and fraction of
  those outcomes with a non-empty field. The report contains field names and
  aggregate counts only, never usernames or field values; it dispatches no
  requests and does not change benchmark records.

### Versioned benchmark lifecycle and shared budgets

Start a successor using
`{"action":"start","manifest":{...},"predecessorRunId":"UUID"}`. Its manifest
must validate against the current deployment and each lane limit must be no
larger than the predecessor's declared limit. The durable global guard serializes
creation: the predecessor must exist and have no successor, there must be no
other active run, and recent pending attempts prevent supersession with HTTP
409 `benchmark_predecessor_busy`. Ten-minute interrupted-attempt recovery runs
first. Creation and closure of the predecessor are atomic; racing successors
cannot both win. Repeating the exact successful successor start is idempotent.
Superseded runs reject observe/start replay, including already saved tuples;
read their evidence through status instead.

Runs expose `lifecycle` (`active`, `superseded`, `expired`), `predecessorRunId`,
`successorRunId`, and a durable `budgetId` inherited from the lineage root.
Existing rows migrate to `budgetId=id`. `reserved` counts **all** attempts
across that budget, while `runReserved` counts only the requested run's
attempts. Both count maps always contain `direct`, `http` and `browser`, including
zero values. `remaining` is the nonnegative difference between this run's declared
limits and lineage reservations. Supersession never resets/refunds direct,
HTTP or browser usage, including uncertain or interrupted attempts. For example,
90 browser reservations leave at most ten from the original 100-request cap,
not another 100; a successor with a smaller cap can already have zero remaining.
Exhausted dispatches return HTTP 429 with a public error string such as
`benchmark_lane_limit:browser:remaining=0:reserved=100:limit=100`.

Observe reservations have a separate durable limit of 600/hour and two active
attempts. Ordinary staging remains 120/hour. Start, status and saved replays
consume no attempt quota. Transactions reserve lane counts before dispatch.
An attempt's UUID is echoed to Zyte and authorization transitions it exactly
once. Pending `started`/`dispatched` attempts return `result:null`, with
`checkedAt` falling back to their reservation timestamp and `finishedAt:null`;
their state does not claim completion. They never re-dispatch. Before reserving
an observation, the transaction finalizes pending
attempts older than ten minutes (measured from the later of reservation and
dispatch) as `uncertain`, with reason `benchmark_attempt_interrupted`. This
conservative bound exceeds the supplier's 65-second request timeout. Recovery
releases only the concurrency slot: the tuple, lane count and hourly quota stay
consumed, with no retry or refund. Recent pending attempts remain busy. A late
original invocation cannot overwrite the durable interruption decision.
Uncertain outcomes and direct errors are saved explicitly. Supplier HTTP
400/401/403/422/429 stops subsequent supplier authorization across the run;
saved status/replays remain available.

Records retain normalized classification, evidence, profile values, timestamps,
latency and provider reference/status, but no raw response bodies or credentials
by default. Explicit lab-only `captureLabBody: true` observations additionally
store eligible bodies in `probe_lab.benchmark_bodies`, separately from the result.
Supplier bodies retain the existing 512 KiB cap; direct bodies use 1 MiB.
Both record completeness and cap truncation. Body records expire after 30 days.
Deletion runs on benchmark activity and through authenticated
`POST /api/staging-body-retention`; a private lab scheduler must run that cleanup
daily. An offline scheduler or unavailable database delays physical deletion until
cleanup can run. Capture stays disabled until the operator explicitly configures
`PROBE_LAB_BODY_RETENTION_CONFIGURED=1` after approving the cleanup arrangement.
The benchmark database and private lab files each enforce a 5 GiB logical storage
limit; PostgreSQL backups and WAL are not included in that accounting.
Supplier JSON envelopes are bounded to 8 MiB; valid large YouTube and DeviantArt
responses exceeded the former 2 MiB envelope limit. Classifier body limits remain
unchanged, and larger envelopes still fail explicitly without retries. LoLProfile
HTTP 200 search pages now abstain because a reflected missing username produced
reviewed false positives; this is containment, not verified positive support.
Attempt `diagnostic` retains the executor's safe `{stage,code}` diagnostic, or
null when absent; it never includes raw provider errors.
`costVerified:false,cost:null` means no supplier-cost verification or customer
debt. This trusted-operator diagnostic bypasses census policy restrictions,
not source detection safeguards, and is **not approval for catalog promotion**.
Run `node --test test/source-benchmark.test.js test/billing-postgres.test.js`;
the latter executes the shared fixture against dedicated real TLS PostgreSQL
when configured, not mocked SQL.

CI separates offline regression/embedded SQL, a required Playwright browser
job, and a dedicated TLS PostgreSQL 17 job. The browser job pins Ubuntu 24.04,
supported by the locked Playwright release. Set `PROBE_REQUIRE_BROWSER=1` or
`PROBE_REQUIRE_POSTGRES=1` to make missing local prerequisites fail rather than
skip the respective test. Embedded SQL does not certify PostgreSQL
client/pooler/concurrency behavior. New CI jobs must actually run before they
count as verified gates; their presence in this checkout is not a pass.
Redirect-identity and metadata HTTP fixtures use the production probe deadline,
not shorter three-to-five-second deadlines that turn slow local scheduling into
unrelated classification failures. Explicit deadline/cancellation tests remain
separate; no production request budget is increased by those fixture changes.

Fotolog Archived Profile checks historical Wayback availability, not whether
an account exists today. An empty `archived_snapshots` object means no
available snapshot. Nonempty snapshots abstain: even an available HTTP-200
snapshot can contain a closed/deactivated-account page. The API alone cannot
prove a profile exists; no positive predicate is configured until snapshot
contents can be verified. Missing/malformed fields also abstain, and an echoed
request URL or username is not positive evidence. Reviewed labels and past
campaign alerts remain unchanged.

Post-deploy verification accepts `--report <new-file.json>` and retains its
timestamp, expected/observed commit, catalog hash, runtime-code hash, source
counts and failures as a CI artifact. It remains a smoke test, not a public
search browser journey. The runtime hash covers the application code, not just
the existence classifier.

The nightly report view displays completed/degraded/failed/skipped states,
email-delivery health, campaign commit/hashes and evidence age. Reports older
than 36 hours are explicitly stale. A 404 on `/lab` or its upload endpoint is
not a successful report run: verify deployment, `PROBE_STAGING` and the
privately configured `LAB_VIEW_PASSWORD`. Never put that password in reports
or source control. No live view restoration is established by local tests.

Use the hosted baseline runner with a small manifest of existing campaign
controls, and retain the actual runtime hashes and commit in each report.
Set `STAGING_PROBE_KEY` in the local process environment, then run:

```powershell
node tools\run-hosted-baseline.js https://your-service.onrender.com C:\path\manifest.json C:\path\new-report.json
```

The manifest uses a flat `controls` array of `{site, username, expected}` rows;
include label provenance on each row. Limit it to 60 controls or fewer.
Requests are sequential with a minimum ten-second pause (`intervalMs`, default
10000). Do not run multiple campaigns simultaneously against hosted staging.
This bounds test traffic but cannot guarantee isolation from shared Render
outbound IPs. Production block-rate telemetry is not available in this harness;
do not claim it was monitored or run broad production scans as a substitute.
The runner checks every runtime hash and the deployed commit, runs sequentially,
refuses report overwrites, and stops explicitly on HTTP/configuration errors.
Reports belong in the local accuracy lab, not in this repository.
Generated negatives and legacy positives are diagnostic, not certified truth.
Compare the exact same controls locally and remotely close together in time.
Keep transport errors separate from source-level blocks and abstentions.

Render Free services sleep after 15 minutes idle and can take about a minute
to wake. Warm up and authenticate health before timing probes. Free hours are
shared across a workspace; unusual outbound traffic can trigger suspension.
Start with a small sample, not a full-catalog or continuous campaign.
Free hosting measures this service's network conditions, not every production
IP, hosting plan or future deployment. It does not bypass source restrictions.

Do not attach production custom domains, copy production contact/email secrets,
add proxies or browsers, or promote staging changes to production implicitly.

## October 15 UTC milestone

The archive promotion and unrelated-profile redirect bugs were already fixed
in the inherited `0cba21b` commit. Ten integrity regressions passed before this
batch. Historical precision claims already have archive-promotion caveats.

Access diagnosis covers PyPI, Codeberg and Last.fm. Codeberg's documented public
user endpoint returned three positive and three missing responses locally with
an honestly identified PROBE User-Agent. The staging candidate changes only that
source's static User-Agent, not its URL, response rules or access privileges.
PyPI's HTTP 200 client challenge is not a profile. Its documented package APIs
are not substitutes for account existence. Last.fm's official `user.getInfo`
method requires an API key; no key, scraping service or proxy was added.
Neither source is declared permanently unrecoverable.

Metadata changes cover GitHub, Hacker News and GitLab. Reviewed JSON objects are
selected only at the configured root/path with an exact identity key, never by
recursively choosing the richest object. Duplicate matching array entries
abstain from extraction. HN IDs are case-sensitive. Missing/mismatched identity
means no metadata, not a changed existence verdict.

- GitHub: root `login`; avatar, name, bio, location, explicit HTTP(S) blog link,
  creation date and followers from their documented API fields.
- Hacker News: root `id`; `about`, `created`, and HTTP(S) links from that
  account's `about` HTML only. HTML is parsed, never executed. A documented
  Firebase key-range query (`orderBy="$key"`, `startAt="about"`, `endAt="id"`)
  omits the unneeded large `submitted` list. Previously that list could exhaust
  the classification body window and leave unparseable truncated metadata.
  The query retains `id` for identity binding; missing users return `{}`.
- GitLab: unique exact `username` in the returned root array; avatar and name.
  No extra endpoint requests or speculative rich fields.

References:
[GitHub users API](https://docs.github.com/en/rest/users/users#get-a-user),
[HN API users](https://github.com/HackerNews/API#users),
[Firebase query parameters](https://firebase.google.com/docs/database/rest/retrieve-data#filtering-data),
[GitLab users API](https://docs.gitlab.com/api/users/#list-users),
[PyPI API policies](https://docs.pypi.org/api/),
[Last.fm user.getInfo](https://www.last.fm/api/show/user.getInfo),
[Codeberg API explorer](https://codeberg.org/api/swagger).

Acceptance remains three independently checked positives and three valid-format
verified negatives per source, no negative metadata, field-level checks, and a
different-day repeat. Candidate labels in a frozen manifest are not certified.
Retain failed/stale candidates in the original report and record corrections
separately; do not tune rules to turn them into successes.

Target the repeat for October 16, 2026 (Pacific) and the genuine-tool
Sherlock/WMN benchmark for October 18, 2026 (Pacific). These are target dates,
not unattended scheduled jobs or guaranteed completion. Publish only after
independent fixture review and real tool/request manifests pass. Otherwise
report the blocker on that date rather than publish superiority numbers.
A full scan/CAPTCHA/scheduling smoke test is still required before release;
the authenticated single-source harness is not a substitute.
# Recursive expansion API

`POST /api/recursive-expansion` is available only with `PROBE_STAGING=1`;
production also requires `PROBE_SERVICE_NAME=probe-staging` or
`RENDER_SERVICE_NAME=probe-staging`. `/api/public-config` exposes the same
gate as `recursiveExpansionEnabled`. Requests require the Turnstile `aux`
action (with a hostname allowlist), scan rate limit (one scan slot per
expanded node), and shared scan capacity. The JSON body is
`{username, seeds, cfToken, limits?}`.
Each seed is `{value, confirmed: true, label?, provenance?}`. Approval is
permission to search, not identity verification. `username` identifies the
original, already-searched handle and is not rescanned.

The optional integer limits and defaults are `maxDepth: 2` (maximum 3),
`maxBreadth: 5` (10), `maxNodes: 10` (20), `requests: 600` (2400), and
`perHost: 10` (20); each must be at least one. All outbound scan requests,
retries, redirects, and PLC lookups share the request and host budgets. A
cross-origin redirect is held. Expansion terminates when a budget is refused;
such refusals do not produce a source verdict. No linked URL is fetched for
discovery. Once scan capacity is granted, a server-enforced five-minute
deadline cancels the in-flight probe and finishes partially with
`deadline_exceeded`; the capacity slot is then released.

Responses are SSE `data:` JSON events:

* `start`: `username`, `caps`, `plannedSourcesPerNode`, `deadlineMs`.
* `node`: `node` contains `id`, `value`, `depth`, `path`, `parent`, `label`,
  `discoveryKind`, `provenance`, `vetting`, `verdictContribution`, and
  `warning`. Discovered nodes are unvetted leads, not proof of identity.
* `result`: `node`, unchanged scan `result`, `done`, and current planned
  `total` (which can grow as nodes are discovered).
* `finish`: `partial`, `reasons`, `stopDepth`, `budget`, and `counts`.
  Counts include `nodes`, `completedSources`, `plannedSources`,
  `unprobedSources`, `unprobedNodes` (zero source results), `incompleteNodes`,
  and `omittedNodes` (observed candidates omitted by a cap, including repeat
  observations). Denominators cover accepted nodes only; undiscovered leads
  and omitted nodes are not assigned source results.

Validation, verification, rate and capacity failures return JSON errors before
streaming. Disconnecting cancels in-flight probes. No searches or results are
persisted by this endpoint.

## Tier 1 manual workaround controls (#343)

All eight sources remain manual. The opt-in evaluator is separate from the
server and does not enable automatic detection. Synthetic fixtures are not
staging evidence. **0/8 measured from staging egress** in this change;
**26 missing, not in scope, denominator incomplete**. Active catalogue counts
are unchanged: **424 total / 368 automatic / 56 manual**.

Run only on the actual Render `probe-staging` service, with `RENDER=true`,
`RENDER_SERVICE_NAME=probe-staging`, `PROBE_STAGING=1` and
`PROBE_TIER1_LIVE=1`, plus Render-injected `RENDER_SERVICE_ID` and
`RENDER_INSTANCE_ID`:

```sh
PROBE_TIER1_MANIFEST=/absolute/private/controls.json \
PROBE_TIER1_BUDGET=/absolute/private/budget.sqlite \
node --test test/tier1-manual-workarounds.live.js
```

The manifest is `{schemaVersion: 1, sources: [...]}` with exactly these eight
source names: Hashnode, Mixlr, Statuspage, CodeSandbox, Exercism, Peerlist,
Redbubble, Buy Me a Coffee. Each entry supplies `source`, `terms` and
`controls`. Terms require `publicAutomationPermitted: true`, an HTTPS
`reference`, and an ISO `reviewedAt`; the operator must review the applicable
public page/API terms and rate limits, not merely set the flag. If terms
prohibit probing or are unreviewed, do not run that manifest; report it held.
References must be on the source's own profile/main host (Atlassian legal
terms are also accepted for Statuspage); future review dates are rejected.
Controls require two independently verified existing handles and two
independently verified made-up handles, each with `username`,
`expected: "found" | "not_found"` and `independentlyVerified: true`.
Do not invent known controls. Statuspage handles denote organization
subdomains, **not people**, and cannot provide a per-user Found verdict.

Use an existing private durable budget from `tools/guarded-census-budget.js`,
or initialize one once with `initializeBudget(absolutePath, 48)` in a private,
service-owned directory. Never delete/reset it to retry a held run. The
evaluator additionally caps each process at 48 requests including robots,
spaces requests by two seconds, caps bodies at 256 KiB and requests at ten
seconds (plus the transport's three-second deadline grace), and uses the
existing public-DNS-pinned PROBE transport. It does not follow redirects,
retry, log in, use proxies/paid paths, bypass WAFs, or change the catalogue.
Robots unavailability/disallow, quota and transport failures stop that source;
the durable budget also enforces six requests per host per hour.

Hashnode tests a public GraphQL **GET** user-by-username query at
`gql.hashnode.com`; unsupported GET is Unknown, not a reason to bypass with
another transport. Exercism tests `/api/v2/profiles/{handle}` and records
the API robots result explicitly, separately from `/profiles/{handle}`.
Both must permit probing. Mixlr, CodeSandbox and Peerlist test their current
catalogue APIs. Redbubble tests the public shop path without WAF bypass.
Buy Me a Coffee tests public-profile liveness first, not its username
availability endpoint. Statuspage tests its current public status API.

Diagnostics record the current definitions, reviewed terms, exact API/profile
robots decisions and hashes, response hashes/byte counts, status codes and
candidate markers, including unavailable/blocked robots evidence. No raw
profile bodies are retained. Environment identity is an operator attestation,
not cryptographic proof of egress: retain the Render execution logs with the
recorded service/instance IDs. Never export fake Render identity variables in
a sandbox and call it staging evidence. Candidate JSON identity
shapes in the fixtures are explicitly **unmeasured**; Redbubble/Buy Me a Coffee
HTML and Statuspage org responses deliberately stay Unknown. A null/explicit
absence candidate becomes Not found only after all four controls separate.
Even a separated pair remains manual pending evidence and independent review;
there is no promotion executor. Report actual completed sources as **n/8**,
including holds and missing controls, rather than claiming Tier 1 completeness.

## Email registration coverage

The staging-only registry has the following split denominator:

| Coverage | Count |
| --- | --- |
| Registered | 33/33 |
| Public-association enabled | 2/33 |
| Registration-verified | 0/33 |
| Not wired | 31/33 |
| Live service/mailbox observations | 0 |
| Mailbox canaries performed | 0 |

The coverage stream contains no
email and reports registry availability, not lookup results. An email lookup
reuses the existing GitHub public-search lane and the existing browser-local
Gravatar hash lane; it does not duplicate either request. Public associations
are clues about exposed data, not verified account registration.

For each registry entry, the canary design is currently untested: first select
and review a permitted candidate method without completing signup, logging in,
requesting a reset or sending a login code. With operator-controlled mailboxes,
independently establish a known registered address and an unused control, then
observe both mailboxes for alerts before, during and after a bounded check.
Repeat the paired checks and record the method, time window, response
classification and whether any messages arrived without retaining addresses or
message contents. Include a no-request baseline and allow for delayed mail.
Mailbox observation alone cannot prove that no alert was sent or that the
method will remain silent; review service behavior and terms independently.
No registration module has completed this process. GitHub and Gravatar are
public GET/hash lookups, no account form submitted; mailbox canary unperformed.
Never describe them as verified silent. Ambiguous responses, missing public data,
timeouts and malformed responses are Unknown; blocks and rate limits are
Blocked, never Not found. Synthetic fixtures are not live verification.

### First public-profile candidates

| Service | Candidate / reuse | Fixture evidence and hold reason |
| --- | --- | --- |
| GitHub | Public association enabled | Existing public user search and exact public-profile email comparison; two invented positive/unused pairs. An unused control is Unknown because private emails and search omissions are possible. |
| Gravatar | Public association enabled | Existing browser-local hash lane is reused. A public profile or avatar is a clue; absence is Unknown, not a registration-negative verdict. |
| GitLab | Not wired | Its documented `public_email` filter describes an exact public email search. The [inspected server source](https://github.com/gitlabhq/gitlabhq/blob/d7b9a6176ab4e279465ba3ee09922cde2b74de47/lib/api/users.rb#L233-L255) requires a username for anonymous user-list calls and otherwise forbids them; the [positive API test](https://github.com/gitlabhq/gitlabhq/blob/d7b9a6176ab4e279465ba3ee09922cde2b74de47/spec/requests/api/users_spec.rb#L798-L826) is authenticated. GitLab.com behavior and applicable terms were not independently verified. No credential or bypass was used. |
| WordPress | Not wired | A Gravatar profile does not establish WordPress registration. [WordPress core guest user search](https://github.com/WordPress/wordpress-develop/blob/1c456c9b5572be43c5774907f517353e2780995e/src/wp-includes/rest-api/endpoints/class-wp-rest-users-controller.php#L340-L361) excludes email; separate WordPress.com mapping and terms remain unverified. |
| Patreon | Not wired | The [official client](https://github.com/Patreon/patreon-python/blob/80c83f018d6bd93b83c188baff727c5e77e01ce6/README.md#L25-L30) requires OAuth credentials; no public email mapping was verified. |
| Quizlet | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| Tumblr | Not wired | Its documented [follow by email](https://github.com/tumblr/docs/blob/708be10978b23e29eb4bc97109dd11f30be3e12b/api.md#L2810-L2827) requires OAuth and follows the blog, so it is not a silent lookup. |
| Flickr | Not wired | [findByEmail](https://github.com/flickr/flickr-sdk/blob/4342fde249222c2c2f7ae7d10b783cab961266c1/src/services/rest/flickr.people.findByEmail.ts#L1-L12) describes email-to-NSID without user permissions, but the [official SDK requires an API key](https://github.com/flickr/flickr-sdk/blob/4342fde249222c2c2f7ae7d10b783cab961266c1/README.md#L1-L25). Current availability and terms remain unverified. |
| Etsy | Not wired | [Open API v3](https://github.com/etsy/open-api/blob/2ecce66e07627358a074d46188586f0283c9a6cf/README.md#L19-L22) requires an active application and API key; no credential-free email mapping was verified. |
| Google | Not wired | The People API searches [authenticated contacts](https://github.com/googleapis/google-api-go-client/blob/aac602764c280bd699f664e57ab0f8e1d8612351/people/v1/people-api.json#L878-L879) or an [authenticated domain directory](https://github.com/googleapis/google-api-go-client/blob/aac602764c280bd699f664e57ab0f8e1d8612351/people/v1/people-api.json#L932-L935). |
| Microsoft | Not wired | [Microsoft Graph user listing](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/79d86eb17cf882c136cee0c7c3152b58f222aa93/api-reference/v1.0/api/user-list.md#L22-L32) requires directory permissions; an anonymous email mapping remains unverified. |
| Microsoft Teams | Not wired | The same [Graph user listing](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/79d86eb17cf882c136cee0c7c3152b58f222aa93/api-reference/v1.0/api/user-list.md#L22-L32) requires directory permissions; a separate anonymous Teams mapping remains unverified. |
| Dropbox | Not wired | The account-info API uses an [account ID](https://github.com/dropbox/dropbox-api-spec/blob/c6becae09b3a1ef7ffee71f9fe360550c0f2a591/users.stone#L251-L253) and [user authorization and `sharing.read`](https://github.com/dropbox/dropbox-api-spec/blob/c6becae09b3a1ef7ffee71f9fe360550c0f2a591/users.stone#L329-L335); no anonymous email mapping was verified. |
| Firefox | Not wired | [Mozilla profile access](https://github.com/mozilla/fxa/blob/34c971e8a4b0a24db79bb394478e4a3f95e7d64b/packages/fxa-auth-server/docs/swagger/account-api.ts#L128-L140) requires OAuth or session authentication; [account status](https://github.com/mozilla/fxa/blob/34c971e8a4b0a24db79bb394478e4a3f95e7d64b/packages/fxa-auth-server/docs/swagger/account-api.ts#L80-L109) is rate limited and is not a reviewed public profile mapping. |
| Spotify | Not wired | The [official example](https://github.com/spotify/web-api-examples/blob/7c4872d343a6f29838c437cf163012947b4bffb9/authorization/client_credentials/app.js#L10-L22) uses client credentials; the inspected older API specification addresses profiles by ID. Current terms and anonymous email mapping remain unverified. |
| LinkedIn | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| X | Not wired | Its [official lookup example](https://github.com/xdevplatform/samples/blob/8194fb4f7cb6d24905e8d9ec69010f8e1d2844a2/python/users/get_users_by_usernames.py#L1-L19) takes usernames and requires authentication; anonymous email mapping remains unverified. |
| TikTok | Not wired | Its research client requires [client credentials](https://github.com/tiktok/tiktok-research-api-wrapper/blob/bc2ce0b326f6c36a0c1255079e463dcc1ba74dea/tiktok-research-api-python/tiktok_research_api/api.py#L17-L39), and the [user query takes a username](https://github.com/tiktok/tiktok-research-api-wrapper/blob/bc2ce0b326f6c36a0c1255079e463dcc1ba74dea/tiktok-research-api-python/tiktok_research_api/query_user_info_request.py#L9-L16); anonymous email mapping remains unverified. |
| Pinterest | Not wired | The [account endpoint](https://github.com/pinterest/api-description/blob/5c6c1fc9a6dbdee1df537f3f805f09262c496917/v5/openapi.yaml#L21555-L21617) returns the authorized account and requires credentials; anonymous email mapping remains unverified. |
| Quora | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| OK.ru | Not wired | Its [SDK](https://github.com/odnoklassniki/ok-ios-sdk/blob/68b1b52ba753e6b1184a652e6a4cf6b00f2f9a71/OKSDK.h#L20-L32) uses app initialization and authorization; a permitted anonymous email mapping and terms remain unverified. |
| Replit | Not wired | The [extension API](https://github.com/replit/extensions/blob/931dce3131bbdfd89d5364a06e522b0054239176/modules/extensions/src/api/data.ts#L15-L39) uses an ID or username; anonymous email mapping and terms remain unverified. |
| Codecademy | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official account API mirror found. |
| Adobe | Not wired | The inspected site code retrieves the [current IMS profile](https://github.com/adobe/helix-website/blob/68b691bc8d0c9cb0ce96a551de8ac1725f4ee540/blocks/header/gnav-profile.js#L86-L91); a permitted anonymous email mapping and terms remain unverified. |
| Proton Mail | Not wired | Its [official client](https://github.com/ProtonMail/WebClients/blob/eda401b23cb2edbc4721c9bff401e7960bb36a5b/packages/shared/lib/api/user.ts#L119-L129) defines an email-availability request, but response, permission and silence are unverified; this is not a reviewed profile mapping. |
| Zoho | Not wired | Its [CRM email-search example](https://github.com/zoho/zohocrm-nodejs-sdk-7.0/blob/92ca1d0e3db3f5b9ac12c4979bbe5bae60ec893d/samples/record/search_records.js#L4-L37) initializes OAuth credentials and searches CRM records, not an anonymous public profile directory. |
| Plex | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| Pandora | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| VSCO | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| Amazon | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| Walmart | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| DoorDash | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |
| Duolingo | Not wired | Documentation/terms unverified — vendor docs inaccessible, no relevant official mirror found. |

Direct vendor sites were inaccessible during this limited review. The linked
vendor-owned GitHub sources were accessible; an inspected SDK or example does
not prove that no other method exists. No provider account lookup was performed,
and no additional module was enabled. Unverified methods and terms require
further review before an adapter can be enabled.

GitLab's offline candidate classifier has two invented positive/unused pairs,
blocked/rate-limited, timeout, malformed, omitted-email and ambiguous-response
fixtures. Found requires a returned exact `public_email` match and a validated
username; query parameters alone never establish a match. Empty results remain
Unknown. These fixtures do not establish anonymous endpoint availability and
do not enable an adapter or make any network calls. No speculative WordPress,
Patreon or Quizlet response fixtures or local-part account inferences are used.

Each enabled lane's planned canary requires an operator-owned positive mailbox
with public email/profile set and an unused control, a no-request baseline,
bounded lookups, delayed-mail observation and repetition; record only counts
and verdicts, never addresses. No such canary has been performed. A source's
username adapter is not an email-registration adapter. Synthetic tests cannot
establish real account existence, terms, or absence of delayed alerts.

GitHub public-association parsing is shared with the existing email lookup;
it adds no duplicate network calls. Its transport still uses the existing public-DNS
guards, body/deadline caps and per-host spacing. Search/profile failures stay
isolated. Usernames already returned by that lane now have explicit
user-clicked username-sweep leads, including labelled partial matches when a
different candidate was blocked. No username lookup runs automatically.
Gravatar hashes locally in the browser and sends only the hash to its endpoint;
the email lookup's server request continues to disclose the email only to the
existing named sources. Attempted/completed/blocked totals describe this
lookup, not the registry; Unknowns are not counted as completed unless a
definitive public result was returned.
