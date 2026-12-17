# Tier-1 source signal disposition

This disposition uses catalogue evidence only. No live probe was run for this PR.

| Source | Disposition |
| --- | --- |
| Carrd | Copied the absence message and 200/404 statuses from the existing `carrd.co` catalogue entry. Both entries remain active; duplicate consolidation is a separate operator decision. |
| Mastodon | Copied the plain absence message and 200/404 statuses from `Mastodon-rigcz.club`; other Mastodon entries contain the encoded wording. The existing profile URL remains unchanged. |
| Goodreads | Its existing `redirectIdentityMarker` is now recognized by the audit as a signal; the catalogue entry is unchanged. |
| Exercism | No catalogue-derived signal. |
| Freelancer | No catalogue-derived signal. |
| Packagist | No catalogue-derived signal. |
| WordPress.org | No catalogue-derived signal for `profiles.wordpress.org`; the forums marker applies to a different endpoint. |
| YouTube | No catalogue-derived signal; `skipBodyCheck` is not a signal. |

For each of Exercism, Freelancer, Packagist, WordPress.org, and YouTube, the next step is an operator-approved live found/not-found body diff before any marker, demotion, or abstention.
