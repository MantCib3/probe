# Evidence promotion preparation

This is a review checklist, not approval to deploy. Comparison on 2026-12-25
used staging `9d46279a9fe31a1303ab3ce702e03534009adb22` and main
`0d0a7a8b5ae31e278174412cc51cdad135f03d14`. These are repository refs,
not proof of the live Render deployment. Refresh both refs and verify live
identity before any decision.

## Inventory and blockers

| Piece | Staging repository | Main repository at comparison |
|---|---|---|
| Existing verdict evidence | `lib/classifier.js` produces evidence, status, confidence and reason codes. | Existing evidence includes checkedAt, method, statusCode, bodyHash and reasons in `lib/classifier.js`; profile extraction also exists in `lib/probe-engine.js`. |
| Evidence v2 | `lib/evidence-envelope.js` attaches versioned evidence, provenance and hashes through the classifier/probe path; `docs/evidence-schema.md` describes the contract. | The v2 module and schema document are absent. |
| Clue v1 | `lib/clues.js` validates unscored clues and eligibility; `docs/clue-schema.md` describes the contract. The primitive does not itself generate clues in scans or enrichment; `lib/routes/intel.js` can produce a profile-link clue in link-graph results. | The clue module and schema document are absent; the main link-graph route does not create clues. |
| Partner envelope v1 | `lib/partner-verdict.js` builds a library envelope; `docs/partner-api-envelope.md` describes it. It is not a partner endpoint. | The partner module and schema document are absent. |

Evidence v2, clue v1 and partner envelope v1 are **frozen**. Do not change
their schemas to close a promotion gap. An unresolved compatibility,
privacy, test, deployment-identity or operational gap is a blocker for
maintainer review. Live production identity and actual deployed contract
remain unverified. Campaign evidence for the staged accuracy rates is also
pending; do not infer it from synthetic tests.

## Future promotion gate

- [ ] Record explicit maintainer decision and scope before any production
  promotion. Human and capable model review are required alongside the
  staging-to-PR-to-main flow; neither review substitutes for the decision.
- [ ] Fetch current `main` and `staging`, record their full SHAs, and preserve
  a recoverable backup of the production tip and deployment configuration
  through the maintainer's approved backup process. Verify the backup can be
  restored; never record secrets.
- [ ] Inventory the complete staging-to-main diff, including commits, code,
  tests, migrations, configuration and homepage claims (for example
  `git log --oneline origin/main..origin/staging` and
  `git diff --stat origin/main...origin/staging`, then review the full diff).
  Isolate or block unrelated changes; verify frozen schemas and verdict
  invariance, privacy and sensitive-source suppression. Recheck after tips move.
- [ ] Run `npm run check` and `npm test` on the exact candidate, record exact
  passed/skipped/failed counts, and require successful relevant CI and
  security review. Resolve failures and blockers before a decision.
- [ ] In Render, independently identify staging and production services,
  branches, expected full commits and environment profiles. Compare
  `/version.json` identity and fingerprints with reviewed commits and
  catalogues; use `node scripts/env-check.js production` in the appropriate
  service environment without recording values. Follow `STAGING.md` operator
  gates. A wrong or unverifiable production identity blocks promotion.
- [ ] Prepare and rehearse rollback: identify the approved backup commit and
  configuration, rollback authority and Render deployment procedure. Restore
  the last known-good deployment using the operator-approved method, then
  verify its identity, routes and counts. Address database compatibility
  separately; do not assume deploying old code reverses migrations.
- [ ] Only after a separately approved deployment, run
  `node scripts/verify-deploy.js <production-origin> <reviewed-commit>` from
  the matching checkout. Record checker results, `/version.json` commit and
  source counts, a bounded production checker/scan, and homepage wording;
  investigate blocked checks rather than treating them as passes. Verify
  staging-only routes remain unavailable in production and paid stays off.

## Non-goals

No production promotion in this issue. No paid enabling: paid is not a flag
flip. No DNS change, hosting change, or Terms/privacy publication change.
No private lab ground truth or real control usernames in this repository.
