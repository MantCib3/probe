# Authored-activity clues

The authored-activity adapter is available only when `PROBE_STAGING=1`. The
case workspace reveals its controls only when `/api/public-config` reports the
staging flag; the server also returns 404 for the endpoint outside that
environment. It is not part of scans: an analyst must select a pinned Found
profile or paste a direct profile URL for a supported source and explicitly
request one activity page. User-added URLs are labelled as not scan-verified
and retain that provenance in browser storage and case bundles. Supported
direct profiles include catalogued Discourse forums, Reddit, Hacker News,
GitHub and numeric Stack Overflow profiles.

The Discourse adapter resolves the profile against a URL template in the
catalogue; callers cannot choose a host or endpoint. It fetches the public
profile JSON and one `user_actions.json` page (`filter=4,5`, limit 20), with no
pagination, cookies, credentials, post-body fetch, or redirect following.
Each clue requires the exact public profile username and stable account ID,
action type `NEW_TOPIC`/`REPLY`, matching post-author name and ID, a usable
timestamp, and a constructed same-origin topic permalink. Actions with a
different actor, deleted/hidden/archived state, or incomplete attribution are
omitted. A robots policy is required (404/410 means no policy file); other
unavailable, malformed, or disallowing responses fail closed.
At most two requests per host are made per user action, including a robots
fetch. When a policy is not cached, the adapter stops after caching it and the
route continues once under that policy, so one click and one security check are
enough (at most two adapter calls, each with its own request budget).

Discourse limits are 20 returned actions per request, 10 clues per page, 280 excerpt
characters, 160 context characters, 192 KiB JSON, 512 KiB robots content,
5 seconds per HTTP request, and 12 outbound requests per exact host per hour
per server worker (including robots fetches). The shared auxiliary limiter
also applies (10 requests per client IP per hour), and each call requires a
Turnstile `aux` token. Suppression is checked before, during, and after the
fetch; the profile-capture sensitive-host denylist is reused.

Every item is labelled `first-party` and is an `activity_trace` clue with Tier B, extracted epistemic state,
provenance, permalink, timestamp, bounded excerpt/context, and
`verdictContribution: none`. The action endpoint does not expose a total in
its public response, so coverage is labelled “Public/indexed only, never all”
with denominator `unknown`. No timing inference, score, identity assertion,
verdict change, or server-side result storage is included. The sanitized observation is saved only with the browser-local pin
and included in case bundle export/import.

The Reddit adapter checks the public account ID and username against each
item's author ID and username and fetches one public overview page, up to 25
posts and comments, with a 512 KiB JSON limit. The endpoint does not provide a complete total, so its
denominator is also unknown. It uses the same two-request per action policy
and 12-request per host per worker-hour cap. Reddit responses may be blocked
or unavailable; the adapter never attempts to bypass access controls.

Hacker News uses its public Firebase user and item endpoints. It verifies the
exact account ID, then inspects at most the 10 most recent submitted items,
five at a time: 11 requests per action and 120 per API host per worker-hour.
It stops asking after the first failed batch and keeps items already verified;
if nothing answered, the lookup is reported as unavailable, not empty. Deleted,
dead, mismatched and unsupported items are omitted. This is not a complete
history.

GitHub checks the public user ID and login against the actor and author on one
page of public events. Only attributable public issue, pull request, review
and comment events with a supported permalink are included. One page of 100
events (1 MiB limit) is read because most events are pushes, and at most 25
authored items are returned. GitHub no longer includes pull request titles,
authors or web links in this feed, so pull request links are rebuilt from the
strictly matched API URL and the verified event actor. This is not a complete
activity history. Both adapters enforce the same robots, host-rate,
response-size, timeout and suppression checks as the existing lane.

Every failure returns the same plain message: the site may be blocking or
limiting requests, or the profile cannot be looked up, and neither means the
account has no posts. The exact cause is never given, because a site-specific
reason would reveal by its absence which accounts are suppressed. Internal
codes are not returned.

For a pinned Found or user-added X or Instagram profile, a separate staging-only action
requests one configured Brave or Exa index page and reuses indexed clue
provenance. Only snippets explicitly naming the handle and attributing the
result to it are retained. They are labelled indexed, incomplete, Tier B and
unscored, not first-party activity or proof of authorship. The action checks
suppression, uses the shared auxiliary security check and rate
limit, and fails unavailable rather than treating a blocked index as empty.
The indexed action also requires the staging deployment identity when running
in production mode. Returned clues can be selected before saving to the pin;
unselected results are not saved. The existing multi-platform dork search
remains separate.

The Stack Exchange adapter accepts a captured numeric Stack Overflow profile
or the exact catalogued display-name search. Name search must return one exact
match on a complete first page; ambiguous or incomplete searches are unknown.
It uses the public keyless API and checks the owner ID on each item. It scans
one page each of up to 25 posts and 25 comments and shows at most 25 clues,
with dates, permalinks and public scores when available. Coverage includes
users attempted/matched, items scanned/shown/truncated, and keyless quota and
backoff state. The total activity denominator is unknown. A cold robots policy
check is separate from the three API requests; requests are bounded and
backoff and exhausted quota stop further requests. Failures including
suppression and ambiguity share an unknown response with unknown counts to
avoid revealing suppression. This adapter has fixture coverage only.

Credential-free, attributable YouTube, Disqus and WordPress activity
retrieval has not been verified. This is not proof that those platforms have
no public activity. The GitHub adapter was checked against live public accounts
on 29 December 2026. Hacker News, Reddit and Discourse could not be reached from
the development environment and still need a live check on staging.
