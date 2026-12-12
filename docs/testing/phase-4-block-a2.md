# Phase 4 Block A2: robots retrieval

The off-by-default `node scripts/engine-robots-refresh.js` job refreshes robots
policies for enabled, admitted engine instances only. It requires the engine
egress flag, persistent absolute ledger and cache paths, and a positive daily
attempt cap. With the current disabled templates and empty registry, it has no
targets and sends no requests.

The transport is HTTPS-only, uses the `PROBE` user-agent, pins DNS resolution
through the existing `publicLookup` guard with `agent: false`, and rejects
private/non-routable destinations before connecting. It reads no more than
512 KiB, allows at most five redirects, disables automatic redirects, and
re-checks the destination origin's robots policy before following a redirect.
Missing policy (`404` or `410`) allows paths; this follows RFC 9309's
unavailable-status treatment. Authentication failures, server errors,
unreachable hosts, malformed redirects, denied redirect targets, and invalid
policies fail closed.

Every HTTP request and local rejection is recorded before an attempt is made.
The ledger stores only a SHA-256 host key, not hostnames. A one-time retry is
limited to recognized network errors. The ledger enforces 100 attempts per
instance and per canonical hostname in a rolling 30-day window, plus configured
daily caps and one-second spacing. The cache uses origin-bound policies, a
24-hour maximum expiry, a lock during refresh, and atomic replacement after
the requested refresh set succeeds.

Unit tests use injected responses; no live request was made for this work.
Cache refresh scheduling is wired by the Phase 4 A3 lab scheduler.
