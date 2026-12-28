# Partner verdict envelope v1

This is a pure library contract, not an endpoint. Partner-gated launch and
pricing are operator decisions; the library neither enables billing nor
invents credits.

The envelope contains `apiVersion: "1"`, `requestKey`, `username`, `checkedAt`,
`catalogueHash`, `classifierVersion`, `classifierHash`, `evidenceSchemaVersion`,
`complete`, `counts`, and `results`. Missing metadata is `null`. Counts contain
`found`, `not_found`, `unknown`, `blocked`, `deleted`, `not_checked`, `timeout`,
`error`, `auth_required`, and `manual`, and
sum to the number of results. Completeness defaults to true, but is false if
explicitly requested or a not-checked result has `deadline_exceeded`.
Caller order is preserved; catalogue order is the caller's responsibility.
If a billing object is explicitly supplied, only finite numeric
`creditsCharged` and `creditsRefunded` are copied; neither is invented.

Each result contains `sourceId`, `sourceName`, `category`, `verdict`, `state`,
`reasonCodes`, `confidenceBand`, `httpStatus`, `profileUrl`, `checkedAt`,
`retryable`, `nextAction`, and `evidenceHash`. Missing scalar data is `null`;
reason codes default to an empty array. HTTPS profile URLs use the existing
enrichment URL validator, otherwise `null`. Result evidence `checkedAt`
precedes envelope `checkedAt`. `retryAfterSeconds` is included only when a
finite number is supplied. Auth-required results alone have
`access: "auth_required"`.

| Internal status / reason | Verdict | Next action | Retryable |
|---|---|---|---|
| found / not_found / deleted | same | none | false |
| blocked, including source_cooldown | blocked | retry_later | true |
| auth_required | auth_required | manual_check | false |
| unknown | unknown | manual_check | only for the reason codes below |
| timeout | timeout | retry_later | true |
| error | error | retry_later | true |
| skipped: suppressed_by_request | not_checked | none | false |
| skipped: username_format_incompatible or formatReason | not_checked | fix_handle | false |
| skipped: other | not_checked | none | false |
| link / manual | manual | manual_check | false |
| unrecognized / missing status | unknown | manual_check | false |
| not_checked: entitlement_required | not_checked | use_paid_source | false |
| not_checked: deadline_exceeded / capacity | not_checked | retry_later | true |
| not_checked: other | not_checked | none | false |

Distinct states are never collapsed: `timeout`, `error`, `auth_required` and
`manual` are their own verdicts, separate from `unknown`, `blocked` and
`not_found`. `state` records the internal status behind every verdict (for
example `link` behind a `manual` verdict, `unknown` when no status was given).
Unknown retryable reasons are `request_timeout`, `probe_timeout`, `timeout`,
`request_error`, `network_error`, and `engine_error_marker`. Suppressed
results always have null profile URL and the generic reason `not_checked`;
the suppression reason is never exposed. The status confidence band is high at 0.85 or
greater, medium at 0.6 or greater, otherwise low. Any classifier integrity
abstention reason forces low.

The confidence band describes confidence in that source's status only. It does
not show that accounts belong to the same person. The band is not an identity
score and is never combined across results.

Found results may include allowlisted enrichment, with only `schemaVersion`,
`kind`, `verdictContribution`, `metadataHintsHash`, `fetchedAt`, `source`,
and `fields`; nested source, field and provenance keys are also allowlisted.
Valid supplied clues are recreated through `createClue`; invalid clues are
dropped and `clues` is absent if none survive. Neither enrichment nor clues
change verdict fields or counts. No internal URLs, error messages, raw
profiles, body hashes, raw confidence, or other unknown fields are emitted.

The contract is frozen and additive-only. Changes to a schema's hash inputs
require that schema's version to be bumped. Consumers should ignore unknown
future additive fields.
