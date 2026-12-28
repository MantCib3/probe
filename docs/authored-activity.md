# Authored-activity clues

The authored-activity adapter is available only when `PROBE_STAGING=1`. The
case workspace reveals its controls only when `/api/public-config` reports the
staging flag; the server also returns 404 for the endpoint outside that
environment. It is not part of scans: an analyst must select a pinned,
`found` Discourse, Reddit, Hacker News or GitHub profile and explicitly request
one activity page.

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
fetch. When a policy is not cached, the first action checks it and asks the
analyst to request activity again; the next action fetches the two JSON pages.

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

Hacker News uses its public Firebase user and item endpoints. To stay within
the two-request budget, it verifies the exact account ID and inspects at most
the first submitted item; deleted, dead, mismatched and unsupported items are
omitted. This is not a complete history.

GitHub checks the public user ID and login against the actor and author on one
page of public events. Only attributable public issue, pull request, review
and comment events with a supported permalink are included. The page is capped
at 25 events and is not a complete activity history. Both adapters enforce the
same robots, host-rate, response-size, timeout and suppression checks as the
existing lane; an uncached policy requires a separate explicit request.

For a pinned Found X or Instagram profile, a separate staging-only action
requests one Bing index page and reuses the dork lane's indexed clue
provenance. Only snippets explicitly naming the handle and attributing the
result to it are retained. They are labelled indexed, incomplete, Tier B and
unscored, not first-party activity or proof of authorship. The action checks
robots and suppression, uses the shared auxiliary security check and rate
limit, and fails unavailable rather than treating a blocked index as empty.
The indexed action also requires the staging deployment identity when running
in production mode. The existing multi-platform dork search remains separate.

Other requested platforms remain unavailable in this lane: the catalogued
Stack Overflow lookup is a display-name search rather than a unique Found
account; credential-free, attributable YouTube, Disqus and WordPress activity
retrieval has not been verified. This is not proof that those platforms have
no public activity. Live API and robots reachability could not be verified
from this environment; upstream blocks and policy failures remain unavailable.
