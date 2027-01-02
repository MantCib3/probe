# Paid billing operator controls

**NOT READY — no production deployment or paid operation is authorized by this document.**

The instructions in this section supersede the historical staging-only
instructions below. The presence of these controls does **not** authorize a
deployment, migration, live charge, or supplier request.

- Set `PROBE_ENVIRONMENT` to `staging` or `production` on the matching
  service. Billing uses the shared paid identity resolver and fails closed on
  an unrecognized or contradictory identity. The private local staging helper
  sets `PROBE_ENVIRONMENT=staging` and `NODE_ENV=development` for its
  process and restores them afterwards. Hosted staging must also satisfy the
  shared staging predicate, including `PROBE_STAGING=1` and the matching
  service identity.
- Identity and Stripe modes must agree:

  | Billing identity | Service | Canonical origin | Stripe key | Event `livemode` |
  | --- | --- | --- | --- | --- |
  | staging | `probe-staging` | `https://probe-staging.onrender.com` | test | `false` |
  | production | `probe` | `https://usernameprobe.com` | live | `true` |

  Mismatched keys or webhook events fail closed; an environment label alone
  does not prove a trusted service identity. A `whsec_` signing secret has no
  inherent mode: obtain it from the correct endpoint and verify the endpoint's
  mode independently.
- Use separate staging and production databases, Stripe accounts and webhook
  signing secrets. Staging uses `sk_test_` keys; production uses `sk_live_`
  keys. Set credentials privately, never in the repository or command output.
  Point each webhook at the corresponding service's `/api/paid/webhook`.
- Both Render blueprints default the independent admission, checkout, capture
  and Zyte switches to `0`; the prepaid master flag is operator-supplied and
  must remain disabled until authorized. Keep postpaid `PAID_INFRA_ENABLED=0`
  for the prepaid beta. A blueprint sync may reset those switches to `0`;
  treat that as a fail-safe and verify the actual values after every sync.
- After separate approval, with prepaid and all its switches off and postpaid
  infrastructure off, run the read-only `npm run billing:check`; authorize and
  run `npm run billing:migrate` separately. The check verifies configuration
  and database TLS, not a payment or production readiness. It only reports
  safe diagnostics. Set `PAID_PREPAID_MIGRATIONS_VERIFIED=1` only after
  verifying migrations on the correct database.
- Configure the exact HTTPS `PAID_ORIGIN` and private `PAID_RATE_CONFIG_PATH`,
  including the existing rate and consent pins. Set
  `PAID_BETA_ALLOWLIST_REQUIRED`, `PAID_BETA_INVITE_HASHES` (comma-separated
  unique lowercase digests, at most 200), `PAID_BETA_MAX_PACKS_PER_GUEST`,
  and `PAID_BETA_MAX_PACKS_TOTAL` privately.
- Generate each invite with at least 128 bits of cryptographically secure
  randomness and distribute it out of band. Hash UTF-8
  `probe-paid-beta-invite-v1:<code>` with SHA-256 into a lowercase hex digest.
  Never enter a code into shell history, environment configuration, logs or
  the database. Generate and hash it in a private local process; retain only
  the digest in configuration. Rotate by turning admission off, replacing
  the configured hashes, then reopening admission when authorized. Existing
  bound guest claims persist across rotation.
- Example: in a private terminal with recording and logging disabled, run
  `node -` and paste the following program into standard input, then send EOF
  (Ctrl-D on Unix). The code is shown **once** for out-of-band delivery; do not
  save terminal output or paste it into a shell command/history. Configure only
  the digest. Use a fresh invocation for each invite.

  ```js
  const crypto = require('node:crypto');
  const code = crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256')
    .update('probe-paid-beta-invite-v1:' + code, 'utf8').digest('hex');
  console.log('Private invite (deliver out of band):', code);
  console.log('Configuration digest:', hash);
  ```
- Only after all approvals and readiness checks, enable
  `PAID_PREPAID_ENABLED=1` and independently enable
  `PAID_ADMISSION_ENABLED`, `PAID_CHECKOUT_ENABLED`,
  `PAID_CAPTURE_ENABLED` and `PAID_ZYTE_ENABLED` as authorized.
  Restart or redeploy to apply changes and verify public configuration after
  each change. Enable admission and checkout last; disable them first on
  rollback. A value other than `1` does not enable a switch. Disabling admission stops
  new beta admissions; disabling checkout stops new purchases; disabling
  capture or Zyte stops the corresponding execution. Existing webhooks and
  refund/close-out obligations must continue to be monitored.
- For rollback, turn admission and checkout off first, then capture and Zyte
  as needed. Keep the prepaid master enabled so status, balance recovery and
  signed webhook close-out remain available, and monitor outstanding purchases
  and refunds. Turn off the master only if necessary to contain the incident:
  doing so also blocks status and recovery, so provide operator-assisted support.
  Confirm public configuration reports the affected switches off. Do not
  remove webhook credentials or delete billing records to
  suppress close-out. Preserve forward-compatible schema and code needed for
  outstanding signed events and refunds; do not roll back migrations.
  `billing:pack-sweep` is read-only unless explicitly run
  with `--apply`; apply can contact Stripe and requires separate authorization.
  Its apply mode also retries pending state-monitoring alerts; webhook
  redelivery retries those alerts as well. A pending alert is acknowledged
  only after operator notification succeeds, and alert delivery runs after
  the purchase's refund attempt.
- Before any beta, obtain explicit operator sign-off for Stripe account
  KYC, tax, Radar and alerting; webhook delivery and refund monitoring;
  database migration, RLS/access controls and tested backups; production
  suppression hashes; legal terms, privacy, support and a staffed watched
  window. Separately approve the production source/rate card: the Quora
  fixture is not a production approval. Verify limits, recovery, test-mode
  flows and an incident/rollback owner before requesting enablement.
