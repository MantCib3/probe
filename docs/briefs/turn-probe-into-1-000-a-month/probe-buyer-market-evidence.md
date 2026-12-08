# PROBE — buyer market evidence: do likely buyers need invoices and monthly billing?

**Date:** 2 Dec 2026
**Purpose:** Substitute for five buyer conversations, which can't happen — PROBE has no buyers yet. This note gathers what the market actually shows, so the "postpaid for teams" lean can be tested against evidence instead of asserted.
**Method:** Live competitor pricing pages read 2 Dec 2026, plus secondary sources that cite vendor pages. Every finding is labelled **[observed]** (on a page, with URL) or **[inferred]** (reasoning from the evidence). Prices are as listed on 2 Dec 2026 and change often. The billing brief and write-up are frozen at v4 — this note does not change them.

---

## 1. Who are the paying segments?

| Segment | Evidence |
|---|---|
| **Solo investigators / private investigators** | UsernameLookup Pro is pitched at "creators, founders and solo analysts", 1 seat, $24/mo billed yearly. Maltego's FAQ says to "buy the Entry or Professional plan directly through our webshop — great for individual investigators". Skopenow serves licensed investigators (and only vetted organisations can buy). |
| **Small investigation teams / fraud & trust-and-safety** | UsernameLookup Investigator: "investigators and trust and safety analysts who build cases", 3 seats, bulk lookup of 100. Maltego Professional covers up to 5 users, billed per seat. |
| **Brand protection / brand & social teams** | UsernameLookup Brand Monitoring: "brand and social teams that hunt impersonators", 10 seats; Brand Enterprise for "enterprises, platforms and security providers". |
| **Enterprises, platforms, security providers** | UsernameLookup Brand Enterprise ($999/mo): SSO, audit log, 99.9% SLA, DPA. Maltego Enterprise: quoted, "for teams of 5 or more". Skopenow's listed buyers include security teams, insurers, law firms, financial institutions, executive protection teams and schools. |
| **Government / law enforcement** | Maltego claims "2K+ government organizations" as customers (vendor claim, not independently verified). OSINT Industries offers free access to approved government, police, journalism and non-profit users. Skopenow's listed buyers include law enforcement and government agencies. |
| **Journalists** | OSINT Industries offers free access to approved journalism users; Skopenow serves journalists (its buyer list includes them). |
| **Insurers** | Skopenow's best fit is insurance special investigation units handling claims fraud; insurers are named buyers. |
| **Law firms / litigation research** | Skopenow: law firms doing litigation research; due diligence and witness research. |
| **Curious individuals / consumers** | Spokeo: $19.95/mo consumer people search ("finding old friends, identifying unknown callers"). Social Searcher: free tier plus €3.49–€19.49/mo. Claimbrand: $7 one-off brand report. |
| **Creators / marketers (adjacent, not username search)** | NicheProwler: "cross-platform research and intelligence product for creators, marketers, and founders", one-time credit packs. |

**Not a segment — HR / employment screening:** Skopenow states it is not a consumer reporting agency, so its reports cannot be used for employment, housing, insurance or credit decisions (FCRA). People-search tools bar hiring use in their terms. **[observed]** — https://www.osint-s.com/tools/skopenow/

**Sources for this section:** UsernameLookup pricing page (live read) — https://usernamelookup.com/pricing ; Maltego pricing page (live read) — https://www.maltego.com/pricing/ ; OSINT Industries pricing page (live read) — https://www.osint.industries/pricing ; Skopenow review (buyer list, pricing) — https://www.osint-s.com/tools/skopenow/ ; Spokeo pricing — https://scoutdata.com/guides/spokeo-pricing ; Social Searcher pricing — https://www.thebusinesstrades.com/tools/social-searcher-review ; NicheProwler — https://www.nicheprowler.com/

---

## 2. What evidence is there that these buyers need invoices / monthly billing?

First, the distinction that matters: **monthly billing** (a card charged every month) is not the same as **invoices** (a bill issued, usually paid later by bank transfer or purchase order). The evidence splits cleanly on that line.

### Monthly card billing: universal. Invoices as a payment method: absent at PROBE's price points.

