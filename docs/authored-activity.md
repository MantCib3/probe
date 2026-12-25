# Authored-activity clues

The authored-activity adapter is available only when `PROBE_STAGING=1`. The
case workspace reveals its controls only when `/api/public-config` reports the
staging flag; the server also returns 404 for the endpoint outside that
environment. It is not part of scans: an analyst must select a pinned,
`found` Discourse or Reddit profile and explicitly request one activity page.

The adapter resolves the profile against a Discourse URL template in the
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

Indexed Instagram/X and public-archive retrieval are not yet connected. The
existing general search snippets cannot reliably establish public authorship;
they are not relabelled as authored activity.
