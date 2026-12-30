# PROBE maintainer README

## Purpose

PROBE is a public, evidence-aware username search application. It keeps source
catalogue policy and public product behaviour separate from private lab and
engine operations.

## Local run

Use Node.js 22 or newer.

```bash
npm ci
npm run build:assets
npm run check
npm test
npm start
```

The local service runs on the port configured by `server.js`. Offline tests
must pass without live source probes. Browser/PostgreSQL-specific jobs require
their explicit environment setup and are not substitutes for the offline suite.

## Branches and staging

- `staging` is the integration branch for review deployments.
- `main` is the production branch.
- Open implementation pull requests against `staging`; do not merge or promote
  staging to `main` without operator go-ahead.
- Staging and production configuration, secrets and paid controls remain
  separate. Paid execution stays disabled.

## Source counts

The catalogue source of truth is `sites.json`. Recompute the active/public
counts after catalogue changes:

```bash
node scripts/sync-counts.js
node scripts/sync-counts.js --check
npm test -- test/source-count.test.js
```

Active means a catalogue entry without `defunct: true`. Automatic means active
and not `undetectable`; manual means active and `undetectable`. Defunct entries
remain migration history and do not enter public counts.

## Public-surface boundaries

- Public pivots are link-only. They do not perform a name search or upstream
  request and do not infer identity.
- No public name-search capability is added to username search.
- Paid endpoints and engine capabilities stay gated and disabled unless an
  approved operator change explicitly enables them.
- Staging-only routes are not production routes.
- Public responses must retain evidence-aware abstention and not promote
  ambiguous or blocked data into a match.

## Staging advertising evidence

The staging-only `/advertising-infrastructure` page inspects public ads.txt,
app-ads.txt, sellers.json and static homepage tags. It does not execute page
scripts, fetch subresources, scrape ad libraries, or collect device data.
Shared sellers and agency-managed tags do not establish common ownership.
Unavailable files are not negative findings. Library links have limited coverage.

Each lookup is limited to 25 distinct seller systems, 512 KiB per response,
4 MiB total and 15 seconds. Seller files may be cached in memory for 10 minutes.
The response retains fetch provenance and unresolved records; it does not change
source counts or verdicts. L4 is reserved for human-reviewed authoritative
evidence and is never asserted automatically.

The small synthetic fixture set in `test/fixtures/advertising/precision.json`
is not an independent or representative ground-truth sample. The pre-set bar
is L3 precision of at least 95% and zero serious pooled-ID false merges; these
fixtures cannot establish that bar for live use. Extend the fixture with
independently verified labelled pairs, hard negatives, provenance and baseline
observations before making a precision claim. No live coverage is measured by
the fixture evaluator. In this synthetic set, L3 scores 1/1 with zero false
merges and one missed positive; the baseline stub scores 1/4 with three false
merges. The L3 signal inputs in the fixture are hand-authored; the lookup does
not collect those external ownership signals or automatically assert L3.

## Registers

- [Staging runbook](STAGING.md)
- [Source and engine briefing index](docs/briefs/)
- [Phase 4 operator runbook](docs/testing/phase-4-operator-runbook.md)
