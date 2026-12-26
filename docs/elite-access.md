# Staging elite access

Elite access is a staging-only application gate for exactly these POST lanes:

- `/api/discourse-activity` (authored activity)
- `/api/trace-archive` (archive trace)
- `/api/recursive-expansion` (recursive expansion)

Production, paid routes, ordinary scans and verdicts are unchanged. Indexed clues that appear inside an ordinary scan are not separately gated by this feature. An approved application must still pass the lane's existing Turnstile, request-limit, suppression, robots and source-policy checks. A gate denial or audit-storage failure never starts the protected lane.

## Application and identity data

The application form accepts a name, organisation, purpose/use case, and the required acknowledgement of the prohibited uses shown in the form. It has no email field. A successful application returns a 32-byte random URL-safe applicant token once. The server stores only its SHA-256 hash; the browser keeps the token in `sessionStorage` for that tab and sends it in `x-probe-elite-token`. Do not put it in a URL, shared device, or persistent browser storage.

The `probe_elite.applications` table stores:

- application UUID, applicant name, organisation and purpose;
- acknowledgement boolean;
- SHA-256 applicant-token hash;
- state (`applied`, `approved`, `refused`, `revoked`) and creation/update timestamps.

It does not store the submitted Turnstile token. The state machine permits `applied → approved` or `applied → refused`, and `approved → revoked`. Refused and revoked are terminal; another application creates a new application and token. There is no automatic expiration or deletion in this slice.

## Audit records and limits

Every attempt to enter one of the three lanes is audited, including unknown, pending, refused and revoked tokens, malformed requests, and denials by existing rate, Turnstile, suppression or capacity checks. An audit append must succeed before a lane can run. Unknown token attempts have a null applicant UUID. Records contain sequence, UTC timestamp, applicant UUID, lane, allowed/denied outcome, a reason code, normalized numeric caps, previous hash and record hash. A target handle is never stored in an audit record: when valid, only an HMAC-SHA-256 of its lowercase form keyed by `STAGING_PROBE_KEY` is recorded. Arbitrary caller-supplied caps objects are not persisted; recursive limits are parsed into the existing effective numeric defaults/bounds, and other lane caps are fixed allowlisted numbers.

Audit rows are append-only in the database and are never deleted by refusing or revoking an application. They are retained until an operator explicitly purges them; there is no cleanup job in this slice. Production retention is undecided.

The hash chain detects edits, gaps and reorderings when verified from sequence 1. It is tamper-evident, not an absolute tamper-proof log: a party able to maliciously rewrite the entire chain can recompute hashes, and a deleted suffix cannot be proven absent unless the latest head was anchored in a separate trusted checkpoint. No external checkpoint is implemented here. Database triggers reject ordinary audit-row updates, deletes and truncation, but a database owner can alter/drop triggers or otherwise bypass them.

Applicant-token holders can view only their own application status and audit records. Operator application listings contain the submitted identification fields so an operator can identify and inspect applicants before deciding. Operator approve/refuse/revoke and full audit export use the existing staging-probe Authorization convention with `STAGING_PROBE_KEY`; the key is compared in constant time and must be at least 32 bytes. Operator actions and successful audit exports are themselves audited.

## Staging operator procedure

1. Configure `PROBE_STAGING=1`, the staging service identity (`RENDER_SERVICE_NAME=probe-staging` or `PROBE_SERVICE_NAME=probe-staging` in production), `STAGING_PROBE_KEY` (at least 32 bytes), and the staging `DATABASE_URL`.
2. With paid execution disabled, apply migration 016 to the **staging database only** using the existing guarded `npm run billing:migrate` procedure. Do not apply it to a live/production database. Elite routes fail closed if the database, migration or operator key is unavailable.
3. Inspect the applicant queue with `GET /api/elite/operator/applications` and `Authorization: Bearer "$STAGING_PROBE_KEY"`. The response omits token hashes and includes the applicant name, organisation, purpose, acknowledgement, state and timestamps.
4. Decide against the submitted use case. Send `POST /api/elite/operator/applications/{application-uuid}/approve` or `/refuse`; an approved application may later be revoked with `/revoke`. Refusal and revocation are terminal for that token. Do not copy applicant tokens into operator notes.
5. Verify the complete chain and export JSON with `GET /api/elite/operator/audit-export` and the same operator header. The export includes its own audit event. It returns an error rather than partial output if a sequence, previous hash, canonical field type or hash fails validation.
6. Applicant status and personal audit endpoints are `GET /api/elite/status` and `GET /api/elite/audit`, with the applicant token in `x-probe-elite-token`.

The application surface is shown only when staging identity, database URL and a valid staging operator key are configured. The migration must still exist in Postgres before applications, approvals or lane requests can use durable storage.
