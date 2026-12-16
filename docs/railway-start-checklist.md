# Railway start checklist — 13 Dec 2026 (supersedes the 10 Dec runbook)

The 10 Dec runbook (`probe-railway-migration-runbook.md`) is stale and
must NOT be followed as written. It told you to deploy `staging`,
enable the engine wave (`PROBE_ENGINE_EGRESS_ENABLED=1`), seed the
robots cache and expect 318 sources. All of that has changed:

- Production is now `main` at `3e943c0`, live at 425 active sources
  (staging merged to main 13 Dec, 243 commits, plus PRs #74/#75).
- The engine long tail is paid/subscription-only and gated off.
  Do not enable engine egress on Railway.
- Paid stays disabled. No `PAID_*` flag goes to `1`, and no Stripe or
  Zyte secret goes onto the production service.
- The reason to move now is CPU: Render Free's 0.1 CPU saturates on
  425-source read-to-completion scans (the freeze / 46-error John run,
  13 Dec). Railway Hobby (~$5 floor, usage above) is the fix.
  **Mismatch flagged for the operator:** the operator told Muse on
  13 Dec that Render production is Standard ($25/month). Which plan is
  current must be confirmed before relying on the CPU rationale or the
  saving estimate; this checklist does not silently pick one.

This checklist does not authorise Railway signup, spend, DNS or
deploy. Each of those needs a separate explicit go-ahead from the
operator.

## CI-green precondition

Do not begin Railway setup until the full offline test suite and
post-deploy verification are green for the exact commits selected for
the move. Pins at preparation: `main` `3e943c0`, `staging` `7b26fb1`.
Re-pin and record the exact SHAs after the preparatory PRs merge.
PR #84 (CI fix, head `89e88c9` at preparation) carries the census
root-cause fix and the restored custom-domain post-deploy check;
its CI was green (test, browser, postgres) in both runs on that head.
Zero live probes as part of this preparation.

## Order of operations

1. **Done already:** PR #74 (engine toggle) and #75 (freeze fix) are
   live on main `3e943c0`; the operator's John re-run completed with
   50 blocked / 25 error. That 25-error / CPU headroom question is
   what Railway is meant to improve — it is the comparison baseline.
2. **Create the Railway project from GitHub**, deploy branch `main`
   (not staging). Region: Singapore (closest to Brisbane).
3. **Build/start:** build `npm ci --omit=dev`, start `node server.js`.
   No ledger-init start command, no volume needed for the free
   checker — those were engine-wave requirements. Add a volume only
   if a later paid/engine step needs one.
4. **Environment (names only — copy values from Render production,
   never guess, never commit values):**

   Verified Render production keys, 14 Dec 2026: `CF_EMAIL_*` (4),
   `GITHUB_TOKEN`, `NODE_ENV`, `NODE_VERSION`, `RESEND_*` (3),
   `TRUST_PROXY`, `TURNSTILE_*` (3). The original checklist step
   omitted `CF_EMAIL_*` and `GITHUB_TOKEN`; both are included here as
   copy-from-Render, names only. `GITHUB_TOKEN` is referenced in code
   as the bearer credential for the GitHub source's API check
   (`sites.json` credential env, host `api.github.com`). No
   `CF_EMAIL_*` reference exists in the codebase, so its purpose is
   not stated here — copy the keys as-is and confirm purpose with the
   operator rather than dropping them.

   - Set: `NODE_ENV=production`, `TRUST_PROXY=1` (see verification
     step below), `NODE_VERSION=24.11.1`, `TURNSTILE_SECRET`,
     `TURNSTILE_SITEKEY`, `TURNSTILE_HOSTNAMES`, `RESEND_API_KEY`,
     `RESEND_FROM`, `RESEND_TO`, `GITHUB_TOKEN`, `CF_EMAIL_*` (4 keys,
     exact names from Render).
   - `TURNSTILE_HOSTNAMES`: production domains
     (`usernameprobe.com,www.usernameprobe.com`) plus the Railway
     domain while testing, or validation will reject on the test URL
     (same trap as staging on 13 Dec). Use the actual Railway
     hostname, not a guessed value.
   - `TRUST_PROXY` verification: before relying on per-IP limits or
     the Turnstile remote IP, confirm against Railway's proxy chain
     that the rightmost `X-Forwarded-For` value is the IP appended by
     Railway's trusted proxy. The application uses that rightmost
     value when `TRUST_PROXY=1`.
   - Suppression: no `SUPPRESSION_HMAC_KEY`, `SUPPRESSION_HASHES` or
     `SUPPRESSION_FILE` is set in production. Verified in code
     (`lib/suppression.js`): with those absent, suppression is
     unconfigured/off, it logs `[suppression] off`, and
     `isSuppressed()` returns `false`. Suppression is therefore not
     file-backed in production today; Railway needs no volume for it.
     Do not set suppression variables without operator instruction.
   - Do NOT set: any `PAID_*`, `STRIPE_*`, `ZYTE_*`, `DATABASE_URL`,
     `PROBE_STAGING`, `STAGING_PROBE_KEY`, `LAB_VIEW_PASSWORD`,
     `PROBE_ENGINE_EGRESS_ENABLED`. Paid enabling is a separate,
     later decision after Briefs E–H. Without `DATABASE_URL`, the
     scheduled billing scrub remains off.
   - Railway injects `PORT`; do not set it.
5. **Verify on the Railway domain before DNS:** `/version.json` shows
   the main tip and `active: 425`; hero says 425; engine toggle and
   paid panel not visible; a Turnstile-validated scan completes
   without freezing (this is the whole point — compare against the
   25-error Render run at `3e943c0`); Research tools pivots behave.
6. **Cost guard:** hard usage limit $10, 75%/90% alerts on (from the
   old runbook, still right).
7. **DNS cutover last**, after step 5 passes. Keep Render production
   and staging untouched until Railway is proven: 14 days including a
   restore test and a rollback test (Phase 1 decision, 13 Dec).
   Staging stays on Render either way.

## Not part of tonight

- Paid enabling (Briefs E–H, Stripe test E2E, Radar, gate) — separate.
- Engine wave / subscriptions — cut from the release round.
- Making the repo private — only after the manual-dispatch/dashboard
  redesign is proven; dispatch dry-proof is now unblocked since the
  workflows are on main.
- Tonight 20:04 AEST nightly green proof — unaffected by Railway,
  runs on GitHub Actions. (The checklist as supplied said checked
  22:30; the check actually set is 23:30 AEST.)
