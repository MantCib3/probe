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

### Dependency audit (28 December 2026, UTC)

`npm audit --json` against the unchanged lockfile reported 9 vulnerable
packages both before and after review: 0 critical, 8 high, 1 moderate,
0 low and 0 informational. This is not a clean audit.

The affected chain starts at `cheerio@1.2.0`: `cheerio-select@2.1.0`
and `css-select@5.2.2` use `css-what@6.2.2` and `domutils@3.2.2`;
Cheerio and `htmlparser2@10.1.0` also use `domutils@3.2.2`. Cheerio,
`parse5-htmlparser2-tree-adapter@7.1.0`, and
`parse5-parser-stream@7.1.2` use `parse5@7.3.0`. See the
[css-what advisories](https://github.com/advisories/GHSA-4x64-245j-54h4),
[domutils advisories](https://github.com/advisories/GHSA-42h4-gpjh-8xhf),
and [parse5 advisory](https://github.com/advisories/GHSA-wp8c-jm64-5g84).

No compatible fixed versions are available within the declared ranges for
`css-what`, `domutils`, and `parse5` in this chain. Cheerio 1.2.0
is the latest release checked; npm suggests a breaking downgrade to
Cheerio 0.22.0 rather than a compatible fix. Forcing incompatible major
overrides or downgrading without a separate compatibility and security review
would not establish a safe fix. Upgrade once an upstream-compatible fix is
available and repeat the audit; do not treat this blocker as resolved.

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

## Registers

- [Staging runbook](STAGING.md)
- [Source and engine briefing index](docs/briefs/)
- [Phase 4 operator runbook](docs/testing/phase-4-operator-runbook.md)
