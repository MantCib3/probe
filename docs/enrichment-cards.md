# Enrichment cards

Enrichment is available only for found results and contains observed/extracted
clues from the identity-matched, hinted body already captured by the scan. It
does not make follow-up requests, expand APIs or oEmbed, perform generic
extraction, or backfill missing fields. Clues do not contribute to or change
the verdict, status confidence, reason codes, or evidence. Status confidence
is confidence in one source's status only; it does not show that accounts
belong to the same person.

Scans do not fetch follow-up endpoints today: fields mapped only there, such as
Mastodon `mastodonFields`, Dev.to `twitterUsername`/`githubUsername`, and
Gravatar `accountId`/`contactEmail`, are not collected from their normal HTML
scan responses. The mappings exist, but follow-up fetching is deferred pending
the field-precision audit. If a scan body is already matching JSON, its
follow-up account mapping can be reused without another request. Profile and
enrichment capture is suppressed for `forum.breastcancernow.org` and
`www.sextfun.com`; verdicts are unaffected.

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
API/oEmbed, Tier-3 generic extraction, former usernames, comment/dork clues,
entity resolution, avatar proxy, paid/engine enrichment, and production
promotion.
