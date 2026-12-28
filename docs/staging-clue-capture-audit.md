# Staging clue and capture promotion audit

**PR base: `staging` (not `main`).** This audit records the server routes and
other server paths that return clue or capture data. The newly added gates use
the server-side `isStagingDeployment()` predicate: `PROBE_STAGING` must be `1`,
any configured service identities must be `probe-staging`, and production also
requires a `probe-staging` service identity. Existing lanes retain the specific
gates listed below. Gated routes use HTTP 404 and the existing
`{ "error": "Unavailable." }` shape; Keybase proof fields are omitted instead.
Staging probe endpoints also require the existing staging enablement and
`Bearer` authentication using a 32-byte `STAGING_PROBE_KEY`.

| Lane | Route / entry point | Gate before this change | Production-intended? (source) | Action taken / state after this PR |
|---|---|---|---|---|
| Keybase proofs | `GET /api/check` result profile and enrichment | None for proof fields | No; issue #269 says there is no promotion decision | Hide `profile.keybaseProofs` and `enrichment.fields.keybaseProofs` outside staging; other scan results and verdicts are unchanged. Maintainer decision required before ungating. |
| Rich adapters / rich clues | `POST /api/staging-probe` with `captureRichClues` | Server-side staging enablement and `Bearer` authentication using `STAGING_PROBE_KEY` | No; staging-only capture entry point | Remains staging-gated; no route change. Decision required before ungating. |
| GitHub-SSH clue comparison | `POST /api/staging-probe` with `sshMatch` | Server-side staging enablement and `Bearer` authentication using `STAGING_PROBE_KEY` | No; issue #269 asks to verify staging clues before promotion | Remains staging-gated; no route change. Decision required before ungating. |
| Variant leads / request variants | `POST /api/staging-probe` with `variant` | Server-side staging enablement and `Bearer` authentication using `STAGING_PROBE_KEY` | No; staging-only measurement path | Remains staging-gated; no route change. Decision required before ungating. |
| Authored activity | `POST /api/discourse-activity` | Server-side `PROBE_STAGING` check | No; existing staging-only lane | Remains staging-gated; no route change. Decision required before ungating. |
| Follow-up collection | `/api/check` result enrichment | Server-side staging flag, staging service identity, and `PROBE_SCAN_FOLLOW_UPS` switch | No; existing staging-only collection | Remains staging-gated; no route change. Decision required before ungating. |
| Archive captures | `POST /api/trace-archive` | Server-side `PROBE_STAGING` check | No; existing staging-only lane | Remains staging-gated; no route change. Decision required before ungating. |
| Site-scoped indexed clues | `GET /api/dork-search?site=…` | Server-side `PROBE_STAGING` check; ordinary dork is separate | No; issue #269 identifies site-scoped indexed clues as staging-gated | Remains staging-gated; ordinary dork behavior is unchanged. Decision required before ungating. |
| Recursive fork / discovered leads | `POST /api/recursive-expansion` | Server-side staging flag and production staging-service identity | No; not in the issue's production-intended list | Remains staging-gated; no route change. Decision required before ungating. |
| Link graph | `POST /api/link-graph` | None | No; production intent not specified in issue #269 | Added server-side staging gate with the existing unavailable response. Decision required before ungating. |
| Avatar compare | `POST /api/avatar-hash` | None | No; production intent not specified in issue #269 | Added server-side staging gate with the existing unavailable response. Decision required before ungating. |
| Gravatar local-hash lookup | `POST /api/gravatar/profile` (local hash is computed in the browser) | None | No; production intent not specified in issue #269 | Added server-side staging gate with the existing unavailable response. Decision required before ungating. |
| Control probe | `/api/check` scan control comparison | Server-side staging flag and `PROBE_CONTROL_PROBE` switch | No; explicitly staging control path | Remains staging-gated; no route change. Decision required before ungating. |
| Free metadata capture | `POST /api/capture/free` | None; automatic-source and suppression checks only | No; issue #269 does not name it as production-intended | Added server-side staging gate with the existing unavailable response. Existing capture limits and checks are unchanged. Decision required before ungating. |
| Paid metadata capture | `POST /api/paid/capture` with metadata action | Server-side paid/prepaid enablement and billing safeguards; disabled by default | No; issue says gate state only and do not enable paid | No change. Paid remains disabled by existing defaults; this PR adds no enablement. Decision required before any future enablement. |
| Paid screenshot capture | `POST /api/paid/capture` with screenshot action | Same disabled paid/prepaid gates and route safeguards | No; issue says gate state only and do not enable paid | No change. Paid screenshot capture remains disabled; this PR adds no enablement. Decision required before any future enablement. |
| Ordinary dork search | `GET /api/dork-search` without `site=` | None | Yes; issue #269 explicitly says ordinary dork is production-intended | Unchanged; no gate added. |
| Pivots | `GET /api/email-check`, `/api/phone-check`, `/api/domain-check` | None; returns manual links without outbound requests | Yes; issue #269 explicitly says pivots are production-intended | Unchanged; no gate added. |
| Former-handle clues | `/api/check` Bluesky PLC/former-handle follow-up | None for this clue path | Yes; issue #269 explicitly says former-handle clues are production-intended | Unchanged; no gate added. |
| Automatic scan | `GET /api/check` | Public scan protections (rate/capacity and Turnstile), not a staging gate | Yes; issue #269 explicitly says automatic scan is production-intended | Unchanged; no gate added. Keybase proofs are omitted as a separately gated clue lane. |
| Manual links / preview | `/api/link-preview`, `/api/quick-check` and manual pivot links | Existing public route protections; no staging gate | Yes; issue #269 explicitly says manual links are production-intended | Unchanged; no gate added. `/api/link-graph` is a distinct clue-producing route and is gated above. |
| Exports | Browser-side scan, CSV/JSON, Markdown and case-bundle exports | No server route; browser-side export | Yes; issue #269 explicitly says exports are production-intended | Unchanged; no gate added. Existing provenance and uncalibrated labels remain intact. |
| Page verification and page capture tools | `/api/verify`, `/api/og-image`, `/api/fetch-page`, `/api/snapshot` | Server-side `IS_PRODUCTION` 404 guard | No; not listed as production-intended | Remain unavailable in production; existing private-host and redirect checks are unchanged. |
| Local accuracy probe | `POST /api/lab-probe` | Server-side production and loopback checks | No; operator-only local tool | Remains unavailable in production and non-loopback contexts. |
| Staging probe body capture | `POST /api/staging-probe` with `captureLabBody` | Server-side staging enablement, `Bearer` authentication using `STAGING_PROBE_KEY`, and bounded capture | No; staging-only operator path | Remains staging-gated; no route change. Decision required before ungating. |

## Promotion checklist

- [ ] Keep all rows marked **No** gated when promoting staging to production.
- [ ] Obtain an explicit maintainer promotion decision before ungating Keybase
  proofs, rich clues/adapters, GitHub-SSH clues, variants, authored activity,
  follow-up collection, archive capture, site-scoped indexed clues, recursive
  leads, link graph, avatar compare, Gravatar lookup, control probe, or free
  metadata capture.
- [ ] Keep paid metadata and screenshot capture disabled; any future enablement
  requires its existing prerequisite and maintainer decisions.
- [ ] Preserve the production-intended ordinary dork, pivots, former-handle
  clues, automatic scan, manual links, and exports without changes to verdicts,
  reason codes, evidence, provenance, or labelling.
- [ ] Verify the production deploy still uses production configuration and the
  staging-only environment flag is not promoted.

The explicit intent decisions above come from issue #269. Paths not named as
production-intended are treated as not promoted and fail closed pending a
maintainer decision. No elite lane exists in this checkout; elite remains
unmerged and unapplied.
