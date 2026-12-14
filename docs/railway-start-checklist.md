# Railway start checklist - preparation record

This records environment and verification prerequisites only. It does not authorize a Railway deployment, spend, or DNS change.

For this preparation, the pinned baselines are production `main` at `3e943c0` and `staging` at `7b26fb1`.

## CI precondition

Do not begin Railway setup until the full offline test suite and post-deploy verification are green for the exact commits selected for the move. Re-pin and record those SHAs after the PRs merge. Do not run live source probes as part of this preparation.

## Environment inventory

The following production environment-variable keys were verified against Render on 14 Dec 2026. Copy exact key names and values from Render; never guess values or put secrets in this repository. The grouped entries below are families and counts, not literal variable names:

- `CF_EMAIL_*` (4 keys)
- `GITHUB_TOKEN`
- `NODE_ENV`
- `NODE_VERSION`
- `RESEND_API_KEY`
- `RESEND_FROM`
- `RESEND_TO`
- `TRUST_PROXY`
- `TURNSTILE_SECRET`
- `TURNSTILE_SITEKEY`
- `TURNSTILE_HOSTNAMES`

The production Render service has no `SUPPRESSION_HMAC_KEY`, `SUPPRESSION_HASHES`, or `SUPPRESSION_FILE`. With those variables absent, the application initializes suppression as unconfigured/off and `isSuppressed()` returns `false`; do not add suppression variables or a volume without operator instruction.

Do not add `PAID_*`, `STRIPE_*`, `ZYTE_*`, `DATABASE_URL`, `PROBE_STAGING`, `STAGING_PROBE_KEY`, `LAB_VIEW_PASSWORD`, or `PROBE_ENGINE_EGRESS_ENABLED`. Without `DATABASE_URL`, the scheduled billing scrub remains off. Engine robots refresh remains off unless `PROBE_ENGINE_EGRESS_ENABLED=1`; keep it unset.

Railway supplies `PORT`; do not set it manually. Before setting `TRUST_PROXY=1`, verify Railway's proxy chain and confirm that the right-most `X-Forwarded-For` value is the IP appended by Railway's trusted proxy. The application uses that right-most value for IP-based limits and Turnstile remote-IP verification when this flag is enabled.

When testing on the Railway hostname, include that hostname in the Turnstile hostname allowlist alongside the production hostnames; otherwise hostname validation can reject the test token. Use the actual Railway hostname, not a guessed value.

No Railway project, deployment, paid feature, live source probe, or DNS change is part of this preparation.