| Vendor | Tiers | How buyers pay | Invoice mention? |
|---|---|---|---|
| **UsernameLookup** (closest competitor) | Pro $24/mo yearly / $49 monthly; Investigator $74 / $149; Brand Monitoring $249 / $499; Brand Enterprise $999 / $1,999 | Self-serve, "Card payment with 3D Secure. Cancel any time from the billing page." Yearly billing saves 50%. | Only on Brand Enterprise: "invoices in the billing portal (paid by card)". Invoices are receipts in a portal — still paid by card. No postpaid, no "contact sales", no PO. |
| **Maltego** | Basic €0; Entry €3,000/yr; Professional €7,500/yr per seat (up to 5 users); Enterprise quoted | Entry/Professional "directly through our webshop"; Enterprise "talk to our team". Annual licences. | None on the pricing page. |
| **OSINT Industries** | Basic £19/mo (30 credits); Intermediate £49 (100); Advanced £99 (300); Enterprise custom (shared team credit pool, volume pricing, team seats & SSO) | Monthly card subscription; cancellation "via Stripe" in the billing section. Extra credits bought in-app. | None. Terms note fees exclude VAT (a business-billing signal, not invoicing). |
| **Skopenow** | Quote only, no published price | Quote-based sale to vetted organisations; buyer-reported contracts ~$15,000–$32,000/yr (Vendr median ~$23,760). | None published. |
| **Spokeo** (consumer) | $19.95/mo, or $14.95/mo on a 3-month term; Professional $69.95/mo | Recurring monthly card. "Annual billing is not offered." | None. |
| **Social Searcher** | Free; Basic €3.49/mo; Standard €8.49; Professional €19.49; annual discount | Monthly card. | None. |
| **NicheProwler** (adjacent) | One-time credit packs $8/80cr to $69/1,200cr | One-off card purchase. "Is this a subscription? No. You only pay when you buy a credit pack. No monthly charges." Credits never expire. | None — no subscription and no invoicing at all. |

**What the pricing pages prove:** teams buy seats and subscriptions by card, at every tier up to $999/mo. Annual billing exists as a *prepaid* discount (UsernameLookup yearly = 50% off; Maltego annual-only), not as postpaid. Per-seat pricing is normal for teams (UsernameLookup 1/3/10/unlimited seats; Maltego per seat; OSINT Industries team seats & SSO).

**What they don't prove:** that any of these buyers need postpaid monthly invoices. The single use of the word "invoices" in the closest competitor's pricing is portal receipts, paid by card. Nobody in this price band offers "use first, invoiced monthly".

**Generic B2B context (not specific to this category):** larger organisations do buy through purchase orders, approval workflows and invoices that match POs — but that describes procurement departments, not $24–$999/mo self-serve SaaS. **[observed]** — https://www.freefestivals.org/2026/11/16/win-corporate-accounts-with-eprocurement-ecommerce/ . One useful nuance from payment infrastructure: FastSpring's invoice-based purchases exist for B2B customers, but "invoices are not available for automatic renewal subscriptions" — invoicing and recurring subscriptions are different mechanisms, and a "monthly invoice" product would be a manual-renewal arrangement. **[observed]** — https://developer.fastspring.com/docs/configure-invoice-based-purchases

**Sources:** UsernameLookup — https://usernamelookup.com/pricing ; Maltego — https://www.maltego.com/pricing/ ; OSINT Industries — https://www.osint.industries/pricing ; Skopenow — https://www.osint-s.com/tools/skopenow/ ; Spokeo — https://scoutdata.com/guides/spokeo-pricing ; Social Searcher — https://www.thebusinesstrades.com/tools/social-searcher-review ; NicheProwler — https://www.nicheprowler.com/pricing?source=reddit

---

## 3. What would falsify the "teams want invoices, so postpaid for teams" lean?

The lean is falsified — or at least left without support — if the paying segment at PROBE's scale buys by card. The evidence points that way:

