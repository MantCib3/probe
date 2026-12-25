# Enrichment cards

Enrichment is available only for found results and contains observed/extracted
clues from the identity-matched, hinted body already captured by the scan. It
does not generally make follow-up requests, expand APIs or oEmbed, perform generic
extraction, or backfill missing fields. Clues do not contribute to or change
the verdict, status confidence, reason codes, or evidence. Status confidence
is confidence in one source's status only; it does not show that accounts
belong to the same person.

Except for the Bluesky PLC lookup below, scans do not fetch follow-up endpoints:
fields mapped only there, such as
Mastodon `mastodonFields`, Dev.to `twitterUsername`/`githubUsername`, and
Gravatar `accountId`/`contactEmail`, are not collected from their normal HTML
scan responses. The mappings exist, but follow-up fetching is deferred pending
the field-precision audit. If a scan body is already matching JSON, its
follow-up account mapping can be reused without another request. Profile and
enrichment capture is suppressed for `forum.breastcancernow.org` and
`www.sextfun.com`; verdicts are unaffected.

### Investigator-supplied Gravatar

The separate Gravatar panel accepts only an address typed by the investigator.
It trims and lowercases the address and hashes it with SHA-256 in the browser;
the raw address is not sent to PROBE by this panel. The hash is an identifier:
anyone who knows or guesses the address can reproduce it, so this is not
anonymous. The hash is sent in a POST body, not a URL. Neither the address nor
hash is saved, logged by the application, pinned, or exported. Results stay in
the browser until cleared or the page is closed; the panel is not connected to
case pins or exports.

The proxy requests only the unauthenticated profile and avatar. It exposes
display name, Gravatar profile URL, avatar alt text, location, description,
job title, company, pronunciation, pronouns, and up to four visible verified
accounts (type, label, and safe URL). Other fields are discarded, and no
returned links or icons are fetched. Profile lookup resolves only for the
account's primary email: a secondary address may yield an avatar without a
profile. A missing result does not establish that the address is invalid or
unused. All results are unscored clues, not identity or ownership findings.

Gravatar's unauthenticated profile limit of 100 requests per hour is shared
across PROBE users behind the proxy's egress IP. An API key and authenticated
fields are outside this feature. The separate existing email pivots still
receive the raw email when used; the local-hashing guarantee applies only to
this panel. Application logging excludes request bodies and query strings for
this endpoint; external infrastructure logging configuration is separate.
The avatar request is fixed to `gravatar.com`, the canonical host shown in
[Gravatar's AvatarURLCalculator documentation](https://github.com/Automattic/Gravatar-SDK-iOS/blob/f403855fbafb2cc820e3f92bd19ad71cf8148e3c/Sources/Gravatar/Gravatar.docc/5.%20AvatarURLCalculator.md).
The existing auxiliary scheduler limits this route to 20 requests per hour
per client IP and shares weighted global and per-client concurrency caps.

For a found Bluesky result, the normal `getProfile` JSON response can contain
the account's DID. When its captured handle matches the requested default
`bsky.social` handle and the DID is a valid `did:plc:`, the scan makes one
public request to `https://plc.directory/<did>/log/audit`. It emits unscored
former-username clues from non-nullified operations, with the DID, audit URL,
operation CIDs when present, and the first-seen and superseding operation
timestamps. The timestamps are directory acceptance times, not proof of
account creation or first use. A former handle may now belong to someone else:
it is a lead, not identity proof, and is never automatically probed. Current
handles are excluded. No DID means no lookup; `did:web:` and other DIDs are
unsupported. A failed, blocked, incomplete, oversized, or malformed lookup
emits no clue and does not establish that no former handles exist.

The [PLC specification](https://github.com/did-method-plc/plc-spec/blob/e0b3b956e33365a78f7db8fe18f0fea519bd3e3d/plc.md#L201-L207)
and [reference server](https://github.com/did-method-plc/did-method-plc/blob/0a286ed74ef605348a18e664691450cf98094e51/packages/server/src/routes.ts#L210-L243)
describe the audit endpoint; the
[reference fixture](https://github.com/did-method-plc/did-method-plc/blob/0a286ed74ef605348a18e664691450cf98094e51/interop_tests/audit_log/valid/log_bskyapp.json)
shows its array of `did`, `operation`, `cid`, `nullified`, and `createdAt`.
The specification duplicates the audit path for the valid-only log; the
reference server implements that log at `/log` and the audit at `/log/audit`.

The `profile_enrichment` envelope has `schemaVersion`, `kind`,
`verdictContribution: "none"`, `observedAt`, `fetchedAt` (the same
captured-page instant, kept for v1 consumers), `source`, and `fields`. Each
field contains its value and provenance with `epistemicState`, `schema`,
`source` (`sourceId`, `name`, `host`), and `observedAt`/`fetchedAt`. The
source also records the profile and fetched URLs. Legacy pins may lack
provenance, and legacy envelopes may carry only `fetchedAt`; the client
normalises both names to the same instant and drops any field whose
provenance lacks a source host or a valid observation time.

The fixed mapping is:

- **Captured** (`epistemicState: "observed"`): `account_json`, `page_dom`,
  `embedded_json`, `json_api`, `microdata`.
- **Extracted:** `open_graph`, `twitter_card`, `meta`, `html_title`,
  `json_ld`, `link_rel`.
- **Inferred:** never a captured field (below).

Cards, pins, and Markdown/CSV exports show one provenance line per displayed
field — captured/extracted/inferred, schema, source name and host, and the
full `observedAt` time (UTC) — including `accountId`, whose value itself is
not shown on the card. The client rejects envelope fields whose
`epistemicState` does not match the fixed schema mapping above, so an
imported case bundle cannot relabel an extracted field as captured or
smuggle in an inferred one.

The server does not emit inferred fields. Client-derived linked-account pivots
are inferred clues, labelled with the profile-link source and its
`observedAt`, not captured or extracted fields. Clues are not identity
proof. Third-party text is escaped for display and Markdown export, CSV
formulas are neutralised, and enrichment URLs require HTTPS without credentials
or private/loopback hostnames and address literals.

Deferred: Tier-1 follow-up (pending the ≥98% field-precision audit), Tier-2
API/oEmbed, Tier-3 generic extraction, other former usernames, comment/dork clues,
entity resolution, avatar proxy, paid/engine enrichment, and production
promotion.
