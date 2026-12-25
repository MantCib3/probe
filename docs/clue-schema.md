# Clue schema v1

This library creates non-verdict observations. The scan pipeline emits PLC
former-username clues for eligible Bluesky results as described in
`enrichment-cards.md`. Clues never decide a verdict, assert same-person
identity, or create a `same_person` edge. Promotion only assesses eligibility
for clue vetting; it does not change the clue or verdict.

`createClue` requires `kind`, `epistemicState` (`observed`, `extracted`,
`inferred`, `verified`), `target`, `payload` and `provenance`. It returns `null`
on invalid input. Target is `{handle, sourceId}`: handles use 1–50 ASCII
letters, digits, `.`, `_` or `-`; source IDs are non-empty, at most 100
characters. Provenance requires a public-host HTTPS `sourceUrl` with a dotted
host, no credentials and at most 2048 characters, ISO `observedAt`, and
non-empty `extractionMethod` of at most 100 characters. Optional
`evidenceHash`, `classifierVersion`, `catalogueHash` are strings of at most
128 characters; optional ISO `validFrom` and `validTo` must be ordered.
Absent provenance optionals are `null`; absent payload optionals are omitted.
Dates and URLs are normalized by the existing enrichment validators.

Output is `{schemaVersion: 1, id, kind, epistemicState, vettingState:
"unvetted", target, payload, provenance}`. Supplied vetting or verdict fields
are ignored. Payload text has controls and bidi controls stripped and is
capped at 280 characters; source IDs in payload are capped at 100. Invalid
provided optional values are rejected, not silently trusted.
The staging-only kinds below additionally carry `verdictContribution: "none"`
and require provenance `sourceTier: "first_party_public"`.

| Kind | Payload | Promotion eligibility |
|---|---|---|
| `former_username` | `formerHandle`, `proofLevel`, optional nonnegative integer `renameCount`; PLC clues additionally carry `did`, `firstSeen`, `superseded`, optional `firstCid`/`supersededCid`, and `caveat` | F1–F4 and `validFrom` or `validTo`; `count_only`, `redirect_only`, `snippet_only` are insufficient |
| `account_state` | `state`, `marker` | Marker required; deleted/reassigned never rewrite a verdict |
| `activity_trace` | `activity`, optional `authorMarker`, ISO `timestamp`, HTTPS `corroborationUrl` | `authored` with all three optionals and corroboration URL distinct from source URL; `mentioned`/`quoted` are not authorship |
| `handle_lead` | `leadHandle` | Human vetting only; fork candidate |
| `profile_link`, `shared_link` | HTTPS `linkUrl`, optional `linkedHandle`, `linkedSourceId` | Both linked target fields required; still not identity |
| `friend_list_member` | `memberHandle` | Human vetting only; fork candidate |
| `image_hash_match` | nonnegative finite `hashDistance`, positive finite `threshold` | Distance at most threshold; visual similarity only, not facial recognition or biometrics |
| `bio_text_overlap` | `overlapText` | Human vetting only; fork candidate |
| `public_account_claim` | `service`, HTTPS `linkUrl`, optional `linkedHandle`, `assertion: "self_asserted"` | Human vetting only; a source's public claim, not identity proof |
| `ssh_key_match` | public SHA-256 `fingerprint`, `peerHandle`, `peerSourceId`, HTTPS `peerUrl` | Human vetting only; matching published keys are not proof of control or person identity |

States are `deleted`, `suspended`, `deactivated`, `private`, `reassigned`,
`verified`; activities are `authored`, `mentioned`, `quoted`.
`comment_footprint` is cut from v1 and rejected.

`id` is the SHA-256 hex of `canonicalJson({kind, target, payload,
provenance: {sourceUrl, extractionMethod}})`. It excludes `observedAt`,
vetting and other provenance, so re-observation of the same evidence retains
the ID. This is not a truth or identity assertion. The contract is frozen and
additive-only; changing hash inputs requires a schema bump.