1. **The closest competitor sells to teams entirely by card.** UsernameLookup's Investigator (3 seats, fraud/trust-and-safety teams), Brand Monitoring (10 seats, brand teams) and Brand Enterprise ($999/mo, SSO/SLA/DPA) are all self-serve card payments. If teams at this scale needed postpaid invoices, the closest analogue would offer them. It doesn't — its only invoice mention is portal receipts, paid by card. **[observed]**
2. **Invoicing appears only at the quote-only enterprise tier, 3–30× PROBE's top price.** Maltego Enterprise and Skopenow are quote-only; buyer-reported Skopenow contracts run ~$15,000–$32,000/yr. Invoicing/POs are plausible there **[inferred]** — a five-figure negotiated contract is rarely paid on a personal card — but that is a segment PROBE doesn't serve yet, and no vendor page states it. **[observed prices; inferred invoicing]**
3. **The adjacent pay-as-you-go intelligence tool has no invoicing and no subscription at all.** NicheProwler sells one-time credit packs, "no monthly charges", and its published trailing-12-month revenue snapshot was $478 (Lemon Squeezy data via a third-party listing, last sync May 2026, connection expired — stale, unaudited, single data point). **[observed, weak]** — https://lastsynced.com/c/nicheprowler/ . It shows the pay-as-you-go intelligence niche can be very small, which cuts against optimism rather than for it.
4. **Consumer people search is monthly card with no invoicing and no annual billing.** Spokeo: $19.95/mo, "annual billing is not offered". **[observed]**
5. **The mechanism doesn't fit.** Invoice-based purchasing is not available for automatic renewal subscriptions (FastSpring). A "postpaid monthly invoice" product would be a manual arrangement, not a standard subscription — which is a different thing to build and operate. **[observed, generic]**

**What would NOT falsify the lean:** the existence of quote-only enterprise sales (different segment and scale), or generic B2B procurement norms (they describe large-organisation purchasing, not $74–$999/mo SaaS). **[inferred]**

---

## 4. Market size and willingness to pay

**No credible source sizes PROBE's addressable market.** The published OSINT market estimates for 2025 range from **$7.3B to $19.5B** depending on the firm — Straits Research $18.41B, Research and Markets $15.8B and $12.7B (two different reports), Emergen Research $7.33B, Market Research Future $19.5B, Global Market Insights $7.74B, Future Market Insights $8.2B. The spread itself is the finding: these firms define "OSINT" differently, and the totals are dominated by government, defence and large-enterprise spend (named key players include Palantir, Babel Street, Recorded Future, Thales). None of them isolates username-search SaaS, and none sizes the $24–$999/mo self-serve tier. Treat any of these numbers as "the OSINT world is large" and nothing more. **[observed]**

- https://straitsresearch.com/report/open-source-intelligence-market
- https://www.researchandmarkets.com/reports/6187268/open-source-intelligence-market-outlook
- https://www.emergenresearch.com/industry-report/open-source-intelligence-market
- https://www.marketresearchfuture.com/reports/open-source-intelligence-market-4545
- https://www.gminsights.com/industry-analysis/open-source-intelligence-osint-market
- https://www.futuremarketinsights.com/reports/open-source-intelligence-market

**Willingness to pay — what the price points show:** the market will pay $19–$99/mo for individual/small-team lookup tools (OSINT Industries £19–£99, UsernameLookup $24–$74, Spokeo $19.95), $249–$999/mo for brand/team tiers (UsernameLookup), and €3,000–€7,500/yr per seat for enterprise OSINT workbenches (Maltego), with quote-only above that (Skopenow ~$15k–$32k/yr reported). That brackets the going rate for this kind of tool; it says nothing about how many buyers exist at each price. **[observed]** No source found gives a conversion rate, buyer count, or revenue figure for a username-search tool specifically — that is stated plainly, not filled in.

---

## Bottom line

The market evidence **weakens the "postpaid for teams" lean at PROBE's scale**. The closest competitor sells to investigators, trust-and-safety teams and brand teams entirely by card — including its $999/mo enterprise tier, where "invoices" means receipts in a billing portal, still paid by card. Monthly *card* billing is universal; postpaid monthly *invoicing* appears nowhere at this price band, and only by inference at the quote-only enterprise tier ($3,000–$32,000/yr) that PROBE doesn't serve yet. What the evidence does support is **prepaid credits plus card subscriptions (monthly or annual), with seats for teams** — which is the shape v4 already recommends for PAYG and subscriptions. Invoicing should be deferred until/unless PROBE reaches the enterprise tier where quotes and purchase orders are the norm, not built for the $24–$999/mo tiers.

**Still unproven:** whether PROBE's specific buyers would behave like UsernameLookup's (PROBE has no buyers to check against); the size of the addressable market for username search specifically (the big OSINT numbers don't isolate it); and whether any team would actually pay for "resolve unknowns" (that still needs the Package F benchmark, not market data).
