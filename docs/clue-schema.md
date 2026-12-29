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
Staging-only public account and SSH-key kinds additionally require provenance
`sourceTier: "first_party_public"`. Archive and indexed trace kinds also carry
`verdictContribution: "none"` and never affect scan verdicts.

| Kind | Payload | Promotion eligibility |
|---|---|---|
| `former_username` | `formerHandle`, `proofLevel`; fetched-profile clues additionally carry `sourceName`, `fieldPath`, `profileUrl`, optional source-provided `firstSeen`, `superseded`, or `changedAt`, and a caveat; PLC clues additionally carry `did`, `firstSeen`, `superseded`, optional `firstCid`/`supersededCid` | F1–F4 and `validFrom` or `validTo`; `count_only`, `redirect_only`, `snippet_only` are insufficient |
| `account_state` | `state`, `marker` | Marker required; deleted/reassigned never rewrite a verdict |
| `activity_trace` | `activity`, optional `authorMarker`, ISO `timestamp`, HTTPS `corroborationUrl` | `authored` with all three optionals and corroboration URL distinct from source URL; `mentioned`/`quoted` are not authorship |
| `handle_lead` | `leadHandle` | Human vetting only; fork candidate |
| `profile_link`, `shared_link` | HTTPS `linkUrl`, optional `linkedHandle`, `linkedSourceId` | Both linked target fields required; still not identity |
| `friend_list_member` | `memberHandle` | Human vetting only; fork candidate |
| `image_hash_match` | nonnegative finite `hashDistance`, positive finite `threshold` | Distance at most threshold; visual similarity only, not facial recognition or biometrics |
| `bio_text_overlap` | `overlapText` | Human vetting only; fork candidate |
| `archived_snapshot` | Exact original and archived HTTPS URLs, capture time, source, tier, coverage, label and optional capture HTTP status | Human vetting only; a capture does not establish current state |
| `indexed_authored`, `indexed_mention` | Result URL, source, tier, coverage, label, optional excerpt and timestamp | Human vetting only; excerpts are incomplete |
| `public_account_claim` | `service`, HTTPS `linkUrl`, optional `linkedHandle`, `assertion: "self_asserted"` | Human vetting only; a source's public claim, not identity proof |
| `ssh_key_match` | public SHA-256 `fingerprint`, `peerHandle`, `peerSourceId`, HTTPS `peerUrl` | Human vetting only; matching published keys are not proof of control or person identity |

Fetched-profile former handles are extracted only from explicitly labeled
JSON account fields after matching the account identity in that same response.
At most ten distinct names are retained per source, excluding the current
handle and case-insensitive duplicates. These clues use `snippet_only`, carry
`verdictContribution: "none"`, and are never proof that the current holder is
the same person.

The archive and index clue kinds carry `verdictContribution: "none"`. The staging archive
lookup requests at most 20 Wayback CDX rows in one request for a selected pin;
its denominator is unknown. A capture's HTTP status describes that capture,
not the account's current state. The indexed trace control submits at most
eight exact-site searches (Instagram, X, Reddit, TikTok, Threads, Bluesky,
Tumblr and Medium) through the currently selected search engine. It does not
silently substitute engines. Search snippets are excerpts, and the index
denominator is unknown unless returned by the index. Explicit-author clues require author attribution in the snippet
or an X status URL whose author path matches the searched handle.
For these trace clues, `evidenceHash` is SHA-256 over canonical JSON of the
observed CDX timestamp, original URL and status, or indexed URL, title, snippet,
author and timestamp. `schemaVersion` is the clue schema version; the separate
`classifierVersion` and `catalogueHash` are `"unknown"` because these
extractors do not use the verdict classifier or catalogue.

States are `deleted`, `suspended`, `deactivated`, `private`, `reassigned`,
`verified`; activities are `authored`, `mentioned`, `quoted`.
`comment_footprint` is cut from v1 and rejected.

`id` is the SHA-256 hex of `canonicalJson({kind, target, payload,
provenance: {sourceUrl, extractionMethod}})`. It excludes `observedAt`,
vetting and other provenance, so re-observation of the same evidence retains
the ID. This is not a truth or identity assertion. The contract is frozen and
additive-only; changing hash inputs requires a schema bump.
