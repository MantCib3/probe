# Tier-1 source signal disposition

Carrd, Mastodon, and Goodreads use catalogue evidence. The remaining entries below
include operator-provided live evidence from 17 Dec 2026: public GETs with a
256 KiB cap and robots checked first. No additional live probes were run.

| Source | Disposition |
| --- | --- |
| Carrd | Copied the absence message and 200/404 statuses from the existing `carrd.co` catalogue entry. Both entries remain active; duplicate consolidation is a separate operator decision. |
| Mastodon | Copied the plain absence message and 200/404 statuses from `Mastodon-rigcz.club`; other Mastodon entries contain the encoded wording. The existing profile URL remains unchanged. |
| Goodreads | Its existing `redirectIdentityMarker` is now recognized by the audit as a signal; the catalogue entry is unchanged. |
| Exercism | Robots.txt fetch returned 403 and `can_fetch` was false for `/profiles/`; not probed. No absence signal was established. Demoted to manual-only by operator decision pending a verified marker via a permitted route. |
| Freelancer | Found `/u/freelancer` returned 200; a not-found profile returned 404. Pinned `notFoundStatus: 404`; `expectedStatus: 200` remains. |
| Packagist | Found `/users/seldaek/` returned 200 (redirect to Seldaek); a not-found profile returned 404. Pinned `notFoundStatus: 404`. |
| WordPress.org | Found `/matt/` returned 200; a not-found profile returned 404 with title `Page not found \| WordPress.org`. Pinned `notFoundStatus: 404`. The forums marker applies to a different endpoint. |
| YouTube | Found `@YouTube` returned 200; a random not-found handle returned 404 with title `404 Not Found`. Pinned `notFoundStatus: 404`; `skipBodyCheck` remains. |

The audit now has no Tier-1 sources (Tier 1: 0, Tier 2: 36, Tier 3: 146;
previously 1, 36, and 146 respectively). It counts 425 active sources:
375 automatic and 50 manual, previously 376 automatic and 49 manual.
At the time this disposition was written, published source counts still
reflected the prior split; updating them was outside this disposition's scope.
