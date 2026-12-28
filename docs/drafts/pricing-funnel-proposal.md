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
| First paid wedge: capture + local case file | Local pins and exports, plus gated staging capture infrastructure; no paid product enabled by this proposal | A portable evidence bundle a professional can keep, with optional local capture/case IDs; validate round trips, retention and willingness to pay without server-side search storage |
| Broader hard-source / credit tiers | Gated staging billing and supplier infrastructure; not enabled by this proposal | Source eligibility, usable outcomes, credit schedule and operator-approved enablement; no promise that a blocked source becomes a match |
| API partner option | Verdict envelope is a versioned schema spike, not a partner API commitment | Proposal only: partner access, contractual stability and deprecation policy require separate design, approval and gates |
| Later gated monitoring | No general monitoring product promised by the current public scan | Requires accounts/auth + explicit opt-in + operator decision before build or launch; also scheduling, retention, notifications, cancellation and operating budget |

Clues and enrichment, where available, are non-verdict leads, not proof of
identity and not a paid accuracy guarantee.

## Options to compare, not decided prices

All options are unpriced discussion scenarios, not offers; no scenario
figures are recorded here pending an operator pricing decision. Compare
demand and cost-per-usable-result using bounded staging evidence before choosing.

- **Proposal scenario A — capture + local case file wedge:** one-time allowance (price undecided); assume user-triggered capture and a portable local evidence bundle, with no automatic renewals. Scope, eligibility and refunds remain open. Unit economics: [OPERATOR CONFIRM: supplier cost, margin, caps].
- **Proposal scenario B — deeper cases:** larger one-time research allowance (price undecided); assume more evidence work per case, no automatic renewals and no guaranteed source success. Unit economics: [OPERATOR CONFIRM: supplier cost, margin, caps].
- **Proposal scenario C — future monitoring:** recurring allowance (price undecided) only if a separate monitoring product is built and approved; assume bounded schedules and notification volume, not unlimited checks. Unit economics: [OPERATOR CONFIRM: supplier cost, margin, caps].

**Proposal option D — API partners:** operator-negotiated scenario with pricing
[OPERATOR CONFIRM: supplier cost, margin, caps], not an offer. The evidence
envelope would be the API contract, with `classifierVersion`, `catalogueHash`
and `evidenceHash` as its stability surface. Schema v1 is not frozen: any
external commitment requires versioned contracts, compatibility testing,
notice and a documented deprecation/migration period before retirement.
Authentication, limits, scope, costs, privacy and approval remain open; no API
code is added here.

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

- Scenario A requires a tested portable capture/local-case bundle, approved
  allowance schedule, caps, supplier-cost evidence, refund/failed-attempt policy
  and matching legal/consent review before the separate operator enabling decision.
- Scenario B additionally requires evidence of case-level demand and bounded
  worst-case spend. A larger allowance must not bypass existing held-balance,
  recycling or rate limits; any incompatible option needs separate review.
- Scenario C additionally requires accounts/auth, explicit opt-in, an operator
  decision, a designed and tested monitoring system, opt-out, retention and
  deletion policy, recurring-payment approval and ongoing cost controls.
  Existing billing infrastructure is not proof of this capability.
- Option D requires an approved partner contract, API authentication, quotas,
  security and privacy review, version/deprecation policy, tested evidence
  compatibility and a separate operator decision; there is no partner API here.

## Open operator decisions

- Which scenario, currency and audience should be tested, if any?
- What remains free, and what incremental evidence justifies payment?
- Does a portable capture and local case file solve the professional's need,
  and what bundle formats, retention and offline replay are required?
- Which partner guarantees and deprecation periods are supportable?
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
Comments are explicitly cut from v1; they are not a funnel stage or feature in
this proposal. No API or monitoring build is included.
