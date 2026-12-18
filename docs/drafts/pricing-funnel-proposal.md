# DRAFT PROPOSAL — NOT DECIDED. Operator confirmation required. Pricing must be decided before step 6. Do not publish these figures as PROBE pricing.

This is an internal comparison, not a price announcement or authority to enable
anything. Step 6 remains blocked until the operator records a pricing decision.
Existing sandbox consent/configuration values are implementation constraints,
not a decision on these options. This proposal changes none of them.

## Funnel and staging capability map

| Stage | Exists on staging | Planned / operator-confirm |
|---|---|---|
| Free scan | Public username checks, streamed statuses, manual-only links and evidence-aware abstention | Confirm sustainable free limits and abuse budget |
| Evidence / case value | Case notes, pins, reason codes, evidence inspection and CSV/JSON export; this task adds verdict provenance | Validate which workflows create repeat value; no paid promise for existing free features |
| Paid hard sources / credits | Gated staging billing and supplier infrastructure; not enabled by this proposal | Source eligibility, usable outcomes, credit schedule and operator-approved enablement; no promise that a blocked source becomes a match |
| Monitoring | No general monitoring product promised by the current public scan | Scheduling, consent, retention, notifications, cancellation and operating budget before any offering |

Clues and enrichment, where available, are non-verdict leads, not proof of
identity and not a paid accuracy guarantee.

## Options to compare, not decided prices

All ranges are USD discussion scenarios, not offers. Compare demand and
cost-per-usable-result using bounded staging evidence before choosing.

- **Proposal scenario A — occasional research:** USD $3–$8 per one-time credit pack; assume irregular use and explicit user-triggered hard-source work. Pack size, eligible operations and refunds remain open. Unit economics: [OPERATOR CONFIRM: supplier cost, margin, caps].
- **Proposal scenario B — deeper cases:** USD $10–$20 per larger one-time research allowance; assume more evidence work per case, no automatic renewals and no guaranteed source success. Unit economics: [OPERATOR CONFIRM: supplier cost, margin, caps].
- **Proposal scenario C — future monitoring:** USD $5–$15 per month only if a separate monitoring product is built and approved; assume bounded schedules and notification volume, not unlimited checks. Unit economics: [OPERATOR CONFIRM: supplier cost, margin, caps].

For each scenario calculate supplier attempts (including blocked and retried
attempts), infrastructure, payment fees, support, refunds, abuse exposure and
tax treatment. Record expected usage distribution and break-even cost per
usable result, not just cost per request. [OPERATOR CONFIRM: demand evidence,
conversion, repeat use, fee model, refund reserve and sensitivity analysis].

## Requirements before enabling any option

The [PAID-ENABLE-GATE](../../BILLING_SETUP.md#paid-billing-setup--paid-enable-gate-staging-test-mode-only)
remains **NOT READY TO ENABLE**. Follow its current preflight and evidence
requirements; this document cannot override its safety or consent constraints.
No flag flips, live purchases, supplier spending or migrations are authorised.

- Scenario A requires an approved credit schedule, caps, supplier-cost evidence,
  refund/failed-attempt policy and matching legal/consent review before the
  separate operator enabling decision.
- Scenario B additionally requires evidence of case-level demand and bounded
  worst-case spend. A larger allowance must not bypass existing held-balance,
  recycling or rate limits; any incompatible option needs separate review.
- Scenario C additionally requires a designed and tested monitoring system,
  opt-in/out, retention and deletion policy, recurring-payment approval and
  ongoing cost controls. Existing billing infrastructure is not proof of this
  capability.

## Open operator decisions

- Which scenario, currency and audience should be tested, if any?
- What remains free, and what incremental evidence justifies payment?
- Which hard sources are eligible and what counts as a chargeable outcome?
- What pack sizes, expiry, caps and refund obligations are acceptable?
- What measured costs and target margin support the choice?
- What conversion and retention evidence would stop or expand the trial?
- Who confirms pricing before step 6 and signs off the independent paid-enable gate?
- Which existing consent/configuration assumptions would require a separately
  approved change after a decision?

## Non-goals

No price is published or decided. No billing code, paid flags, Stripe, capture,
catalogue or production configuration changes are part of this PR. No new
checkout, public pricing page, guaranteed accuracy claim or monitoring launch.