- **Consent traceability (#300):** migration
  `019-purchase-consent-evidence.sql` adds `consent_hash`, `terms_revision`
  and `consented_at` to `credit_purchases`, written atomically with each new
  purchase. The server derives the hash from the consent version and text,
  the Terms revision and the pinned SHA-256 of the `<main>` content of
  `terms.html`; client-supplied digests are not used. The pack route rejects
  a missing or stale consent version or Terms revision before Checkout.
  A saved purchase keeps its original evidence. An open purchase with missing
  or superseded evidence is not reused and needs operator review. Changing
  the Terms content requires a new revision and digest in
  `lib/billing/config.js`. Revision `2027-01-01` is draft, not in effect;
  recorded operator and legal approval is required before production promotion.
  If approval changes the text, assign a new revision and matching digest.
  - Apply 019 before attesting `PAID_PREPAID_MIGRATIONS_VERIFIED=1`; without
    it, new purchases fail. It has not been applied to any live database.
  - Operator decisions still open: legal approval of consent wording and
    Terms revision `2027-01-01`, and treatment of rows that predate 019
    (they stay NULL; nothing is backfilled).
  - Numbering: #282 owns 017 (and the legacy 018 name); #247's proposed 016
    conflicts and needs renumbering.
- Immediately stop admission and checkout, then capture and Zyte as needed,
  for invite bypass or reuse, a double grant or debit, checkout created with
  its switch off, unexpected charges, supplier spend, refund failures, webhook mode or
  delivery mismatch, abuse, suppression failure, identity mismatch, data loss
  or unexplained cap/ledger discrepancies. Preserve evidence and keep
  close-out and support operating while the incident is investigated.
- `node scripts/env-check.js production` remains the free/dark checklist and
  forbids paid secrets. Use `node scripts/env-check.js production-paid` for the
  paid profile and `node scripts/env-check.js staging` for staging. The
  checklist verifies names only, not values, identity or billing readiness.
  The production blueprint declares paid switch names, so its environment
  cannot pass the intentionally strict free/dark profile while those names
  are present; use the paid profile when preparing a paid deployment.

## Offline history verification — 29 December 2026

PR #303 re-ran this at head `eb521fe`, which contains `staging` `910b098`.
The full history was fetched: 224 branch refs and 219 pull refs (443 advertised
refs, no tags). Gitleaks v8.30.1 used its default rules without a baseline or
repository ignore file. Git scan options were
`--all --root -m --full-history --no-renames --no-ext-diff --no-textconv -- . :(exclude,glob).github/agents/**`.
Reports were fully redacted; no online credential validation was performed.

Of 985 reachable commits, Gitleaks processed the 866 that add text outside the
excluded path (about 178.45 MB, 0 errors). It returned **2 unverified
`generic-api-key` detections**, both for one distinct historical Disqus
key-like value in `metadata-hints.json` (historical line 9500). **Operator
rotation remains required**; removing a value from the current tree does not
revoke it. No secret values are included in this report.

A supplementary `gitleaks dir` scan covered 3,974 distinct historical blobs,
each written once under one of its historical paths (about 185.69 MB). It
returned **6 unverified `generic-api-key` detections** in 6 blobs, all in
`metadata-hints.json`, at lines 9471, 9500 (two blobs), 9542, 9548 and 9574.
An earlier run attributed these lines to Disqus metadata. They must not be
treated as six distinct credentials or added to the history count as
deduplicated findings. Sensitivity and validity remain unverified.

Archive contents, binary patch contents, the excluded path, deleted or
unadvertised refs, unreachable objects, external forks, service logs,
artifacts and deployed secret stores were not scanned. Gitleaks' built-in
path/regex allowlists and inline exclusions apply. These results are not a
guarantee that history contains no other secrets.

# Historical paid billing setup — PAID-ENABLE-GATE (staging, test mode only)

## Verdict: NOT READY TO ENABLE

Paid execution stays disabled. Nothing in this document authorises
setting any `PAID_*` flag, running a migration, spending money or
enabling live payments; each of those needs the operator's explicit
go-ahead, and the final enabling decision is a separate operator
decision after every checklist item below is evidenced.

The 13 Dec 2026 PAID-ENABLE-GATE review found three S1 defects
(webhook gate defeating park/refund close-out while prepaid is off;
prepaid-only configuration with no rates, so hard captures and
screenshots could not be delivered; unbounded credit recycling),
17 S2 findings and an S3 cluster. All were latent: paid cannot
enable in production today because the routes are staging-only and
only `sk_test_` keys are accepted. This gate section describes the
**final** behaviour after the fix briefs merge in order
**E → F → G → H**:

- **Brief E (money):** the webhook stays live for prepaid
  park/refund/close-out when prepaid is disabled, `refund.failed`
  is handled, and post-24-hour purchase velocity limits apply.
- **Brief F (capture):** prepaid must not enable or sell packs
  without a non-empty rate configuration for hard captures and
  catalogue screenshots, and failed-capture credit recycling is
  bounded.
- **Brief G (identity/consent):** consent is pinned to 100 credits
  per pack and the held-balance cap; configuration that disagrees
  with the consent wording cannot enable.
- **Brief H (this gate):** per-route enablement, configuration
  prerequisites, card-testing controls and this runbook.

If this section is read before E, F and G have merged, treat their
items as still open. The briefs assign migrations 012 (E), 013 (F)
and 014 (G), but staging already carries
`012-job-content-scrub.sql`; confirm the final migration numbers at
merge time, never renumber an applied migration, and record the
actual applied versions in the preflight below.

The historical postpaid sandbox sections further down this file are
retained as evidence of what was tested. They are not enabling
proof for prepaid, and where they conflict with this gate section
or the code, this section and the code win.

## The prepaid product being gated

- One pack: **USD 5 for 100 credits**, one-time Stripe Checkout,
  card only, no saved payment method. Credits are granted only by
  the verified webhook, never by the return URL.
- A regular capture costs 1 credit, a hard (supplier) capture
  2 credits and a page screenshot 2 credits. Failed captures and
  screenshots are refunded to the balance, subject to the bounded
  recycling limits from Brief F.
- The held balance (balance plus reserved credits) is capped at
  **USD 12**. A purchase that would take the held balance over the
  cap grants no credits; it is parked and refunded in full,
  automatically where possible; failed refunds require operator
  attention.
- Consent version `prepaid-credits-v4` pins the price, credits,
  costs, cap and refund promise above. Changing any of them needs
  new consent wording and a matching configuration change.
- The balance belongs to the guest session, its recovery code and
  optionally a verified recovery email. Pins and captures stay on
  the user's device; no search results are stored server-side for
  reuse.

## Retention evidence (code-verified; not a new retention promise)

These are implementation findings, not new public promises. This evidence
pass does not revise public privacy/terms copy. The current legacy-route
sentence at `privacy.html:50` was updated separately and is checked below
against the current route behavior.

Territory work in #282 adds checkout selection for Australia, New Zealand
and the United States, with billing-country/state validation before granting
credits and a refund attempt on mismatch. A billing-country check does not
verify physical location; the change does not enable paid service.

| Published statement / data class | Code evidence | Finding or mismatch |
|---|---|---|
| Terms: credits have no programmed expiry (`terms.html:48`). | Credit account, purchase, reservation and entry schemas (`migrations/billing/008-prepaid-credits.sql:3-43`) have no credit-expiry field. Checkout expiry only changes a purchase to `expired` and clears its checkout URL (`lib/billing/prepaid.js:196-212`, `511-516`); it does not expire a granted balance. | Verified for programmed credit expiry. Do not confuse checkout-session expiry with credit expiry. |
| Case titles/notes remain in localStorage and do not expire; the in-app clear control preserves them (`privacy.html:42`). | Titles and notes are written/read at `script.js:1231-1244`, `4370-4387`; the clear confirmation explicitly says they are not deleted (`script.js:4419-4427`). | Verified. |
| Pins/captures are client-side IndexedDB and are removed on a page load after reaching 90 days; screenshots have a ~2 MiB item cap and a soft 25 MiB target (`privacy.html:42`, `terms.html:59`). | Constants and size accounting: `script.js:827-840`; age cutoff and deletion/filter: `script.js:964-975`; startup restore calls `loadAll` on `DOMContentLoaded` (`script.js:979-1020`). Matching pure logic is `lib/pin-persistence.js:3-21`. | The 90-day deletion is lazy: it runs when the page loads, not at the instant an item reaches day 90. Old records can remain in browser storage until a later load or user clear. The item size checks the encoded screenshot string length; “about” is appropriate. The total is screenshot-string length plus metadata JSON length and only screenshots are evicted (`script.js:831-840`), so metadata alone can exceed the target as disclosed. |
| Search/results are not retained server-side for reuse (`privacy.html:39,41`). | The scan endpoint emits each result as an SSE response and ends that response (`lib/routes/scan.js:96-110, 280-313`); the handler contains no result persistence. The source-health map stores only source block counters/cooldown time (`lib/scan-scheduler.js:121-159`), not a username or scan result. | No server-side scan-result cache/persistence path was found in the scan route. The source-health cooldown is limited, aggregate in-process state, not reuse of an individual's search result. The SSE header is `Cache-Control: no-cache`, not `no-store` (`lib/routes/scan.js:106-110`), so intermediary cache behavior remains outside this code review. Separate browser-side web-search results are held in a JS `Map` (`script.js:1027, 4157-4168`) and cleared when starting a new scan (`script.js:5148-5154`); this is not server persistence. |
| Paid capture does not save target/result/screenshot in PROBE's database; only credit use is recorded (`privacy.html:47`). | Paid capture performs the fetch and returns the result (`lib/routes/billing.js:590-630`); the credit ledger schema records guest, kind, credits, request/purchase/provider-event references and timestamp, not target/content (`migrations/billing/008-prepaid-credits.sql:35-43`). | Consistent for the prepaid credit ledger/schema reviewed. This does not cover provider-side retention or infrastructure logs. |
| The duplicate-prevention fingerprint is temporary server memory (`privacy.html:47`). | `DuplicateGuard` retains an HMAC key in a `Map`, with five-minute success TTL, one-minute default post-fetch failure cooldown, lazy expiry on the next claim, and explicit release (`lib/credit-capture.js:255-284`); it is not written to DB/logs (same file, comment at 255-258). | Verified. “Next capture” means the next guard claim; an expired map entry can stay allocated until that claim or process restart. |
| No automatic financial-ledger/invite-audit purge (`privacy.html:48`). | Legacy money rows are in `probe_billing.ledger` (`migrations/billing/001-private-ledger.sql:88-100`); prepaid entries and invite audit rows are in `migrations/billing/008-prepaid-credits.sql:35-43` and `migrations/billing/016-paid-beta-invites.sql:1-8`. `Store.scrubExpiredJobs` scrubs job content, prunes identity retention, clears expired pending recovery codes and hosted-checkout URLs (`lib/billing/store.js:477-526`); it does not purge those ledger/invite rows. | Verified: application scrub does not purge these records. There is no application operator retention-purge path in this code; “until an operator purges them” would require an out-of-band database action. Separate accounting/recovery check scripts delete only their own UUID-owned fixtures (`scripts/billing-accounting-check.js:49-60`, `scripts/billing-recovery-check.js:196-201`), not a retention purge. |
| Historical pay-later job content is scrubbed after 7 days terminal / 90 days stuck (`privacy.html:50`). | Legacy postpaid routes return 404 without a paid identity and 503 with one. Terminal jobs use `finished_at < now - 7 days`; queued/leased/reconcile jobs use `created_at < now - 90 days` (`lib/billing/store.js:477-498`). The scrub sets content columns to NULL/scrubbed; it does not delete job rows. Server startup enables scheduled scrub when identity and DB are configured; first pass is after five minutes, then every 24 hours (`server.js:332-336`, `scripts/billing-scrub.js:32-45`). | Thresholds and current route behavior match. Delays remain possible when the service/scrub is off or fails; row deletion is not what this scrub does. |
| Recovery email, pending-address and link retention/removal (`privacy.html:49`, `terms.html:60`). | Verified addresses are stored as plaintext plus lookup hash with no expiry column (`migrations/billing/011-email-recovery.sql:1-15`); pending addresses expire after 72h (`migrations/billing/015-paid-identity-consent.sql:1-19`); links are 30 minutes (`lib/billing/email-recovery.js:31-32, 163-165, 197-199`). Pruning removes expired pending/tokens, used tokens after 7 days and rate rows after 2 days, on attach/request or scrub (`lib/billing/email-recovery.js:72-83`). Removal deletes verified, pending and token rows for the guest (`lib/billing/email-recovery.js:293-304`) and is available through the authenticated route (`lib/routes/billing.js:405-422`). | Pending/token pruning is opportunistic, not exact-at-expiry. The verified email has no timed expiry and remains until removed/replaced. Email is also used for verification/recovery/change/removal notices (`lib/routes/billing.js:303-340, 415-440`), all recovery/security-related; no marketing use is stated in `lib/billing/email-recovery.js:10-15`. The “by request” path is a support process, not an operator deletion route in code. Focused removal test: `test/email-recovery.test.js:326-352`; it asserts only recovery rows are deleted and the 17-credit account survives. |
| Billing session cookie lasts 30 days (`privacy.html:51`). | `Max-Age=2592000` seconds is set in `lib/routes/billing.js:48-50`. | Verified as the browser cookie lifetime; this is not a billing-record retention duration. |
| Suppression stores keyed hashes, not usernames (`privacy.html:54`). | The configured list is parsed from environment or `SUPPRESSION_FILE`; hashes use HMAC (`lib/suppression.js:5-32`), and list refresh is file-mtime based (`lib/suppression.js:43-61`). | No expiry/purge mechanism is defined in this code; the configured hashes persist until the operator changes/removes configuration or file entries. |
| Contact/provider and infrastructure retention (`privacy.html:47,59-60`; `terms.html:60`). | Contact submissions are sent by email (`lib/routes/contact.js:64-71`); paid hard captures/screenshots send targets to Zyte (`lib/routes/billing.js:595-605`); Stripe and mail providers are called through `lib/billing/stripe.js` and `lib/mail.js`. | Code does not establish provider retention for Zyte, Resend, Stripe, Supabase/database backups, Render/Railway, Cloudflare or search providers. Privacy explicitly marks Zyte, Resend, host and Cloudflare periods unverified. Provider terms/retention confirmations and applicable legal review block any end-to-end deletion or full-retention claim; no days are inferred here. |

`node scripts/billing-ledger-retention-audit.js` is a strict dry-run
five-calendar-year age count of legacy `ledger` and prepaid `credit_entries`
rows only (`scripts/billing-ledger-retention-audit.js:3-24`). It opens a
read-only transaction, issues a count-only SELECT and has no mutation mode
(`scripts/billing-ledger-retention-audit.js:8-17, 27-43`). Its focused test
uses synthetic records on either side of the strict cutoff and confirms row
counts are unchanged (`test/billing-retention.test.js:8-43`). It is not a
purge authorization or a determination of legal/provider eligibility, does
not cover related purchase/payment/invite/guest records, and was not run
against a production database.

There is no dashboard product or price ID in the code path:
Checkout creates the line item inline as
`PROBE prepaid credit pack (100 credits)` at USD 5. If the operator
creates a Stripe product for reporting, record it here, but do not
assume the code reads it; using a dashboard price would be a code
change. The Stripe account must be the operator's Australian
account with AUD settlement and USD presentment; the code checks
the account country and default currency before creating Checkout
sessions and refuses anything else.

## Route gating (code-enforced)

Without a paid identity, paid routes return `404`. With an identity,
legacy postpaid routes return `503` before origin, session or body
handling regardless of switches. Prepaid and shared routes retain
their separate gates:

| Surface | Routes | Gate |
|---|---|---|
| Postpaid | `setup`, `replacement`, `recovery`, `resume`, `revoke`, `cap`, `jobs` | `503 paid_disabled` regardless of postpaid or prepaid switches |
| Prepaid | `pack`, `capture`, `recovery-email` and its `request`/`redeem`/`remove` routes | `503 prepaid_disabled` unless prepaid is enabled; authenticated email removal remains available |
| Shared | `session`, `status`, `recovery-code`, `recovery-code/confirm`, `restore-session` | `503` when both surfaces are disabled |
| Public | `GET config` | Readable with a paid identity; reports postpaid disabled and the prepaid configuration |
| Webhook | `POST webhook` | Signed events only; see below |

If a previous pack checkout has a different or missing country, or did
not require a billing address, it is not replaced automatically. If the
earlier selection is wrong, tell the customer not to pay that checkout.
Support can inspect the Stripe session and, if it is still open and unpaid,
expire it in Stripe; wait for its verified expiry webhook to resolve the
purchase before asking the customer to retry. If payment has completed or
its outcome is uncertain, resolve the payment instead; never clear the
purchase or create another checkout blindly. Stripe Checkout normally expires
after 24 hours, but release also depends on processing the expiry event; there
is no guaranteed upper bound if delivery or processing fails. Escalate stuck
sessions to support rather than promising a fixed release time.

The inactive postpaid consent handlers reject a missing `termsHash`;
their routes currently return `503` before reaching those handlers.

Webhook events are classified only after signature verification.
Prepaid events (pack completion or expiry, `charge.refunded`,
`charge.dispute.created`, `refund.failed`) are always processed,
including while prepaid is disabled, so park/refund/close-out
still runs after a rollback. Identifiable postpaid events (setup,
recovery or collection metadata) return `503` while postpaid is
disabled, apart from the isolated operator acceptance fixture
documented below. Unsigned webhook requests return `503`.

## Enable prerequisites (code-enforced)

`loadPrepaidConfig` fails closed and logs every failed
prerequisite by name (names only, never secret values), for
example `prepaid disabled; failed prerequisites: ZYTE_API_KEY,
RESEND_TO`. All of the following must hold before
`PAID_PREPAID_ENABLED=1` can enable anything:

- Staging identity (`PROBE_STAGING=1` on the staging service) and
  `PAID_PREPAID_ENABLED=1`. Production cannot enable prepaid.
- `STRIPE_SECRET_KEY` in `sk_test_` form only, and
  `STRIPE_WEBHOOK_SECRET` in `whsec_` form.
- `DATABASE_URL`, `ZYTE_API_KEY` (hard captures and screenshots
  are part of the pack, so the supplier key must exist before any
  pack is sold), `RESEND_API_KEY`, `RESEND_FROM` and `RESEND_TO`
  (recovery mail needs the sender; operator alerts need the fixed
  recipient).
- `PAID_ORIGIN` as the exact HTTPS staging origin, with
  `TURNSTILE_SECRET` set and `TURNSTILE_HOSTNAMES` including the
  paid-origin hostname.
- `PAID_RATE_CONFIG_PATH` pointing at a readable private JSON rate
  card (under `billing-private/` if inside this checkout) with:
  - `prepaidCreditsPerPack` exactly `100`;
  - `prepaidCapMode` exactly `balance`;
  - `prepaidNewGuestMaxPacks24h` an integer from 1 to 100;
  - after Brief F, the non-empty rate entries for hard captures
    and catalogue screenshots. Prepaid must not enable with an
    empty rate list.
- `PAID_PREPAID_MIGRATIONS_VERIFIED=1`, the operator's attestation
  that the migration preflight below has been run against this
  database. Reset it whenever the database or migration set
  changes; never copy it between services.

### Migration preflight (operator-run, documented)

Migration state is not checked synchronously at startup, so this
preflight plus the attestation flag above is the gate:

1. With the operator's separate authorisation for staging database
   writes, run the gated migration command (see "Migration and
   validation" below). It verifies checksums of applied
   migrations and applies new ones atomically; it is a write, not
   a read-only check.
2. Record the applied migration versions (confirm the final E/F/G
   numbers; see the numbering note above), the date and the
   deployed commit. Record no connection details or secrets.
3. Run the read-only readiness check (`npm run billing:check`)
   under its own authorisation and record pass/fail.
4. Only then set `PAID_PREPAID_MIGRATIONS_VERIFIED=1` on staging.

## Stripe configuration checklist (operator-only)

None of these are done by code changes or offline tests. Record
the date, the dashboard location checked and pass/fail for each;
never record secret values or screenshots of secrets.

- [ ] **Test-mode prefix check:** on staging, confirm by prefix
  class only that the Stripe secret key is `sk_test_` and the
  webhook secret is `whsec_`. If a live key is present, stop and
  rotate to test mode before any paid work.
- [ ] **Prepaid product:** confirm the inline Checkout line item
  reads `PROBE prepaid credit pack (100 credits)` at USD 5, card
  only, and that the card-only payment method configuration
  (`PROBE sandbox card-only setup v1`) is active in test mode with
  every non-card method off. Record any dashboard product created
  for reporting; the code does not read it.
- [ ] **Webhook endpoint:** register
  `https://<staging-host>/api/paid/webhook` in test mode and
  subscribe to exactly the events the code handles:
  `checkout.session.completed`,
  `checkout.session.async_payment_succeeded`,
  `checkout.session.expired`, `payment_intent.succeeded`,
  `payment_intent.payment_failed`,
  `payment_intent.requires_action`, `payment_intent.processing`,
  `payment_intent.canceled`, `charge.refunded`,
  `charge.dispute.created` and `refund.failed`. Confirm the
  endpoint signing secret matches the staging environment by
  class, and that no live-mode endpoint points at staging.
- [ ] **Radar rules record:** in the Stripe dashboard, record the
  Radar rules that will govern pack purchases before enabling:
  each rule's condition and action (block, review or 3DS), whether
  it is in test or live mode, velocity limits on card testing,
  and the date the operator reviewed them. Dashboard proof is an
  operator item; code and tests cannot evidence Radar state.
  | Rule | Action | Mode | Reviewed |
  |---|---|---|---|
  | _(operator to complete)_ | | | |
- [ ] **Fee verification:** verify the actual Stripe fee schedule
  for the operator's Australian account on USD payments, then
  work the pack economics with real numbers: gross USD 5, less
  Stripe percentage and fixed fees, less currency-conversion or
  settlement costs to AUD, less worst-case supplier cost if all
  100 credits are spent on the most expensive capture path, less
  refund and dispute fee exposure. The operator signs off that
  the pack is not loss-making, or records an accepted loss.
  Estimates from this document or from memory do not count.
- [ ] **Resend domain and alert demonstration:** verify the
  sending domain (SPF/DKIM) for `RESEND_FROM`, then demonstrate
  an operator alert end to end: trigger a test alert to
  `RESEND_TO` through the staging alert path, confirm inbox
  receipt, and confirm the log shows no `ALERT_EMAIL_FAILED`.
  Also confirm a recovery email arrives at a user address. Until
  this is done and dated here, alert proof is **pending**; log
  lines alone are not a proven alert channel.
- [ ] **Turnstile separation:** staging uses its own Turnstile
  widget, secret and hostname allowlist, separate from production
  (see STAGING.md). Confirm the `paid` action is exercised in the
  staging end-to-end run below.

## Card-testing controls

- Pack purchase requires a **fresh** Turnstile token minted for
  that purchase (`cfToken` in the `POST /api/paid/pack` body),
  verified server-side before any Checkout session is created. A
  token from session creation must not be reused. The client must
  acquire the token immediately before the purchase request; at
  the staging tip there is no pack-purchase button in the paid
  panel, so wiring the client (consent, fresh token, redirect) is
  still required before enabling.
- Every paid Turnstile check (session, restore, recovery email,
  pack) requires the exact `paid` action and an allowlisted
  hostname (`requireAction`), so a token minted for a free surface
  cannot be replayed against paid routes.
- New-guest velocity is bounded by `prepaidNewGuestMaxPacks24h`
  in the rate card; Brief E adds the post-24-hour velocity limit.
  The USD 12 held-balance cap bounds exposure per guest.
- Radar rules and their dashboard proof remain operator items
  (above). Turnstile and velocity limits do not substitute for
  Radar review on a card-testing surface.

## Staging test-mode end-to-end (operator-run)

Execution is an operator item; offline tests do not substitute.
Run on staging only, test cards only, after E, F and G have
merged and the prerequisites above pass. Record date, deployed
commit and pass/fail per step; no secret values.

1. Confirm the test-mode prefix check and that
   `GET /api/paid/config` reports prepaid enabled, postpaid
   disabled, 100 credits and the USD 12 cap.
2. Confirm every postpaid route (`setup`, `replacement`,
   `recovery`, `resume`, `revoke`, `cap`, `jobs`) returns `503`
   in this prepaid-only deployment.
3. Create a session (fresh `paid` Turnstile token), save the
   recovery code, and restore the session in a second browser
   profile.
4. Buy a pack with a Stripe test card. Confirm the signed webhook
   grants exactly 100 credits once, and that resending the event
   from the dashboard grants nothing further.
5. Spend credits: one regular capture (1), one hard capture (2)
   and one screenshot (2). Confirm balances, and that a failed
   capture is refunded.
6. Buy packs up to the USD 12 held-balance cap, then attempt one
   more purchase that would exceed it. Confirm no credits are
   granted, the purchase is parked, the automatic refund is
   requested, and `charge.refunded` closes it out.
7. Refund a granted pack from the dashboard and confirm the
   matching credits are removed. Repeat the close-out check for
   a dispute in test mode if the dashboard allows it, and for
   `refund.failed` handling from Brief E.
8. Attach and verify a recovery email, restore the balance by
   email link, then remove the email and confirm the notices
   arrive.
9. Confirm card-testing controls: pack purchase without a token,
   with a replayed token and with a token minted for another
   action all fail before Checkout; new-guest velocity limits
   refuse excess purchases.
10. Rollback drill: unset `PAID_PREPAID_ENABLED`, confirm pack
    and capture return `503`, then resend a signed prepaid webhook
    event and confirm park/refund/close-out still processes.
    Re-enable only if the drill is part of an approved enabling
    run.

## Rollback behaviour

To roll back, unset `PAID_PREPAID_ENABLED` (or set it to `0`) on
staging and redeploy or restart as the platform requires. Then:

- Pack purchase, capture and recovery-email routes return `503`;
  no new packs can be sold and no credits can be spent.
- The webhook stays live: signed prepaid events still park and
  refund cap-exceeded purchases and remove credits on refund or
  dispute. Do not delete the webhook endpoint or rotate its
  secret until in-flight purchases have settled.
- Postpaid routes remain unavailable regardless of switches. Identifiable
  postpaid webhook events remain gated unless postpaid is separately enabled.
- Balances are preserved in the ledger; rollback does not erase
  credits, debt or consent records. While both surfaces are off,
  shared session/status routes also return `503`, so users cannot
  view balances until a surface is re-enabled.
- Re-enabling requires the prerequisites above to pass again,
  including a still-valid migration attestation for the same
  database.

## Live-key gate

Live keys cannot enable paid execution today, by design:
configuration accepts only `sk_test_`, the Stripe client refuses
non-test keys, webhook and Checkout handling reject live-mode
objects, and the paid routes exist only on staging identity.
Moving to live payments therefore requires **an explicit code
change** (reviewed, with the production identity design) **plus
the operator's recorded enabling decision** after this checklist
passes in test mode. It is never a flag flip or a key swap.
Until then: `sk_test_` only, staging only, paid disabled.

## Operator-only gates summary

| Gate | Status |
|---|---|
| Radar rules record and dashboard proof | Pending — operator |
| Stripe fee verification and pack economics sign-off | Pending — operator |
| Resend domain verification and alert demonstration | Pending — operator |
| Staging test-mode prefix check | Pending — operator |
| Migration preflight and attestation | Pending — operator |
| Staging test-mode end-to-end execution | Pending — operator |
| Pack-purchase client wiring (consent + fresh Turnstile) | Pending — code + operator review |
| Final enabling decision | Pending — operator, separate decision |


## Historical postpaid sandbox record

## Implemented, but locked

**Current USD implementation:** the operator reported completing migrations
005/006, and commit `85b716c` was pushed and verified deployed on staging.
Migration 004 and the 532-microusd Stats import were applied by the operator. New customer records,
reservations, ledger amounts, caps and Stripe presentment now use USD.
Migration 006 labels all existing financial/session records AUD and freezes
them without conversion; historical AUD Stripe acceptance below is not USD
acceptance. Use a separate browser profile for fresh USD sessions.

The equal-share policy, pre-credit consent, exact per-guest fractional carry
and atomic allocation posting are implemented. Public execution remains locked
pending the remaining supplier/customer-batch and launch gates. Keep both
`PAID_MONEY_PATH_VERIFIED=0` and `PAID_USD_MONEY_PATH_VERIFIED=0`. An old AUD
verification setting alone cannot enable the new money path. No new supplier
requests or payments are authorized by these code changes.

### Observed USD sandbox acceptance (2026-11-12 UTC)

The operator separately authorized these test-mode actions after deployment:

| Scenario | Verified result |
|---|---|
| Hosted USD card setup | Confirmed, active zero-cap fixture, one signed setup event |
| Synthetic USD 1.00 success | Succeeded, zero remaining debt, exactly one payment ledger entry and one signed payment event |
| Decline | `card_declined`, failed collection, USD 1.00 debt retained, zero payment ledger entries, one signed event, spending paused |
| Authentication required | `authentication_required`, failed collection, USD 1.00 debt retained, zero payment ledger entries, one signed event, spending paused |
| Lost response | Initially uncertain with no payment entry; signed webhook reconciled the succeeded USD 1.00 test payment, zero debt and exactly one payment entry; spending stayed paused |
| Hosted USD debt recovery | Existing authentication fixture's USD 1.00 debt settled; recovery confirmed, collection succeeded, zero debt, exactly one payment ledger entry and one signed payment event; guest remained `action_required` |
| Explicit USD recovery resume | Separately authorized resume changed only the fixture to `active`; zero spending cap, zero debt, USD 1.00 paid and exactly one payment entry were preserved; public execution remained disabled |
| Hosted USD card replacement | Setup confirmed with one signed setup event and a changed card; zero debt, USD 1.00 paid and exactly one existing payment entry were preserved; guest stayed `action_required`, zero cap and public execution disabled |
| Explicit USD replacement resume | Separately authorized resume returned the verified fixture to `active`; changed card, zero debt, USD 1.00 paid, exactly one existing payment entry and zero cap were preserved; public execution remained disabled |

Stripe retrieval verified test mode, USD, amount, customer, method and guest
ownership for all payment scenarios. No real money moved and no supplier
requests occurred. Public paid execution was independently verified disabled.
All listed USD Stripe sandbox acceptance paths are now verified, including
hosted recovery, replacement and their separate explicit resumes. This does
not verify customer-owned supplier allocation or authorize public paid execution.
Historical AUD results were not substituted for USD proof. The authentication
fixture is `7604ef47-7cb3-4d65-8d48-0ca2f879becd`; recover only its existing
synthetic debt, never create a second payment claim.

### Bounded customer-owned supplier acceptance

The operator authorized one campaign of **two real HTTP requests**, HackerOne
`born2hack` and missing control `prbad7f0291ab`, no retries/browser, with a
10,000-microusd (USD 0.01) supplier-share ceiling per request and zero PROBE
margin. This is a customer-ledger ceiling, **not a hard Zyte account spending
cap**. Supplier credit can be consumed; over-ceiling evidence stays held.

The private Bearer-authenticated
`POST /api/staging-billing-supplier-acceptance` endpoint accepts:

- `start`: confirmation `two-http-usd-allocation-no-retries-v1` and the existing
  signed, zero-cap USD success fixture's `guestId`. The operator-owned fixture
  accepts the new terms and reserves USD 0.02 for these two requests only.
  Its lifetime cap includes the previously paid synthetic USD 1.00.
  Fixed job UUIDs and a database advisory lock prevent restarting the campaign,
  even after interruption. Production/public worker execution remains disabled.
- `status`: same confirmation, no guest ID or other parameters. No extraction.
- `post`: same confirmation, one raw Stats API `page` and operator-verified
  `manifest`. Exactly two HackerOne requests in organization 1053513 must match
  the actual jobs, provider references, successful positive/missing outcomes,
  supplier timestamps, comparable HTTP features and pre-credit cost basis.
  Dashboard membership/pricing verification is still required: local timestamps
  or matching counts alone are not substituted for supplier evidence.

Posting reuses the normal Stats import, allocation, ledger/remainder and
idempotency code, then replays the saved allocation and compares the guest's
complete status before/after. Both jobs must be settled, reservations zero
and replay unchanged. It neither contacts Stripe nor makes another supplier
request. Public execution and both verification switches must stay off.
An interrupted or uncertain dispatch is held for review, never reissued.

Operators can verify the deployed client-to-pooler TLS connection via
`GET /api/staging-billing-health` with the existing staging Bearer key.
It is staging-only, performs a read-only check, returns no credentials, makes
no Stripe/Zyte calls and is limited to one check per 30 seconds.
The default health endpoint does not open database connections.

Connection and migration checks inspect the client's encrypted, authorized
TLS socket. With Supavisor, `pg_stat_ssl` describes the pooler-to-database
connection, not our client-to-pooler connection. Certificate verification
remains mandatory; it is not disabled to accommodate the pooler.

This checkout includes a private PostgreSQL guest ledger, budget reservations,
durable leased jobs, Zyte adapter, Stripe-hosted card setup, signed webhooks,
authoritative usage reconciliation and daily/threshold test collection. The
optional panel beside the free search is off by default; paid results stay
separate and never overwrite free evidence.

The private schema through migration 004 has been migrated on staging and the
deployed read-only connection check passed with verified client TLS. Historical
AUD sandbox payments and the four-request supplier trial are recorded below;
they are not new USD acceptance. Render secrets are not locally available.
One batch is measured, not universal future launch rates. Keep `PAID_INFRA_ENABLED=0`
and `PAID_WORKER_ENABLED=0`. This is not an approved production money path.
`PAID_MONEY_PATH_VERIFIED` is an additional unresolved acceptance gate, not a
default activation. A missing/invalid setting locks public setup, execution and
payment webhooks. Only the isolated, zero-cap operator setup acceptance
exception documented below admits its own signed setup webhooks while locked.
The web process never starts a worker or makes startup provider calls.

## Private environment

Configure **probe-staging only**, never the production service:

- `PROBE_STAGING=1`
- When `RENDER` is set, the runtime also requires Render's
  `RENDER_SERVICE_NAME=probe-staging`; other services cannot enable these paths.
- `PAID_INFRA_ENABLED=0`
- `PAID_WORKER_ENABLED=0`
- `PAID_MONEY_PATH_VERIFIED=0`
- `PAID_USD_MONEY_PATH_VERIFIED=0` (fresh USD acceptance required)
- `PAID_BROWSER_ENABLED=0` (separate default-off browser isolation gate)
- `PAID_RECONCILIATION_ENABLED=0`
- `PAID_PREPAID_ENABLED=0` until the PAID-ENABLE-GATE checklist at the
  top of this file passes and the operator makes the separate
  enabling decision. Prepaid also requires `RESEND_API_KEY`,
  `RESEND_FROM`, `RESEND_TO` and, after the migration preflight,
  `PAID_PREPAID_MIGRATIONS_VERIFIED=1`; see the gate section for the
  full prerequisite list and the rate-card fields
  (`prepaidCreditsPerPack=100`, `prepaidCapMode=balance`,
  `prepaidNewGuestMaxPacks24h`).
- `PAID_ORIGIN`: exact HTTPS browser origin, no trailing slash/path, e.g.
  the actual staging custom domain. Never infer it from request Host headers.
- `DATABASE_URL`: Supabase **session** pooler URI (normally port 5432);
  percent-encode private credentials. No Supabase Auth or public Data API.
- `DATABASE_CA_CERT_PATH` if Node needs the official Supabase CA chain, mounted
  as a secret file. All operator/runtime pools require verified TLS; URI SSL
  overrides are stripped. Never use `rejectUnauthorized: false`.
- `STRIPE_SECRET_KEY`: `sk_test_...` only. Live/publishable keys cannot enable.
- `STRIPE_WEBHOOK_SECRET`: endpoint-specific `whsec_...`.
- `ZYTE_API_KEY`: private supplier key.
- Existing `TURNSTILE_SECRET`, `TURNSTILE_HOSTNAMES`: must include the exact
  paid-origin hostname. Paid session issuance reuses the existing widget and
  server verification with action `paid`, plus bounded IP rate limiting.
- `PAID_RATE_CONFIG_PATH`: private, operator-measured JSON rate card. If inside
  this checkout, it **must** be beneath `billing-private\`, which is ignored by
  Git and denied by GET/HEAD static serving. Render secret-file paths outside
  the web root are also supported. Never put rates/evidence in public JSON.

Secrets must never be pasted into chat, logs, browser code or this document.
Driver/provider errors are sanitized rather than echoing connection details.

## Migration and validation, with separate authorization

After an operator separately authorizes staging database writes:

```powershell
Set-Location C:\dev\probe\probe-staging
.\scripts\billing-local.ps1 -Action Migrate `
  -CaCertificatePath "$env:USERPROFILE\Downloads\prod-ca-2021.crt"
```

The local helper prompts for an explicit staging-project confirmation and
secure database credentials. It first verifies the connection read-only, then
requires staging, `PAID_INFRA_ENABLED=0`, PostgreSQL 14+ and TLS for migration.
The migration takes a transaction-scoped advisory lock, verifies the immutable
SHA-256 of previously applied versioned SQL, and atomically applies new
migrations. Never edit an applied migration: add another version. The
digest uses canonical LF endings. Legacy Windows CRLF digests are accepted
only for otherwise byte-identical SQL; migration history is not rewritten.
All substantive changes still fail checksum validation. The
`probe_billing` schema is private, with no PUBLIC/anon/authenticated schema
access; use a controlled dedicated database role and do not expose it through
Supabase's API. Migrations are not run on web startup.

Migration `004-zyte-stats-evidence.sql` adds private domain-aggregate evidence
tables only. To import a Zyte Stats API time window after that migration has
been separately authorized and applied, run this from the local staging
checkout:

```powershell
.\scripts\zyte-stats-import.ps1 -StartTime '2026-11-09T07:30:00Z' -EndTime '2026-11-09T07:31:00Z'
```

The helper loads the DPAPI-protected
`%LOCALAPPDATA%\PROBE\secrets\zyte-dashboard-key.clixml`, asks for an explicit
USD-evidence confirmation and staging Session-pooler credentials, then uses
read-only, paginated GET requests to the Zyte Stats API. It requires the
separate stats migration, verified PostgreSQL TLS, and
`PAID_INFRA_ENABLED=0`. Reimporting an identical snapshot is idempotent; if
the provider returns different data for an already-imported organization and
window, import stops for review instead of replacing evidence.

The imported response and exact decimal cost fields are stored only in
`probe_billing.zyte_stats_imports` and `probe_billing.zyte_stats_domains`.
These records contain organization/window/domain aggregates, have no customer
or job identifiers, and are never passed to `billing:reconcile`. The stats
endpoint's status-code aggregates describe Zyte responses, not target-site
HTTP statuses. Stats aggregation does not provide exact per-request prices.

### USD equal-share allocation policy (approved 2026-11-11)

The operator approved allocating measured domain/window totals equally across
comparable requests, rather than requiring unavailable full-precision
individual supplier prices. This supersedes the earlier exact-per-request
requirement for this allocation policy. It does not establish a universal
fixed rate: each batch uses its own imported supplier total.

`domain-window-equal-share-usd-v1` requires complete supplier-request membership,
matching request and supplier-status counts, and operator verification that the
pricing conditions are comparable. Matching counts alone do not prove membership:
an external dashboard user/test request can replace a missing local request
without changing the count. The supplier request IDs and reporting-window
membership must be checked against the dashboard. Local dispatch timestamps
are not substituted for supplier timestamps.

The initial allocator supports only the verified HTTP feature set
(`httpResponseBody`, `httpResponseHeaders`, `customHttpRequestHeaders`), with
one IP selection per domain/window. Browser or additional features, mixed
pricing conditions, missing members/status evidence, duplicate IDs and
conflicting snapshots stop allocation for review.

Each request receives an exact rational share in **USD millionths**. Customer
shares remain `customer_candidate`; PROBE's tests, duplicates, PROBE errors,
provider failures and uncertain outcomes remain `probe_absorbed`. Absorbed
shares stay with PROBE and are never redistributed to customers. Successful
supplier responses to target 404s can be customer candidates; target status is
not supplier billability. No per-request rounding is performed.

Migration `005-usage-allocation-evidence.sql` adds allocation evidence tables
and dispatch metadata to attempts. Future worker/trial dispatches retain the
domain, transport/IP selection, features, request-byte count and dispatch time
before calling Zyte, without retaining the URL, username or credentials in
that metadata. Existing attempts have null metadata; do not fabricate it.
Migration `007-redirect-request-accounting.sql` adds one durable request row per
Zyte hop and permits multiple supplier postings for one job while keeping one
aggregated customer ledger entry. Apply migrations 005, 006 and 007 in order
before deploying the paid redirect path. Migration 007 does not change existing
AUD balances or reinterpret their currency.

An operator manifest contains:

```json
{
  "schemaVersion": 1,
  "policy": "domain-window-equal-share-usd-v1",
  "organizationId": 1053513,
  "startTime": "2026-11-09T07:30:00Z",
  "endTime": "2026-11-09T07:31:00Z",
  "windowMembershipVerified": true,
  "pricingConditionsVerified": true,
  "costBasis": "pre-credit",
  "costBasisVerified": true,
  "evidenceReference": "private-dashboard-membership-reference",
  "requests": [
    {
      "providerReference": "dad53365fffa63076d291e50d0edf2f6",
      "domain": "tellonym.me",
      "supplierTimestamp": "2026-11-09T07:30:14.204Z",
      "providerStatus": 200,
      "purpose": "test",
      "pricing": {
        "mode": "http",
        "ipType": "automatic",
        "features": ["httpResponseBody", "httpResponseHeaders", "customHttpRequestHeaders"]
      }
    }
  ]
}
```

This shows the format only: the confirmed four-request batch needs **all four
members**, not this one-row example. Do not set the verification flags before
actually checking membership, pricing conditions and the supplier's pre-credit
usage basis. A net payment or credit-adjusted total must not be relabeled as
pre-credit evidence. Customer candidates
add `currency: "usd"`, pseudonymous `guestId`, `jobId`, and `result`; other
purposes must not carry customer ownership. These are evidence labels, not
proof of current consent or permission to post debt. Save manifests under
`billing-private` or outside the web root, never include emails or credentials.

After separately authorizing and applying migration 005, an operator can save
the plan using the existing local secure credential helper:

```powershell
.\scripts\billing-local.ps1 -Action Allocate `
  -StatsImportId '8f90c4ba-cbf2-4606-868e-bac982c84d2a' `
  -AllocationManifest 'C:\private\zyte-membership.json' `
  -CaCertificatePath "$env:USERPROFILE\Downloads\prod-ca-2021.crt"
```

This requires confirmation `probe-allocation-staging`, disabled worker/spending,
and verified database TLS. Identical replays return the same allocation ID;
conflicts stop without overwriting evidence. Each supplier ID can belong to
only one saved allocation per organization, preventing double allocation
across overlapping Stats windows. Evidence inserts are atomic.

The allocation command makes **no supplier API calls, no payments, and no
customer-ledger writes**. The persisted plan remains `evidence_only`. A separate
posting transaction consumes its saved allocation UUID, not raw Stats totals.

Customer wording for the USD path must describe the rule honestly:
"Your share of measured supplier usage before promotional credits, allocated
equally across comparable requests, plus the separately disclosed PROBE margin.
All charges are in USD." This is reflected in the new consent version and
fingerprint, browser meter and Stripe setup disclosure. Fresh consent and
USD sandbox acceptance are required; old consent/proof is not reused.
The operator chose to preserve/freeze existing AUD records, not convert them.

After applying migration 006, post a saved allocation with:

```powershell
.\scripts\billing-local.ps1 -Action Post `
  -AllocationId '<allocation UUID returned by Allocate>' `
  -CaCertificatePath "$env:USERPROFILE\Downloads\prod-ca-2021.crt"
```

Confirmation is `probe-usd-post-staging`. This changes verified customer debt
but makes **no Stripe or supplier requests**. All guest locks are acquired in
UUID order. Each customer label must match the actual USD job, current USD
consent and terms hash, successful attempt, supplier ID, result, dispatch
domain and pricing features. Over-cap, missing or conflicting evidence rolls
back the entire allocation. Revocation does not erase already-incurred usage.

Posting floors only the combined exact share and that guest's prior remainder,
carries the reduced fraction forward on that same guest, adds the authorized
integer margin and releases the reservation in one transaction. Zero-whole-micro
usage is recorded as usage, not falsely marked absorbed. Replays return the
saved receipt without advancing debt or remainder twice. JSONB key reordering
does not invalidate the evidence digest.

PROBE-absorbed shares never move to customers. A matching local USD error or
uncertain job releases its reservation without customer debt or margin. Missing
supplier IDs cannot be guessed; unmatched local work stays held for review.
The confirmed four controls were operator tests, so their entire 532 microusd
stays with PROBE and cannot become customer debt. Legacy AUD records are not
modified by posting.

`billing:reconcile` now accepts **only a saved allocation UUID**. The old
arbitrary whole-cost JSON path is disabled. `Store.reconcileFixture` is limited
to explicitly synthetic accounting fixtures with execution disabled; it is
not a customer-reconciliation API.

Local tests require no secrets or remote services:

```powershell
node --test test\allocation-posting.test.js test\usage-allocation.test.js test\zyte-stats.test.js test\billing*.test.js
npm run build:assets
npm run check
```

The actual concurrency/restart/accounting test is skipped without an existing
dedicated **local TLS PostgreSQL**. To run it, privately set
`PROBE_BILLING_TEST_DATABASE_URL` to localhost/127.0.0.1/::1 and a database named
`probe_billing_test_<suffix>`. Optionally set `PROBE_BILLING_TEST_CA_PATH`. It
refuses remote hosts, uses migrations twice and deletes only its UUID-owned
fixtures. It leaves the test schema/migration history for repeatability.
Mock SQL/unit assertions do **not** prove Postgres concurrency safety.
The development-only PGlite test also executes the actual migration/trigger,
JSONB, zero-whole-micro usage, rollback and posting/replay SQL on embedded
PostgreSQL without credentials. It does not replace pooler/TLS, multi-process
concurrency or real USD Stripe acceptance.

When local PostgreSQL and Render Shell are unavailable, an authorized operator
can run the same accounting fixtures through
`POST /api/staging-billing-accounting` using the existing staging Bearer key
and exactly `{"confirmation":"uuid-owned-accounting-fixtures-v1"}`.
Unlike the health check, this **writes temporary ledger fixtures**. It requires
the exact staging service, `PAID_INFRA_ENABLED=0`, `PAID_WORKER_ENABLED=0`,
`PAID_MONEY_PATH_VERIFIED=0`, verified TLS and an already-migrated **empty guest
ledger**. A database session advisory lock excludes concurrent fixture runs
across app instances; HTTP calls are also limited to one per five minutes.
It does not migrate, change settings, send provider requests or call Stripe.
Cleanup targets only this invocation's UUID-owned records, and cleanup failure
is an explicit failed check. An interrupted run can leave fixtures behind;
subsequent runs refuse to proceed rather than deleting unfamiliar records.
This proves real database accounting behavior with simulated payment/provider
objects, **not** Stripe webhook signatures or supplier invoice linkage.
The response nests the read-only TLS preflight under `database`; the accounting
fixtures themselves are writable and are explicitly marked `fixtureWrites`.

On 2026-11-09 UTC, the hosted PostgreSQL 17 check passed all 17 accounting
checks, including concurrent cap/collection claims, duplicate/out-of-order
payment events, cent remainders, recovery without redispatch, absorbed defects/
unknown outcomes, billable inconclusive results and payment-failure suspension.
UUID-owned fixtures were removed. No Stripe/Zyte requests occurred in that run.
Keep `PAID_MONEY_PATH_VERIFIED=0`: Stripe and supplier acceptance remain open.

`GET /api/staging-billing-stripe-health`, authenticated with the staging Bearer
key and the same disabled-spending gates as accounting, performs one Stripe
account retrieval with the test key to verify AU/AUD configuration. It reports
only safe configuration flags, not account identity or credentials; it creates
no customer, setup, payment or database record and calls no supplier. Database
and Stripe readiness share the 30-second limit. Presence of a webhook secret
is **not** proof of signature delivery or successful payment acceptance.

### Isolated hosted Stripe setup acceptance

The historical setup-start procedure below is currently disabled by
`postpaid_setup_unavailable`, including for isolated acceptance, until
legacy setup can enforce the billing-territory policy.

With the three spending switches still exactly `0`, a configured test key and
webhook signing secret, operators can POST to
`/api/staging-billing-stripe-setup` using the staging Bearer key and
`{"action":"start","guestId":"<operator-generated-v4-uuid>","confirmation":"stripe-test-setup-only-v1"}`.
The UUID is a durable retry key, not a public guest token. The response contains
a Stripe-hosted test setup URL. Use only a Stripe test card and fictional
details; never enter a real card. This creates a test customer/Checkout setup
and private acceptance guest with a **zero spending cap**, not a supplier job,
usage debt or charge. Public session/setup/jobs routes remain locked.
Repeat with `action:"status"` and the same UUID to inspect signed setup
confirmation; no card, customer reference or identity is returned.

While paid billing is locked, `/api/paid/webhook` admits only correctly signed
test Checkout setup events matching that acceptance terms hash, exact saved
Checkout ID, guest token hash and zero cap. It uses the normal authoritative
Stripe retrieval/ownership/confirmation path. Nonfixture events and payment
events are rejected; production cannot enable this exception.
The acceptance fixture is deliberately retained across restarts/webhook retries
until explicit cleanup after testing. An uncertain setup is not blindly
re-created. Hosted setup and signed delivery do **not** prove payment recovery
or provider billing; `PAID_MONEY_PATH_VERIFIED` must remain `0`.

The current Stripe Checkout API no longer accepts `payment_method_types` on
session creation. Setup instead uses a dedicated test-only payment method
configuration named `PROBE sandbox card-only setup v1`, leaving the account's
default configuration unchanged. The adapter creates it idempotently when
absent, turns every listed non-card method off, and verifies effective card-only
settings before creating Checkout. An altered configuration fails closed.
PaymentIntent collection uses the same verified configuration; the current
Stripe API removed `payment_method_types` for PaymentIntents as well.

### Isolated Stripe test-payment acceptance

The same authenticated operator endpoint supports
`{"action":"pay","guestId":"<v4-uuid>","scenario":"success","confirmation":"stripe-test-payments-v1"}`.
The success UUID must be the signed, hosted setup fixture. `decline`,
`authentication` and `unknown` require fresh UUIDs and fixed Stripe test
PaymentMethods, never user-supplied card information. Each scenario is durably
bound in a cancelled `StripeAcceptanceFixture` job; it is never provider work.
The attached decline scenario uses Stripe's documented
`pm_card_chargeCustomerFail`; ordinary issuer-decline test cards cannot be
attached to customers. Authentication uses `pm_card_authenticationRequired`.
These actions now seed a **synthetic USD 1.00 balance** and one collection whose ID
is the fixture UUID. This is not supplier usage or a customer invoice.
They call the normal `collect`/`paymentResult` path with test credentials only.
Repeated calls reuse that collection, PaymentIntent or original idempotency
key. Public actions, workers and provider execution remain disabled.

The `unknown` scenario deliberately discards the successful Stripe API
response once to simulate a lost response. It freezes spending, then uses the
normal signed webhook or original collection key to recover without another
payment. This is a simulated network fault against a real sandbox PaymentIntent,
not proof of every real outage case or the full 20-hour recovery window.
Use `action:"payment-status"` with the same scenario/UUID to inspect ledger,
Stripe outcome and actual signed event counts. Only fixed USD 100-cent
collections owned by zero-cap acceptance guests may pass the locked webhook
exception; all other payment events remain rejected. Fixtures/test customers
are retained for webhook retries and explicit later cleanup.

`repair-rejected` is restricted to the original success acceptance fixture
when Stripe has definitively rejected its old request key after parameter
correction (`StripeIdempotencyError`). It requires no saved PaymentIntent, no
payments, an uncertain collection and a complete customer-scoped Stripe lookup
with no matching intent. Only then is a corrected request key durably recorded.
This is not a production/unknown-outcome retry policy and cannot be used for
arbitrary collections or repeatedly change keys.

Stripe can clear a declined PaymentIntent's primary `payment_method`. Ownership
then uses its authoritative `last_payment_error.payment_method` only for
`requires_payment_method`, retaining exact saved-method matching. Missing or
foreign methods still fail. Failed-payment accounting errors freeze collection
and spending rather than leaving an active guest after an unrecorded decline.

### Observed sandbox acceptance results (2026-11-09 UTC)

Historical **AUD** proof only. None of these results verifies the new USD path.

| Check | Observed result |
|---|---|
| Hosted test-card setup | Confirmed through actual signed event and authoritative Stripe retrieval |
| AUD 1.00 test success | Stripe succeeded; debt zero; exactly one payment ledger entry |
| Attached-card decline | `card_declined`; collection failed; no payment entry; spending paused |
| Off-session authentication | `authentication_required`; collection failed; no payment entry; spending paused |
| Simulated response loss | Initially uncertain/frozen; actual signed webhook recovered the same payment; exactly one payment entry |
| Repeated collection call and operator webhook resend | Success/recovery ledger entries remained exactly one |
| Signed event delivery | Success, decline, authentication and response-loss fixtures each have an accepted payment event |

Two successful synthetic AUD 1.00 **test** payments occurred; no real funds
moved and no Zyte/supplier calls occurred. Test fixtures remain zero-cap and
spending-suspended for inspection/retries. Production was not changed.
The earlier deprecated API requests created no PaymentIntent; one-time
corrected-key repair required definitive rejection plus a complete empty
customer-scoped lookup. This is distinct from unknown-outcome recovery.

These results verify the exercised sandbox paths, not provider accounting,
the full 20-hour recovery window or a customer-facing authentication/recovery
portal. Supplier billability/rate measurement, source support, retention and
payment recovery UX remain unresolved. Keep all spending gates at `0`.

If Render has no Shell tab, use your own private VS Code PowerShell terminal:

```powershell
Set-Location C:\dev\probe\probe-staging
.\scripts\billing-local.ps1 -Action Check
.\scripts\billing-local.ps1 -Action Migrate
```

Each invocation prompts for the Supabase staging session-pooler URI with
hidden input. Prefer copying the original URI with `[YOUR-PASSWORD]` unchanged:
the helper then prompts separately for the exact project database password,
percent-encodes it and inserts it without altering Supabase's username. Do not
pre-encode the separately entered password. Completed URIs are still accepted.
The URI is not written
to the terminal while pasting: hidden input still accepts paste. Enter the
entire `postgresql://...` URI, not just the password. The database password is
the one created for the Supabase project, not an API key. Reserved password
characters must be percent-encoded without encoding the rest of the URI.
For example, `@` becomes `%40`, `#` becomes `%23`, and `%` becomes `%25`;
do not encode an already encoded password twice. Authentication errors
identify code `28P01`, while TLS and URI errors have separate sanitized
diagnostics. Do not repeatedly retry a password without checking the exact
pooler username and connection string.
The helper displays only the input character count to help identify failed
paste operations. Outer straight quotes and surrounding whitespace are
accepted; command wrappers (`psql`, `DATABASE_URL=`, `jdbc:`) and embedded
whitespace are rejected before opening a connection.

The URI is not written
to disk or command history; it exists temporarily in process memory and the
child Node process environment. The helper restores previous environment
settings afterward. Do not run with a terminal transcript/recording active,
and clear the credential from your clipboard after pasting. No Stripe or Zyte
keys are needed for these commands, and neither service is contacted.
`Migrate` requires explicit project-name confirmation and a successful
read-only TLS connection check before writing tables. This confirmation cannot
verify project identity: use the URI from `probe-billing-staging`, not production.
If Node requires Supabase's official CA chain, pass
`-CaCertificatePath C:\private\supabase-ca.crt`; never disable TLS verification.
These operator commands verify connectivity/migrations, not accounting
concurrency or payment acceptance. Share sanitized status only, never the URI.

`npm run billing:check` remains a separate, operator-authorized read-only
remote readiness check: it verifies DB TLS without Stripe/Zyte requests or
migrations. Its `billingImplemented` flag describes code presence, not
acceptance verification or activation. Do not run it without connection
authorization.

Before the operator sets `PAID_MONEY_PATH_VERIFIED=1`, require passing real
PostgreSQL tests and separately authorized Stripe sandbox acceptance (setup,
off-session authentication/failure, duplicate/out-of-order webhook and unknown
payment recovery), and approved per-source supplier/redirect/identity/billing
tests. Supplier trials still require separate authorization.
In particular, supplier browser subrequests and remote DNS resolution cannot
be fully controlled by the local SSRF guard; browser mode must remain locked
until supplier-side isolation is approved. Do not open public paid jobs based
only on unit-test success.

## Measured rate-card contract (no launch prices supplied)

The JSON object must contain:

| Field | Required value |
|---|---|
| `currency` | `"usd"` |
| `billability` | `"authoritative-reconciliation"` |
| `allocationPolicy` | `"domain-window-equal-share-usd-v1"` |
| `costBasis` | `"pre-credit"` |
| `measured` | `true`, only after an authorized measurement |
| `measurementReference` | Nonempty private reference to measured supplier evidence |
| `creditMicros` | Positive safe integer maximum outstanding debt + reservations |
| `thresholdMicros` | Integer >= 500,000 (USD 0.50) and <= credit; earlier collection threshold |
| `minimumCents` | Explicit integer >= 50, <= threshold in whole cents; may be higher for operator fee requirements |
| `sources` | Nonempty array of individually approved sources |

Each source requires `sourceId` (a stable catalog ID), `mode` (`http` only for this policy),
`hosts` (exact lowercase approved public hosts, no wildcard/IP/private host),
`supplierMicros` (authorized maximum supplier USD share per Zyte request) and
`marginMicros` (explicit nonnegative USD margin per Zyte request). Reservation
is their sum multiplied by `maxRequests`, <= credit limit. The current pilot
allowlist requires `anime-planet`, `avid-community`, `beacons`, `bookcrossing`,
`depop`, `fiverr`, `playstation-network`, `quora`, `udemy`, `upwork`, `vsco`,
`znanija` and `peoople-creator`. The full approved source list in code
(`APPROVED_SOURCE_IDS`) additionally permits `etsy`, `poshmark`, `7cup`,
`cloudflare`, `codepen`, `kickstarter`, `newgrounds`, `diigo` and
`redbubble` when individually added to the private measured rate card at
the same supplier ceiling and margin; no other source ID can be added.
Existing pilot-only cards remain valid;
the jobs API rejects any ID absent from the card before enqueue or reservation.
Poshmark's recorded automation terms restriction still requires review;
technical controls do not establish platform permission.
The maximum is a safety ceiling, not the eventual billed price; each window
uses its own measured total. One observed batch does not establish a universal rate.
The current code ceiling is 5,000 USD millionths supplier cost plus 25,000
millionths margin per request, with at most six requests (one initial request
and five redirects): maximum reservation is 180,000 millionths, or USD 0.18,
per job. Supplier usage is still charged from verified Stats allocations, not
from this ceiling; fractional shares carry forward and cent collection floors
round down. The exact Stripe account fee schedule has not been verified against
this margin, so this is not a launch-ready rate card. Keep paid execution
disabled until supplier-plan pricing and payment-processing costs are confirmed
to fit the ceiling and margin; do not enable a loss-making card.
Optional `ipType` is exactly `datacenter` or `residential`; omission retains
Zyte's automatic IP selection. This choice is persisted in the rate/job and
consent fingerprint, displayed with prices and passed explicitly to Zyte.
Changing it requires renewed consent. Supplier price measurements must cover
the chosen mode/IP type; the HTTP trial did not verify explicit residential
pricing. Invalid transport values fail before dispatch.
Browser sources remain rejected by this allocation policy even if a historical
browser flag is set; additional features/pricing need a separate approved policy.
One USD = 1,000,000 micro-units; one cent = 10,000 micro-units. These are units,
not prices. No currency conversion, hidden fee, inferred billability or
invented rate is implemented. Operator-set collection minimums are a batching
floor, never an added guest fee.

Only ordinary catalog profile GETs are supported in this slice, with one
explicitly reviewed exception: Etsy's `checkUrl` must exactly equal its fixed
catalog profile URL. Other `checkUrl`, `apiUrl`, credentials and custom request
adapters remain rejected, as do defunct sources. Do not mutate the public
catalog to evade this restriction. A rate/consent fingerprint change
blocks old authorization and cancels old queued work; consent must be renewed
with a verified hosted setup. Revoked or failed-payment sessions cannot be
automatically reactivated.

## Routes and hosted consent

All paid endpoints live under `/api/paid/` and are unavailable outside staging.
No CORS is enabled. Mutations require exact Origin, same-origin Fetch Metadata
when present, JSON bounded to 8 KiB, the random guest cookie and
`X-Probe-CSRF`. Only initial bot-verified guest issuance is CSRF-bootstrap
exempt. Webhooks are signed-buffer exempt, not browser-authorized.

- `GET /api/paid/config`: disabled status or disclosed rates/consent. No DB.
- `POST /api/paid/session`: `{ "cfToken": "..." }`; sets random
  `__Host-probe_paid` HttpOnly Secure SameSite=Strict cookie (30 days), stores
  only SHA-256 hashes, returns a CSRF value. No guest token goes in a URL.
- `GET /api/paid/status`: only the cookie owner's meter, latest 50 jobs and
  ledger entries, and CSRF value. No arbitrary guest-id query.
- `POST /api/paid/setup`: explicit `consent: true`, `consentVersion` and
  `termsHash` from config; returns a validated Stripe-hosted URL. Setup is
  USD, card-only and test-only. There is no charge for this setup action.
  Before a new hosted setup or new collection creation, the SDK retrieves only
  to validate the operator Stripe account's AU country/AUD default currency;
  its identity fields are neither stored nor logged.
- `POST /api/paid/cap`: `{ "capMicros": integer_or_null }`; optional lifetime
  cap includes collected usage + debt + reservations. Cannot lower below
  committed usage. The bounded operator credit limit applies without a cap.
- `POST /api/paid/jobs`: `{ "sourceId": "...", "username": "...",
  "requestKey": "uuid" }`; the payload key is the stable catalogue
  `sourceId`, never the display name. The server constructs the approved catalog URL,
  reserves worst-case spend and creates one durable job transactionally.
  Reusing a key returns the same job; changing its payload conflicts.
  Identical guest/source/username checks with a different key within five
  minutes are rejected rather than creating provider duplicates.
- `POST /api/paid/revoke`: `{}`; atomically disables new spending and releases
  queued reservations. Already leased attempts are in flight and incurred
  debt remains collectible.
- `POST /api/paid/webhook`: raw, signed Stripe snapshot events, max 256 KiB.
- `POST /api/paid/pack`: prepaid only; explicit prepaid consent
  (`consentVersion` and `termsRevision`) plus a
  fresh `cfToken` Turnstile token for the `paid` action; returns a
  validated Stripe-hosted Checkout URL for the USD 5 / 100-credit pack.
- `POST /api/paid/capture`: prepaid only; catalogue pin
  (`sourceId` + `username`) or URL pin, `action` `metadata` or
  `screenshot`, charged in credits as described in the gate section.
- `POST /api/paid/recovery-email` and its `request`/`redeem`/`remove`
  routes: prepaid only; verified-email balance recovery.

Register the actual staging endpoint:
`https://<staging-host>/api/paid/webhook`. Subscribe to
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.expired`,
`payment_intent.succeeded`, `payment_intent.payment_failed`,
`payment_intent.requires_action`, `payment_intent.processing`,
`payment_intent.canceled`, `charge.refunded`,
`charge.dispute.created` and `refund.failed`. The last three are the
prepaid refund/dispute close-out events; without them refunded packs
would keep their credits.
Use the SDK's default pinned API version shown in `node_modules\stripe`, and
configure snapshot events accordingly. Verify endpoint secrets privately.

The return to `/#paid` has no token and **does not** authorize a guest.
The signed webhook triggers authoritative Checkout/SetupIntent/PaymentMethod
retrieves and validates non-live succeeded off-session setup, consent hash
and customer/payment ownership. The same transaction deduplicates events and
preserves revocation/failure against older setup events. Duplicate or uncertain
hosted setup creation never silently creates a second setup.

## Worker, authoritative reconciliation and collection

### Authorized four-request supplier trial

The operator approved at most four Zyte HTTP requests, no browser mode or
retries. Authenticated `POST /api/staging-billing-supplier-trial` accepts exactly
`{"action":"start","confirmation":"four-http-requests-no-retries-v1"}`.
Fixed previously reviewed controls are HackerOne `born2hack`, Tellonym `jane`,
and missing control `prbad7f0291ab` on each. Catalog targets go through the
normal Zyte adapter, DNS/host guards and classifier. There are no arbitrary
URLs, headers, usernames or modes in the request.

A single immutable trial UUID and database advisory lock bound the campaign
across restarts and app instances. Four cancelled fixture jobs and attempt
records are created before any dispatch; each attempt is marked dispatched
durably before contacting Zyte. A started campaign cannot be restarted even
after interruption. Configuration/authentication/rate-limit errors stop the
remaining requests. `action:"status"` reads saved classification/status/reference
evidence without external requests. No raw bodies or extracted profile metadata
are retained. The zero-cap fixture creates no guest debt or payment.

All spending switches stay `0`. This uses the operator's supplier account/trial
credit: four requests is a request-count limit, **not** a guaranteed dollar cap.
Trial billability was subsequently verified by the USD Stats aggregate recorded
below; there is no AUD conversion for the new path. An immediate HTTP 200/request reference or
echoed attempt ID never substitutes for invoice evidence. Missing reference
linkage blocks customer-billing activation.

Observed trial on 2026-11-09 at 07:30 UTC: exactly four Zyte HTTP requests,
no retries. HackerOne `born2hack` and Tellonym `jane` returned target HTTP 200
and classified `found`; the missing control returned target HTTP 404 and
classified `not_found` on both. All four supplier responses were HTTP 200
with persisted supplier request references and matching attempt echoes.
No customer debt, Stripe calls or public activation occurred.
The trial demonstrates these two sources' positive/negative contrast, **not**
broader challenged/manual-source support, measured prices or invoice matching.
Full-precision individual supplier prices are unavailable. The approved USD
equal-share policy uses verified domain/window totals instead.

Only after measurement, acceptance verification and separate execution
authorization, set the gates explicitly, enable reconciliation, then run the
worker in a **separate controlled process**:

```powershell
npm run billing:worker -- --once
# Or, as the explicitly configured persistent staging worker:
npm run billing:worker
```

Each tick recovers expired leases, reconciles already-claimed Stripe payments,
claims a daily/threshold collection, then leases at most one paid job using
guest-row locks and `SKIP LOCKED`. There is one durable supplier attempt per
job, with up to six separately authorized and recorded Zyte requests for that
attempt (one initial request plus at most five redirects). After DNS checks and
immediately before each dispatch, a guest/job transaction verifies current
consent, revocation, lease ownership and expiry, authorizes that hop against the
job's total reservation, and records the request before calling Zyte. Each hop
is separately billed/reconciled; there are no automatic retries. A 65-second
provider timeout per hop fits inside the eight-minute lease. Expired
leases/unknown responses are never reissued: their reservations remain held
pending evidence. PROBE pre-provider guard failures release their reservation
and are recorded as absorbed.

The adapter calls only Zyte's fixed HTTPS extract endpoint, without client
URLs/headers, with local public-DNS/host guards and Zyte `followRedirect: false`.
PROBE handles target redirects hop by hop: HTTPS only, five-hop limit, loop
detection, and every new target rechecked by the SSRF/DNS guard. Cross-host
redirects are allowed only within the initial host's registrable domain. Each
redirect is authorized against the job's existing reservation and reconciled
as a separate provider request.
HTTP mode supplies an honest PROBE User-Agent; browser mode supports only the
supplier's documented Referer option, not stealth/UA spoofing. Response target
URL/status/headers/body go through the existing classifier and profile
extractor. Paid pilot HTTP body evidence is streamed and capped at 512 KiB;
other/default HTTP callers retain the 32 KiB cap. Total supplier JSON is capped
at 8 MiB, with a 65-second per-request timeout.
Challenges, lost profile identity and incomplete evidence stay inconclusive.
The supplier itself can render resources/resolve DNS: do not treat response
URL validation as proof that remote subrequests were confined.

**A Zyte HTTP 200 is not an invoice.** A target 404 inside it is not a provider
HTTP failure. Completed positive, negative, blocked or inconclusive checks may
be charged only after authoritative supplier billing evidence is matched to
the attempt. Provider HTTP failures, uncertain outcomes and PROBE defects are
absorbed even if the supplier bills PROBE. Unknown billability never becomes
guest debt. Do not enable execution without a working authoritative
request-reference/usage reconciliation process. References may be missing in
the immediate response; the operator must match the attempt to a supplier
usage export or leave it held/absorbed, never guess.
The request carries only a pseudonymous attempt UUID in the documented
`echoData` field, and its echoed response must match. This correlation is
**not** billing proof. A successful response without a persisted supplier
request reference cannot be charged; an operator-supplied reference alone
cannot turn it into guest debt.

Use a saved USD allocation UUID after membership/pricing/pre-credit verification:

```powershell
npm run billing:reconcile -- '<saved allocation UUID>'
```

The secure helper above sets the required staging and disabled-execution gates.
This DB-only command uses exact shares and per-customer remainder, rejects
conflicting ownership/consent/rate evidence and posts atomically. Raw cost JSON
is no longer accepted. Unmatched/over-rate work stays reserved for review.

Collection claims an immutable amount/key in PostgreSQL before contacting
Stripe. Test off-session PaymentIntents use that claim's idempotency key and
customer/payment references. Whole cents are rounded **down**, never up;
fractional remainder stays as debt until a later collection reaches the
configured minimum. Only authoritative non-live `succeeded` payments book a
unique negative ledger entry. Payment failures/required authentication or
unknown outcomes suspend new jobs. Failed claims block new automatic
collection; no unattended retry of failed payments.

Unknown creation can be replayed with the *same* claim/key only within a
conservative 20-hour window; after that it freezes, because Stripe may prune
24-hour idempotency keys. If a PaymentIntent id is known, recovery retrieves
it instead. Do not clear/delete a collection, manually mark it paid, create
a replacement claim, reset a setup or re-enable a guest without authoritative
provider reconciliation. Hosted card replacement/debt recovery and explicit
resume are described below. Stale unknown Stripe creations and setup timeouts
still require operator review and remain fail-closed.

## Records and remaining blockers

No accounts, passwords, Supabase Auth, stored card/PAN/CVC, billing name or
billing email are added. Stripe-hosted flows may collect and retain identity
and payment records; literal zero-identity storage is not promised. PROBE
retains pseudonymous Stripe references, hashes, consent timestamps/version,
financial ledger and provider references. Losing the cookie does not erase
debt; it loses guest access. Do not treat this as a sustainable public
anonymous-credit fraud model without acceptance/risk review.

Terminal job input/result content is scrubbed after seven days by the worker;
financial/consent references are not automatically deleted. In-flight
reconciliation inputs remain until resolved. Configure lawful financial
retention and incident procedures before public paid use.

### Accountless hosted recovery

Recovery keeps the same opaque HttpOnly guest cookie, same-origin/CSRF checks,
current explicit consent and sandbox gates. No PROBE customer account, email
lookup, client secret or card details are introduced. Losing/expiring that
cookie can be recovered with a private recovery code as described below;
never silently create a replacement money-bearing guest.

- `POST /api/paid/replacement` saves a new card with the existing Stripe-hosted
  setup flow. The guest stays paused. It cannot run alongside an open debt
  recovery checkout.
- `POST /api/paid/recovery` additionally requires `settleDebt:true`. A durable
  private recovery record owns one fixed collection amount, customer, prior
  PaymentIntent, current terms and hosted checkout. It retrieves the old intent
  authoritatively; an already-succeeded payment is reconciled, not charged
  again. A definitively failed/action-required intent must be canceled before
  another payment can be created. Processing/missing/uncertain outcomes block
  checkout and require operator review. No blind payment retry is permitted.
- Stripe-hosted payment checkout handles card entry/authentication and saves the
  card for later off-session collection. Only authoritative paid Checkout,
  succeeded USD PaymentIntent and owned test card retrieval can settle debt.
  Checkout and early PaymentIntent events use the same atomic ledger path.
  Response loss freezes recovery; a signed success can still recover ownership.
  A signed authoritative expiry releases an abandoned checkout. Returning via
  `/#paid` or refreshing never authorizes spending.
- `POST /api/paid/resume` is a separate current-consent action. It requires a
  non-revoked paused guest, no whole-cent debt, no reservations or unresolved
  collections/setups/recovery. It preserves the lifetime cap and sub-cent debt.
  A revoked guest may pay existing debt but can never resume.
- Collection payment-method snapshots preserve ownership of old payments after
  a replacement card is saved. Known canceled superseded intents are safely
  acknowledged without adding another ledger entry.

Hosted debt amounts below the configured USD 0.50 floor are refused before checkout.
They are not forgiven or rounded up; operator resolution is required if that
balance prevents resuming. Later reconciled debt can require another fixed
checkout. Neither fees nor extra supplier use are added by recovery.

Migration `002-hosted-recovery.sql` adds private recovery records and backfills
collection payment-method snapshots without changing debt/paid/cap balances.
Apply using the existing gated migration command, or authenticated
`POST /api/staging-billing-recovery` with exactly:

```json
{"confirmation":"migrate-and-uuid-owned-recovery-fixtures-v1"}
```

That staging-only operator check requires all three spending gates exactly `0`,
verified database TLS, a bounded body and the existing bearer. It applies
checksum-verified migrations and runs twelve UUID-owned synthetic SQL checks,
then removes/verifies only those fixtures. Existing acceptance guests are
preserved. It makes zero Stripe or supplier requests. It does **not** prove a
real hosted recovery checkout/authentication by itself; the separate observed
hosted payment acceptance is recorded below.

Hosted verification on 2026-11-09 passed **8/8 real PostgreSQL 17 recovery
checks**, with verified client TLS and both migrations present. UUID-owned
fixtures were removed and cleanup verified; existing acceptance records were
preserved. There were zero Stripe/payment requests and zero supplier requests.
The initial migration check correctly stopped on the legacy Windows CRLF
digest; strict LF/CRLF-equivalent validation fixed portability without changing
the original SQL or rewriting its recorded digest. The directly related
billing/browser/operator suite passed 68 tests (one local-only database test
skipped); dedicated migration compatibility tests also passed.

The bounded hosted recovery acceptance reuses only the existing authentication
new USD fixture `7604ef47-7cb3-4d65-8d48-0ca2f879becd` and its synthetic USD 1.00 debt.
The old AUD fixture is frozen and must not be reused.
Authenticated `POST /api/staging-billing-stripe-setup` accepts exactly
`action` (`recovery-start`, `recovery-status` or `recovery-resume`), that
`guestId`, and `confirmation:"stripe-test-recovery-one-checkout-v1"`.
It cannot create another guest or another synthetic debt. Starting reuses a
ready checkout; any other existing recovery record blocks another start.
The standard recovery adapter cancels the owned failed PaymentIntent before
creating the one checkout. Use only Stripe test cards and fictional details.
The locked webhook exception admits only this zero-cap synthetic fixture's
owned USD 1.00 recovery; standard authoritative retrieval and atomic accounting
still apply. Signed success leaves spending paused; the separate operator
resume action exercises the normal resume guard with cap zero, never public
paid execution. Status reports safe state/counts only. No supplier calls occur.

On 2026-11-09 the operator completed the real Stripe-hosted recovery checkout
after receiving Stripe's documented 3DS-required test card instructions
(`4000000000003220`). The signed `payment_intent.succeeded` notification triggered
authoritative Checkout/PaymentIntent/card retrieval and confirmed recovery.
The returned acceptance status proved collection `succeeded`, debt zero,
paid AUD 1.00 and exactly one payment ledger entry, with one signed payment
event. The guest remained `action_required`: payment did not resume spending.
The separate explicit resume action then succeeded, preserving cap zero,
debt zero and the single ledger entry. Public paid config was verified disabled.
No supplier requests or real funds were involved. Checkout event count was
zero at verification; the signed payment-event recovery path was sufficient.
These safe status checks do not independently expose/verify the card's 3DS
authentication details or prove standalone card-replacement checkout acceptance.

Standalone replacement acceptance reuses that recovered zero-cap fixture.
The same authenticated endpoint accepts exactly its `guestId`,
`confirmation:"stripe-test-replacement-one-setup-v1"` and `action`
(`replacement-start`, `replacement-status`, `replacement-resume`).
Only one setup is allowed; a ready setup is reused, while confirmed/uncertain/
expired setups cannot start another. The standard replacement flow pauses
spending and requests only a SetupIntent, not a payment. Verification requires
a signed confirmed setup, a saved card different from the settled collection's
immutable card reference, unchanged zero debt/AUD 1.00 paid balance and one
payment ledger entry. Explicit resume is separate and retains cap zero.
Supplier testing is currently on hold; the requested ten-request limit is not
an authorization to dispatch without a confirmed budget or browser isolation.

On 2026-11-09 standalone replacement passed real sandbox acceptance: setup
confirmed, one signed Checkout setup event, changed saved card, guest still
paused, debt zero, paid AUD 1.00 and exactly one existing payment ledger entry.
The separate replacement resume then passed, retaining cap zero and unchanged
accounting. Public paid config remained disabled. No new payment or supplier
request was made by this acceptance.

### Private session recovery and small-debt policy

The operator selected a user-held recovery code with operator fallback and
carry-forward of small debt; no fixed pricing, small-debt forgiveness or
automatic payment-failure resume was approved.

Migration `003-session-recovery-code.sql` adds only a unique nullable recovery
hash and creation timestamp. Existing guests/financial records are unchanged.
New guest sessions generate an independent 256-bit random recovery code,
returned once alongside CSRF in a no-store JSON response. Only a domain-separated
SHA-256 digest is persisted. The UI masks the code, supports reveal/copy and
requires saving acknowledgement before leaving new-session setup for Stripe.
The paid UI does not persist codes in local/session storage or URLs.

Existing authenticated guests can explicitly create/replace a code through
`POST /api/paid/recovery-code` with exactly `{"replaceRecoveryCode":true}`;
same-origin, CSRF, rate limiting and current unexpired cookie ownership are
required. Replacement invalidates the old code. `GET /api/paid/status` exposes
only whether a code is configured, never its hash/value.

`POST /api/paid/restore-session` requires exactly `restore:true`, a complete
43-character `recoveryCode` and a verified paid-action `cfToken`. Same-origin/
Fetch-Metadata guards and existing per-IP rate limits apply before lookup.
An already-valid browser session cannot silently be overwritten; use a separate
browser profile for another session. A lost/expired/invalid cookie may be
replaced only after matching the code. The guest row is locked, token/CSRF
hashes rotate and cookie/DB expiry is renewed for 30 days. The same guest ID,
debt, collected spend, cap, consent, reservations and revocation remain intact.
Previously active spending is paused; normal debt/setup/reservation guards and
current explicit consent are still required to resume.

The saved recovery code remains usable until explicitly replaced. This permits
retry after a lost restore response without stranding the customer; each
successful restore invalidates the previous browser token. It is a bearer
credential, not proof of personal identity. Anyone who obtains it can restore
access. Save it in a password manager and keep it out of messages/screenshots.
Losing both cookie and code has no automatic email/account recovery.

Small balances carry forward. Automatic rate cards must set a collection
minimum of at least 50 USD cents and threshold at least USD 0.50, avoiding
invalid sub-minimum Stripe charges. Paused guests with whole-cent debt below
that minimum cannot checkout or resume; no round-up, forgiveness or added
supplier requests are used to force a charge. Existing sub-cent settlement
remainders still carry forward and do not prevent explicit resume once all
whole-cent debt and unresolved collections/reservations are cleared.

Operator fallback:

1. Do not ask customers to send a code, cookie, PAN/CVC or database credential.
   Never identify a guest from a name/email that PROBE does not collect.
2. With a valid cookie, use the explicit code replacement UI. With a valid code,
   use the bot-verified restore UI. If neither exists, preserve balances and
   paused/revoked status while assessing ownership from existing authoritative
   Stripe transaction references; assistance does not guarantee recovery.
3. Unknown payments remain frozen until authoritative Stripe reconciliation.
   Never delete a claim, mark debt paid, bypass a reservation or reverse
   revocation to resolve a support ticket.
4. Small whole-cent debts remain owed and paused until lawfully resolved;
   changing this policy needs explicit approval. Terminal job content retains
   the existing seven-day scrubbing rule; financial/consent retention still
   needs a lawful operator policy before launch, not blanket automatic deletion.

The existing authenticated staging recovery check applies migration 003 and
exercises small-debt refusal, expired-session restoration, credential rotation/
response-loss retry and revocation preservation with UUID-owned SQL fixtures.
It makes no Stripe or supplier requests.

Private recovery deployment `b0f776c` was verified on staging, then the hosted
check passed **12/12** against PostgreSQL 17 with trusted TLS. All three
migrations are applied, UUID-owned fixtures were removed and both supplier/
payment request counts were zero. Local validation passed **73 tests** including
offline browser recovery/save acknowledgement/small-debt controls; the separate
dedicated-local-PostgreSQL test was skipped because no local TLS database was
provided. Asset rebuild, syntax checks and whitespace checks passed. Public paid
configuration remained disabled; production was not changed.

### Supplier pricing evidence and reporting limits

Official [pricing](https://www.zyte.com/pricing/) and
[pricing documentation](https://docs.zyte.com/zyte-api/pricing.html), reviewed
2026-11-09, document per-website/per-transport tiers, not a universal per-request
price. PAYG base rates per 1,000 successful responses are $0.13-$1.27 for HTTP
and $1.01-$16.08 for browser. Thus the lowest HTTP base is $0.00013/request,
which is consistent with a four-decimal dashboard display of `0.0001`, though
the dashboard's exact rounding rule has not been verified. The operator's
10,000-request/$4 calculator result averages $0.0004/request; its selected
sites/features determine applicability.

Tier assignments can change; the documentation states quarterly reviews with
two weeks' notice. Explicit device residential IPs/extended geolocations have
different bases plus network costs, and actions/other features can add charges.
Automatic infrastructure selection is not the same pricing commitment as an
explicit residential request.

The public extraction OpenAPI, inspected directly from the official
[reference](https://docs.zyte.com/zyte-api/usage/reference.html), does not document
a per-response price field/header or a per-request billing-export endpoint.
The operator verified a read-only Stats API endpoint that reports cost
aggregates by domain and time window; it is not per-request attribution.
The pricing page advertises monthly reports and dashboard cost estimation.
This is not proof that private dashboard exports or support-provided reporting
are unavailable. Do not require the operator to keep searching for a specific
export assumed to exist, or invent an ingestion API.

The reported request-level `0.0001` records are useful supplier evidence for
the tested requests, but must not silently become an exact universal rate.
Documented successful Zyte responses include target 404s; PROBE classifications
still do not determine supplier costs.

On 2026-11-09 the operator explicitly retained **actual supplier cost plus the
disclosed margin**, rejecting a fixed per-attempt pricing substitution.
This earlier exact-individual-price requirement was superseded by the explicitly
approved equal-share policy above. Verified domain/window totals plus complete
membership and comparable pricing are the supported allocation basis. Calculator
estimates and rounded dashboard rows still cannot replace the measured total.
Unresolved attempts remain pending reconciliation, not collectible customer
debt; preserve existing
reservation/credit limits and absorb PROBE errors and duplicate attempts.
This decision does not authorize further supplier requests or public paid
activation.

#### Confirmed four-request USD batch

On 2026-11-09 the operator supplied the dashboard records below and explicitly
confirmed that **USD 0.000532 covers exactly these four requests**, not a
larger reporting window. This is operator-confirmed aggregate supplier evidence,
not an independently retrieved invoice or four full-precision individual costs.
All four requested `httpResponseBody`, `httpResponseHeaders` and
`customHttpRequestHeaders`; no browser/residential pricing is established.

| UTC timestamp (2026-11-09) | Supplier request ID | Target | Zyte / target status | Displayed USD row cost |
| --- | --- | --- | --- | --- |
| 07:30:05.507000 | `307b39bbb3f8418bf271a8d7d81ce4c1` | `hackerone.com/born2hack` | 200 / 200 | 0.0001 |
| 07:30:07.846000 | `089c9a46b30de316fb9426f948276a6c` | `hackerone.com/prbad7f0291ab` | 200 / 404 | 0.0001 |
| 07:30:09.559000 | `e1a7b966f0f33e8db8c101942f149779` | `tellonym.me/jane` | 200 / 200 | 0.0001 |
| 07:30:14.204000 | `dad53365fffa63076d291e50d0edf2f6` | `tellonym.me/prbad7f0291ab` | 200 / 404 | 0.0001 |

The batch totals **532 USD millionths**. Equal allocation is **133 USD
millionths (USD 0.000133) per request**, or USD 0.133 per 1,000 at this observed
batch average. The four displayed rows sum to USD 0.000400, which understates
the confirmed aggregate by USD 0.000132; do not ingest that displayed sum.
Both missing-profile controls are included in the billable batch despite
target 404s.

Timestamps and request IDs identify the members of this batch. Durations are
not a verified price formula, and a single aggregate cannot establish unequal
individual costs. Equal allocation is the explicitly approved accounting rule,
not a claim of supplier-provided individual prices.
It is not evidence that all sites share a rate or that this batch predicts
future costs. No new supplier requests are needed for this calculation.

New customer ledgers use **USD** after migration 006; old AUD records stay frozen.
These controls are operator tests with no customer ownership. All 532 microusd
is PROBE's absorbed cost. Only verified customer-owned attempts under the new
policy can post debt. The AUD conversion choices below are historical and do
not require an FX converter for new USD usage.

#### Historical AUD accounting policy (superseded for new usage by USD decision)

On 2026-11-09 the operator selected:

- **Conversion:** actual AUD supplier payment cost, including documented FX
  fees, rather than a daily reference exchange rate.
- **Credit basis:** supplier usage value before credits, plus the separately
  disclosed margin, even when free trial credits cover that usage.
- **Precision:** carry fractional AUD millionths forward per customer rather
  than discard them or round each request up.

On 2026-11-10 the operator chose USD for new customer usage and preservation/
freezing of existing AUD records. The AUD conversion design below is historical,
not a requirement to build FX conversion for the new USD path. The code's
new path now uses USD; these historical FX requirements are not active.

The credit decision qualifies the earlier "actual supplier cost" wording:
customer charges are based on supplier-recorded usage value before credits,
not PROBE's net cash outlay. Free trial credit is not passed through as free
customer usage. This is not permission to replace measured usage with a
universal fixed rate, disregard invoice adjustments, or treat a rounded row as
full-precision evidence.

Before enabling this policy, the consent text, rate fingerprint, meter and
payment disclosures must explicitly state the pre-credit basis, FX-cost
treatment and separate margin. Existing consent does not authorize silently
changing from net cost to pre-credit usage value. Suggested disclosure:
"Supplier-recorded usage before promotional credits, converted to AUD using
documented supplier payment exchange costs and applicable FX fees, plus the
separately disclosed PROBE margin. Supplier credits may reduce PROBE's payment
without reducing your usage charge."

An actual settlement conversion needs evidence linking the USD amount paid to
the AUD debit, its settlement date and separately charged attributable FX fees.
Do not count fees twice if they are already included in that debit, or include
unrelated card charges, interest or payment-processing fees in supplier FX cost.
The allocation of payment-level fees to usage must be approved and auditable
before charging customers; these choices do not approve a specific allocation.

During a fully credited trial there is no corresponding supplier cash payment
from which to establish that actual USD-to-AUD settlement conversion. Do not
divide by a zero payment, silently substitute a live/reference rate, or use a
later unrelated payment's rate. Credited usage therefore remains unconverted
and not collectible until a separately approved conversion rule/evidence can
cover it. No bank/card payment evidence has been supplied for this four-request
batch, and none is assumed.

The eventual converter must use exact decimal/integer-rational arithmetic and
durably retain the sub-micro remainder against the same guest. Post only whole
AUD millionths; never round individual requests up or transfer a remainder
between customers. Retry/duplicate evidence must not advance the remainder
twice. Conversion, remainder updates and ledger posting must be atomic,
preserve reservation/credit limits, and reject conflicting evidence or costs
above the authorized reservation. Existing cent-floor Stripe collection and
small-debt rules remain unchanged.

These were recorded AUD conversion requirements, not deployed conversion code.
The new USD path has durable fractional usage carry-forward and does not
implement FX conversion. Historical AUD records are frozen, never relabeled.

The reported Zyte calculator estimate is $4 for 10,000 requests/month ($0.0004
per request on average). Its currency and transport assumptions remain
unverified independently of the confirmed USD batch above; use the calculator
for planning, not customer ledger ingestion.

Historical hosted PostgreSQL accounting and AUD Stripe sandbox acceptance
passed. Four authorized Zyte HTTP controls also passed with supplier references.
The USD ledger/consent/Stripe code and exact fractional posting are implemented
locally. Remaining launch blockers: authorized migrations 005/006/007 and
deployment, fresh USD sandbox acceptance, complete verified customer-batch
membership and pre-credit basis, verified Stripe processing-fee coverage for
the pilot margin, approved paid-source detection/transport and a lawful financial
retention/ownership-assistance policy. Small-debt carry-forward and private
lost/expired-session recovery are implemented; they do not bypass cost evidence.
Historical AUD recovery/replacement/resume proof is not USD proof. Browser
requests remain disabled for this policy, independently of prior browser flags.
Live activation and remaining launch gates are still separate.
Therefore public paid execution remains locked.

The lab's existing `config/paid-tier-hints.json` contains conditional metadata
extraction rules proven on captured browser pages/API documentation. These are
not per-source paid execution approvals or measured rates. Zyte supports
headless rendering (`browserHtml`) and automatic/explicit residential IPs, but
neither establishes accurate profile detection or safe remote subrequests.
The current paid parser still refuses manual sources/custom adapters; those
need reviewed positive/missing detection rules and explicit transport approval
rather than simply flipping a catalog flag.

Existing hint/catalog mapping (15 sources, all present in the current catalog):

| Current eligibility | Existing hint sources |
| --- | --- |
| Standard profile targets; candidate rules still require transport/detection validation | 7cup, ArtStation, PSN Profiles, Cults3D, VirusTotal, ACF, Lemon8 |
| Custom request/API/adapter handling; deliberately blocked by current paid parser | 500px, TryHackMe, Trakt.tv, Reddit, Apex Legends, Arduino (Forum), Cloudflare |
| Manual detection; deliberately blocked by current paid parser | Playstation Network |

None of these entries proves that residential IPs are required, supplies
measured prices or authorizes a new paid trial. Preserve the existing free
source behavior and conditional metadata evidence.

API contracts checked against official documentation:
[Stripe Checkout create](https://docs.stripe.com/api/checkout/sessions/create),
[Stripe webhooks](https://docs.stripe.com/webhooks),
[Zyte reference](https://docs.zyte.com/zyte-api/usage/reference.html),
[Zyte HTTP](https://docs.zyte.com/zyte-api/usage/http.html),
[Zyte browser](https://docs.zyte.com/zyte-api/usage/browser.html).


## Production paid launch gate (adopted 18 Dec 2026, not yet done)

Enabling production paid execution is the operator's explicit decision; do not
enable during holidays or while unwatched. Gradual enable only: flag/allowlist
or low purchase cap first, a real end-to-end purchase and refund, watch
webhooks and alerts for a day, then widen.

The checkout territory allow-list is Australia, New Zealand and the United
States. An unavailable or mismatched billing address must not result in
credits; check parked purchases and refund failures. Review any expansion
before enabling it. Free scans are not territory-restricted.

US state sales monitoring is an operational warning, not a tax determination.
Counts are lifetime cumulative paid purchases by customer-entered billing state,
including refunded and disputed purchases. Investigate missing or
invalid state details and review applicable state-specific periods and rules;
the warning at 150 transactions does not establish a tax obligation or
replace professional advice. The existing `npm run billing:pack-sweep` dry run
reports the counts without changing purchases.
One durable threshold alert is recorded per state once the count reaches at
least 150; the operator-scheduled sweep retries pending delivery. Delivery is
at least once: a crash after the email is accepted but before acknowledgement
may cause a duplicate. State tax tests use defined periods, not this lifetime
count. Review pending refund-failure alerts and parked purchases during sweeps.

An old checkout without a recorded country cannot grant credits: once payment
succeeds it is parked and an automatic refund is attempted. A completed
checkout awaiting delayed payment remains locked; it neither grants credits nor
starts a refund until payment succeeds. For stale checkouts, release only after
Stripe confirms expiry without payment; uncertain outcomes require review.
Historical `cap_exceeded` review reasons remain readable as recorded, but may
include other earlier refund causes; they cannot be reliably reclassified.

Before any paid enablement, obtain operator and adviser review and record it:

- [ ] Check US state taxability of credits at purchase versus redemption and
      each state's rolling or calendar period, including 200-sale tests and
      New York's $500,000 plus 100-sale test. Absence of an alert does not
      establish that no tax obligation exists.
- [ ] Review NZ GST registration at NZ$60,000 in 12 months and residence
      evidence requirements; the current design may capture only one signal.
      Arrange AU GST threshold monitoring; none exists here.
- [ ] Review credit expiry against AU/NZ three-year gift-card minimums and US
      rules, and refund terms against mandatory consumer rights.
- [ ] Review card-testing controls and rate limits, Stripe Radar, dispute
      costs and treatment of credits spent before chargeback.
- [ ] Review sanctions, location and Stripe restricted-business terms. A
      self-entered billing address proves little about location; using IP or
      card-country signals would require a design change if advisers require it.
- [ ] Inspect and expire open legacy postpaid Checkout sessions in Stripe
      before enabling paid; resolve uncertain or paid sessions rather than
      blindly expiring them.
- [ ] Schedule and monitor `npm run billing:pack-sweep` as an operator task;
      do not assume it runs automatically.

- [ ] Stripe Radar default rules on; block on CVC and postcode failures.
      Alerts on disputes, webhook failures, failed-payment spikes and unusual
      credit-grant volume.
- [ ] Production webhook destination verified: signature verification,
      idempotent handlers deduped on event ID, fast 200, credits granted only
      from the webhook (never the client redirect); subscribed events include
      `charge.refunded`. `SUPPRESSION_HASHES` set in production (staging fix
      18 Dec; production still fails closed without it).
- [ ] Migrations: backup first, run before deploy, backward-compatible so
      code can roll back without rolling back schema.
- [ ] Email suppression: auto-suppress hard bounces and spam complaints for
      recovery/transactional email (distinct from username suppression
      hashes); transactional receipts still send.
- [ ] `support@usernameprobe.com` mailbox/forwarding created before that
      address is published (domain had no MX and SPF `-all` on 18 Dec 2026;
      Terms/Privacy use the contact form until then).
- [ ] Legal entity/ABN deferred by operator; retention periods (financial,
      contact-message, infrastructure-log) still to confirm in Privacy.
