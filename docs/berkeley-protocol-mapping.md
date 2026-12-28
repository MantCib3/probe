# Evidence and case exports mapped against the Berkeley Protocol

This is mapped against the *Berkeley Protocol on Digital Open Source
Investigations*, with these gaps. It describes selected documentation
similarities and omissions; it is not a certification, legal assessment, or
claim that the Protocol's procedures were carried out.

The Protocol was published in December 2020 by the Office of the United Nations
High Commissioner for Human Rights and the Human Rights Center at UC Berkeley
School of Law. The numbered chapter references below were checked against the
2022 OHCHR/United Nations edition (HR/PUB/20/2); whether its chapter and paragraph
numbering matches the December 2020 release has not been verified. Confirm the
references in the copy applicable to an investigation. This is not a substitute
for consulting the Protocol's full guidance.

| PROBE field or export content | Related Protocol topic | Mapping and gaps |
|---|---|---|
| `evidence.checkedAt`, `method`, `statusCode` | Ch. VI.C, collection documentation; Annex IV, collection template | These fields preserve a check time, method and available HTTP status. They do not record the collector, complete collection environment, all tools/services, or a full record of the page as collected. |
| `evidence.bodyHash` | Ch. VI.D, preservation | A body hash is a limited integrity reference: PROBE hashes only the first 2048 characters. It is not a hash of the complete response, a preserved original, or a chain-of-custody record. |
| `evidence.evidenceHash`, `classifierVersion`, `catalogueHash` | Ch. VI.D, preservation and integrity | The evidence hash identifies a defined set of normalized decision inputs; version and catalogue hashes identify relevant software/catalogue context. These hashes do not authenticate a source, page, operator, or full response and do not establish completeness or truth. |
| `provenance.source.sourceId`, `name`, `url`, `host` | Ch. VI.C, collection documentation; Ch. VI.E, source evaluation | These fields describe the catalogue source associated with a result. They do not identify who controlled an account or establish source credibility, independence, attribution, or authenticity. |
| `provenance.handle`, `observedAt`, `captureId`, `caseId` | Ch. VI.C and Annex IV, collection context | The record can retain a queried handle, observation time, and browser-local correlation IDs. It does not record a named collector or provide the Protocol's broader collection record; the local IDs are not investigator identity or custody evidence. |
| `provenance.decision.status`, `confidence`, `reasonCodes` and exported result status/reasons | Ch. VI.E, evaluation and verification; Ch. VII, reporting | These preserve PROBE's per-source classification and deciding reason codes. They are not an assessment of source credibility, corroboration, completeness, or legal findings. Status confidence is not confidence in account control or identity. |
| Case-bundle `pins`, `captures`, `notesText`, and informational `notes` | Ch. VI.D, preservation; Ch. VII, reporting | The browser-local bundle is a bounded, allowlisted case snapshot. It intentionally omits screenshots and full response bodies and is not an archival package, original/working-copy system, secure evidence store, or chain of custody. Its page-at-check-time wording does not prove that the page was complete or that the account controller was known. |
| CSV, scan JSON, case Markdown and case-bundle export notes | Ch. VII, reporting | The exports state that they record what a page showed at check time, not who controlled the account. This is a useful limitation statement, but it does not supply a full methodology, source evaluation, corroboration record, investigator narrative, or an account of every omission. |
| Local handling markings and redaction | Ch. II.B, privacy and data minimization; Ch. VII, reporting | Browser-local handling labels and redacted exports support bounded sharing choices. They are not encryption or a case-specific risk assessment, and free text may still contain sensitive information. |

## Gaps and limits

- PROBE's evidence envelope is decision metadata, not a preserved copy of the
  page or response. A timestamp and hash cannot establish that the source
  content was authentic, complete, or unchanged before collection.
- Case exports do not implement a collection log, documented chain of custody,
  archival preservation, independent verification, source corroboration, or
  investigator review required by a particular investigation.
- A `not_found`, `unknown`, or `blocked` status and its reason codes describe
  the software's result for that source at check time. They do not prove that an
  account does not exist, that access was complete, or that a person controls
  any account.
- The export statement is a scope limitation, not a substitute for documenting
  the source, collection process, verification steps, safety decisions, and
  known gaps in the case record.

## References

- Office of the United Nations High Commissioner for Human Rights and Human
  Rights Center, UC Berkeley School of Law, *Berkeley Protocol on Digital Open
  Source Investigations* (December 2020), [OHCHR publication
  page](https://www.ohchr.org/en/publications/policy-and-methodological-publications/berkeley-protocol-digital-open-source).
- Edition used to check numbered chapter labels: United Nations, *Berkeley
  Protocol on Digital Open Source Investigations* (2022), HR/PUB/20/2, ISBN
  978-92-1-154233-2, [OHCHR PDF](https://www.ohchr.org/sites/default/files/2024-01/OHCHR_BerkeleyProtocol.pdf).
- The relevant topics are Ch. II.B (privacy and data minimization), Ch. VI.B
  (preliminary assessment), Ch. VI.C (collection documentation), Ch. VI.D
  (preservation), Ch. VI.E (evaluation and verification), Ch. VII (reporting),
  and Annex IV (collection template).
- See also [PROBE evidence schema v2](evidence-schema.md) and [local case bundle
  v1](case-bundle.md) for the actual fields, allowlists, and limitations
  described here.
