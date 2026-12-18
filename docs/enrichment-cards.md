# Enrichment cards

Enrichment is available only for found results and contains observed/extracted
clues from the identity-matched, hinted body already captured by the scan. It
does not make follow-up requests, expand APIs or oEmbed, perform generic
extraction, or backfill missing fields. Clues do not contribute to or change
the verdict, confidence, reason codes, or evidence.

The `profile_enrichment` envelope has `schemaVersion`, `kind`,
`verdictContribution: "none"`, `fetchedAt`, `source`, and `fields`. Each
field contains its value and provenance with `epistemicState`, `schema`,
`source` (`sourceId`, `name`, `host`), and `fetchedAt`. The source also
records the profile and fetched URLs. Legacy pins may lack provenance.

The fixed mapping is:

- **Observed:** `account_json`, `page_dom`, `embedded_json`, `json_api`,
  `microdata`.
- **Extracted:** `open_graph`, `twitter_card`, `meta`, `html_title`,
  `json_ld`, `link_rel`.

The server does not emit inferred fields. Client-derived linked-account pivots
are inferred clues, not observed or extracted fields. Clues are not identity
proof. Third-party text is escaped for display and Markdown export, CSV
formulas are neutralised, and enrichment URLs require HTTPS without credentials
or private/loopback hostnames and address literals.

Deferred: Tier-1 follow-up (pending the ≥98% field-precision audit), Tier-2
API/oEmbed, Tier-3 generic extraction, former usernames, comment/dork clues,
entity resolution, avatar proxy, paid/engine enrichment, and production
promotion.
