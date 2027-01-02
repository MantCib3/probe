# Enrichment cards

Enrichment is available only for found results and contains observed/extracted
clues from a hinted body captured by the scan or from the explicitly labelled
staging follow-ups below. It does not perform generic extraction or expand
arbitrary APIs or oEmbed. Clues do not contribute to or change
the verdict, status confidence, reason codes, or evidence. Status confidence
is confidence in one source's status only; it does not show that accounts
belong to the same person.

Keybase's single user-lookup request asks for `basics,proofs_summary`.
Keybase's [lookup API documentation](https://keybase.io/docs/api/1.0/call/user/lookup)
lists `proofs_summary` as a selectable `fields` value and documents `null`
entries for usernames not found. The captured proof summary is limited to 12
deduplicated public type/service, nametag, and safe HTTPS URL triples from the
already-fetched response. The shared profile-field registry now contains 28
fields. These proofs are public claims listed by Keybase, captured
as clues only—not independently verified by PROBE, and not evidence that
accounts belong to the same person. No proof or service URL is fetched, and
nametags are never automatically scanned.

### Staging scan follow-ups

The `probe-staging` service with `PROBE_STAGING=1` enables missing fields from
all 49 `followUp` mappings in `metadata-hints.json`, after a found,
non-browser-resolved result. Existing fields are not overwritten. These fields
are unscored clues; they never create or change verdicts. The allowlist is
mapping-driven and each source and field has an opt-out. GitHub and Lichess
continue to use their existing in-scan data and are not fetched again.

Verification labels are per field. `verified-identity` means the configured
account-object identity key or page identity selector matched; otherwise the
label is `unverified-identity`. Visibility is `unverified-visibility` unless a
source explicitly marks a field public. Gravatar `contactEmail` is captured
only when the matching public profile explicitly marks that email public;
unmarked/private addresses are omitted. Gravatar identity is matched by its
configured `preferredUsername`. Mastodon responses must identify the local
requested account (`acct` matches the requested username); remote accounts are
rejected. Account-object endpoints must return JSON and page-rule endpoints
must return HTML. Returned content without a verified visibility signal
remains labelled rather than silently treated as verified public data.

Every mapped follow-up source is enabled; the exact per-source field inventory
and labels are generated from the committed mappings:

| Source | Collected fields and verification labels |
| --- | --- |
| Arduino (Forum) | picture (unverified-identity, unverified-visibility) |
| Bunpro | picture (verified-identity, unverified-visibility) |
| cfx.re | picture (unverified-identity, unverified-visibility) |
| Dev.to | location, joined, accountId, name, bio, picture, links, twitterUsername, githubUsername (verified-identity, unverified-visibility) |
| Discourse | picture (unverified-identity, unverified-visibility) |
| Docker Hub | picture, name, location, links, joined, accountId (verified-identity, unverified-visibility) |
| Dribbble | bio, location, joined, followers, following (verified-identity, unverified-visibility) |
| Duolingo | name (unverified-identity, unverified-visibility) |
| Fandom | posts (verified-identity, unverified-visibility) |
| Freelancer | name, bio, location, joined, accountId (unverified-identity, unverified-visibility) |
| Gettr | picture, bio, joined, followers (unverified-identity, unverified-visibility) |
| Gitee | name, picture, bio, followers, joined, links (verified-identity, unverified-visibility) |
| GitLab | bio, location, joined, links (verified-identity, unverified-visibility) |
| Gravatar | contactEmail (verified-identity, verified-public); picture, name, bio, location, links, accountId (verified-identity, unverified-visibility) |
| HuggingFace | picture, name, bio, joined, followers, following, accountId (verified-identity, unverified-visibility) |
| JSFiddle | name, location, links (verified-identity, unverified-visibility) |
| Keybase | picture, name, bio, location, accountId (verified-identity, unverified-visibility) |
| Kick | picture, bio, followers (verified-identity, unverified-visibility) |
| Linktree | bio, links (unverified-identity, unverified-visibility) |
| Mixcloud | picture (unverified-identity, unverified-visibility) |
| Opencollective | name, bio (unverified-identity, unverified-visibility) |
| Patreon | picture, name, bio (verified-identity, unverified-visibility) |
| Paypal | picture, name, bio (verified-identity, unverified-visibility) |
| Pravda.me | picture, name, bio, links, joined, followers, following, posts, accountId, lastActive (verified-identity, unverified-visibility) |
| Privacy Guides | picture, bio (unverified-identity, unverified-visibility) |
| Rarible | name, bio (unverified-identity, unverified-visibility) |
| Roblox | picture, bio, accountId (verified-identity, unverified-visibility) |
| RubyGems.org | picture, links, posts (verified-identity, unverified-visibility) |
| ScoutWiki | joined, posts, accountId (verified-identity, unverified-visibility) |
| slides | links (verified-identity, unverified-visibility) |
| SoundCloud | picture, name, bio, location, joined, followers, following, posts, verified, accountId (verified-identity, unverified-visibility) |
| Speedrun.com | picture, accountId (unverified-identity, unverified-visibility) |
| Steam | picture, name, bio, location, accountId (verified-identity, unverified-visibility) |
| StreamLabs | picture (unverified-identity, unverified-visibility) |
| Substack | picture, name, bio, joined, accountId (verified-identity, unverified-visibility) |
| WordPress.com (Public) | picture (unverified-identity, unverified-visibility) |
| YouNow | bio, followers, following, posts, joined, links, accountId (verified-identity, unverified-visibility) |
| Mastodon | bio, followers, following, posts, joined, lastActive, accountId, mastodonFields (verified-identity, unverified-visibility) |
| Pronouns.Page | picture, name, bio, links, accountId (verified-identity, unverified-visibility) |
| LiveJournal | picture, name, bio, location, joined, lastActive, posts, accountId (verified-identity, unverified-visibility) |
| Dailymotion | picture, name, bio, links, joined, followers, following, posts, verified, accountId (verified-identity, unverified-visibility) |
| Disqus | picture, name, bio, location, links, joined, followers, following, posts, accountId (verified-identity, unverified-visibility) |
| Wikipedia | joined, posts (verified-identity, unverified-visibility) |
| BoardGameGeek | picture, location, joined, accountId (verified-identity, unverified-visibility) |
| Scratch | picture, bio, location, joined, accountId (verified-identity, unverified-visibility) |
| Naver | picture, name, bio (verified-identity, unverified-visibility) |
| Meta-Wiki (Wikimedia) | joined, posts, accountId (verified-identity, unverified-visibility) |
| shopify | name, bio, location, accountId (unverified-identity, unverified-visibility) |
| Wishlistr | picture, name, bio, location, links, followers, following (verified-identity, unverified-visibility) |

The collector makes at most 49 requests per scan and two requests per host per
scan (redirects count against both), accepts at most 64 KiB per response, and
times out after five seconds. Requests are HTTPS-only, DNS-guarded, restricted
to the configured endpoint's exact origin across redirects, and use a shared
per-process host limiter (one active request per host, 250 ms spacing). There
is no cross-process coordination. A scan cancelled by the client aborts its
follow-up. Sensitive-host profile capture remains suppressed for
`forum.breastcancernow.org` and `www.sextfun.com`.

Operators can disable all scan follow-ups with `PROBE_SCAN_FOLLOW_UPS=0`, a
source with `PROBE_FOLLOW_UP_<SOURCE_KEY>=0`, or a mapped field with
`PROBE_FOLLOW_UP_<SOURCE_KEY>_<FIELD_KEY>=0`. Source and field keys use the
upper-snake-case source name and field name, e.g.
`PROBE_FOLLOW_UP_DEV_TO_GITHUB_USERNAME=0`.

Coverage denominators, fill rates, and wrong-account rates are not reported by
this collector yet. The fetch capacity is enabled in staging while measurement
is developed independently; these labels do not imply passing accuracy rates.

### Investigator-supplied Gravatar

The separate Gravatar panel accepts only an address typed by the investigator.
It trims and lowercases the address and hashes it with SHA-256 in the browser;
the raw address is not sent to PROBE by this panel. The hash is an identifier:
anyone who knows or guesses the address can reproduce it, so this is not
anonymous. The hash is sent in a POST body, not a URL. Neither the address nor
hash is saved, logged by the application, pinned, or exported. Results stay in
the browser until cleared or the page is closed; the panel is not connected to
case pins or exports.

The proxy requests only the unauthenticated profile and avatar. It exposes
display name, Gravatar profile URL, avatar alt text, location, description,
job title, company, pronunciation, pronouns, and up to four visible verified
accounts (type, label, and safe URL). Other fields are discarded, and no
returned links or icons are fetched. Profile lookup resolves only for the
account's primary email: a secondary address may yield an avatar without a
profile. A missing result does not establish that the address is invalid or
unused. All results are unscored clues, not identity or ownership findings.

Gravatar's unauthenticated profile limit of 100 requests per hour is shared
across PROBE users behind the proxy's egress IP. An API key and authenticated
fields are outside this feature. The separate existing email pivots still
receive the raw email when used; the local-hashing guarantee applies only to
this panel. Application logging excludes request bodies and query strings for
this endpoint; external infrastructure logging configuration is separate.

The avatar request is fixed to `gravatar.com`, the canonical host shown in
[Gravatar's AvatarURLCalculator documentation](https://github.com/Automattic/Gravatar-SDK-iOS/blob/f403855fbafb2cc820e3f92bd19ad71cf8148e3c/Sources/Gravatar/Gravatar.docc/5.%20AvatarURLCalculator.md).
The existing auxiliary scheduler limits this route to 20 requests per hour
per client IP and shares weighted global and per-client concurrency caps.

## Account ID inventory

A mapping is not proof of normal-body delivery or that an ID is stable across
handle changes. Unless independently fixture-proven below, mapped sources are
unverified and are not continuity-recheck evidence. Engine sources never produce
profile fields. Suppressed sources produce no profile or ID.

Synthetic normal-body fixtures cover delivery for GitHub, Codeberg, Discourse
(meta.discourse.org), discuss.python.org forum and Lichess. The first four use
account identifiers eligible for continuity rechecks, compared only within the
same source namespace. Lichess `accountId` is derived from the handle, not
stable independently of the handle, and is never used for continuity matching.
Arduino (Forum) and Itch.io also have fixture-proven normal-body delivery, but
their ID stability is unverified here and they are not eligible for matching.
Other sources have no established `accountId` delivery through this path;
the separate Bluesky PLC clue path is described below.

Follow-up-only ID mappings (not collected from their normal HTML bodies):
Mastodon, LiveJournal, Dev.to, Keybase, HuggingFace, Steam, Roblox, SoundCloud,
Disqus, Gravatar, BoardGameGeek, Scratch, Meta-Wiki (Wikimedia), Pravda.me,
Pronouns.Page, ScoutWiki and shopify.

For an already-captured matching JSON body, account-object fallback can also
implicitly map an ID for TikTok, Bitbucket, npm, Hacker News, Keybase,
SourceForge, Last.fm, Wattpad, Zepeto, Codeforces, Bugcrowd, Mixcloud, diigo,
freeCodeCamp, HackAdvisor, Revolut, RuneScape, W3Schools and YesWeHack. This is
not evidence that their normal bodies deliver one; stability is unverified.

The following other active non-Discourse sources have primary ID mappings;
normal-body delivery and stability are not established by the mapping alone:
Instagram, Minds, Plurk, GitLab, CodeWars, Chess.com, Speedrun.com, Kongregate,
Kick, Rumble, Substack, Vimeo, Dailymotion, Imgur, Slashdot,
Freelancer, Linktree, Wikipedia, Slideshare, Goodreads, Instructables,
Duolingo, Docker Hub, AniList, MyAnimeList, Gettr, OpenStreetMap, Truth Social,
Wikidot, YouNow, Trello, LINE, Fandom, Game Jolt, GOG, Habbo.com,
MCUUID (Minecraft), Mod DB, BIGO Live, TETR.IO, Wakatime, HackerRank,
Codecademy, devRant, Monkeytype, RubyGems.org, Discogs, Bandlab,
WordPress.com (Public), Arduino (Project Hub), Cameo, codementor,
Hackaday.io, ifunny, inaturalist, Intigriti, Liberapay, Microsoft Learn,
Mixlr, mssg.me, MyFitnessPal Community, Nifty Gateway, Nightbot, ok.ru,
Opencollective, OpenSource, Origins.Habbo.com, Paypal, Picsart, pixelfed.social,
Poe.com, Poll Everywhere, Pronouny, Rarible, rsi, Sepia Search (PeerTube),
slides, Snipfeed, Statuspage, StreamElements, StreamLabs, Subscribestar,
Tinder, TRAKTRAIN, Venmo, WeTransfer, youpic and Zenn. Some also have deferred
follow-up mappings; those do not cause a follow-up fetch.

Active Discourse JSON endpoints additionally have an identity-matched ID
mapping, but an endpoint or mapping alone does not establish delivery:
Bunpro, cfx.re, Privacy Guides, discuss.ai.google.dev forum,
community.doctolib.fr forum, forums.unrealengine.com forum, forum.trae.cn forum,
community.openai.com forum, www.uscardforum.com forum, forum.ewelink.cc forum,
discuss.codechef.com forum, forum.bambulab.com forum, community.doctolib.de forum,
community.norton.com forum, forum.leasehackr.com forum, forums.steinberg.net forum,
forum.inderes.com forum, forum.linxea.com forum, forum.choiceofgames.com forum,
forum.intervals.icu forum, community.shopify.com forum, forum.cursor.com forum,
worldguessr.forum forum, community.homey.app forum, krita-artists.org forum,
community.appinventor.mit.edu forum, forum.valuepickr.com forum,
community.simon42.com forum, forumschinese.quectel.com forum, forum.asana.com forum,
forums.eveonline.com forum, discourse.stashapp.cc forum, dastereo.ru forum,
community.smartthings.com forum, blenderartists.org forum, discourse.mcneel.com forum,
community.ankihub.net forum, answers.netlify.com forum, xpeng-fahrer.de forum,
community.wayfarer.scopely.com forum, meta-edge.appinn.com forum,
forum.codingame.com forum, forum.webostv.developer.lge.com forum,
community.victronenergy.com forum, discuss.cachyos.org forum, community.frame.work forum,
talk.zabanshenas.com forum, forum.godotengine.org forum, community.brave.app forum,
discourse.nixos.org forum, forums.talkingpointsmemo.com forum, forums.sketchup.com forum,
club.faxianai.com forum, discourse.threejs.org forum, discuss.rapid7.com forum,
forum.creality.com forum, discourse.ubuntu.com forum, wowlazymacros.com forum,
forum.vmp.ir forum, forums.remodelai.app forum, community.escapecollective.com forum,
forum.uit.edu.vn forum, discuss.huggingface.co forum,
forum.inaturalist.org forum, forums.wyze.com forum, forum.inductiveautomation.com forum,
discuss.kde.org forum, forum.gl-inet.com forum, community.netwrix.com forum,
forum.hacf.fr forum, discussion.fedoraproject.org forum, forum.revopoint3d.com forum,
feuniverse.us forum, devtalk.kakao.com forum, www.epiusers.help forum, bcharts.com.br forum,
forums.gregmat.com forum, devcommunity.amd.com forum, forum.breadtopia.com forum,
forum.mx5oc.co.uk forum, forums.ankiweb.net forum, forumcdn.freemdict.com forum,
community.w2g.tv forum, forum.freemdict.com forum, forums.chaos.com forum,
community.algoriddim.com forum, ask.vrchat.com forum, community.stayforever.de forum,
community.e.foundation forum, forums.jag-lovers.com forum, discourse.llvm.org forum,
forums.pega.com forum, discourse.shapr3d.com forum, forum.casinoworld.com forum,
forums.truenas.com forum, forum.navigraph.com forum, users.rust-lang.org forum,
ziggit.dev forum, forum.playinzoi.com forum and forum.becomealivinggod.com forum.
`forum.breastcancernow.org forum` and `www.sextfun.com forum` are suppressed.

Account ID provenance includes the source namespace, field path, capture time
and stability classification. A browser-local recheck compares eligible IDs
against saved pins from the same namespace; it does not change the verdict or
send a comparison to the server. An equal ID is a clue about the platform
account, not proof of a person. A different ID is a warning, with recycling,
transfer or rename among the possible explanations. A missing, derived or
unverified ID is unknown, not different. Legacy pins without eligible
provenance cannot establish continuity.

## Bluesky PLC clues

For a found Bluesky result, the normal `getProfile` JSON response can contain
the account's DID. When its captured handle matches the requested default
`bsky.social` handle and the DID is a valid `did:plc:`, the scan makes one
public request to `https://plc.directory/<did>/log/audit`. It emits unscored
former-username clues from non-nullified operations, with the DID, audit URL,
operation CIDs when present, and the first-seen and superseding operation
timestamps. The timestamps are directory acceptance times, not proof of
account creation or first use. A former handle may now belong to someone else:
it is a lead, not identity proof, and is never automatically probed. Current
handles are excluded. No DID means no lookup; `did:web:` and other DIDs are
unsupported. A failed, blocked, incomplete, oversized, or malformed lookup
emits no clue and does not establish that no former handles exist.

The [PLC specification](https://github.com/did-method-plc/plc-spec/blob/e0b3b956e33365a78f7db8fe18f0fea519bd3e3d/plc.md#L201-L207)
and [reference server](https://github.com/did-method-plc/did-method-plc/blob/0a286ed74ef605348a18e664691450cf98094e51/packages/server/src/routes.ts#L210-L243)
describe the audit endpoint; the
[reference fixture](https://github.com/did-method-plc/did-method-plc/blob/0a286ed74ef605348a18e664691450cf98094e51/interop_tests/audit_log/valid/log_bskyapp.json)
shows its array of `did`, `operation`, `cid`, `nullified`, and `createdAt`.
The specification duplicates the audit path for the valid-only log; the
reference server implements that log at `/log` and the audit at `/log/audit`.

## Enrichment envelope

The `profile_enrichment` envelope has `schemaVersion`, `kind`,
`verdictContribution: "none"`, `observedAt`, `fetchedAt` (the same
captured-page instant, kept for v1 consumers), `source`, and `fields`. Each
field contains its value and provenance with `epistemicState`, `schema`,
`source` (`sourceId`, `name`, `host`), and `observedAt`/`fetchedAt`. The
source also records the profile and fetched URLs. Follow-up fields additionally
record their fetched URL and `follow_up` tier per item. Legacy pins may lack
provenance, and legacy envelopes may carry only `fetchedAt`; the client
normalises both names to the same instant and drops any field whose
provenance lacks a source host or a valid observation time.

The fixed mapping is:

- **Captured** (`epistemicState: "observed"`): `account_json`, `page_dom`,
  `embedded_json`, `json_api`, `microdata`.
- **Extracted:** `open_graph`, `twitter_card`, `meta`, `html_title`,
  `json_ld`, `link_rel`.
- **Inferred:** never a captured field (below).

Cards, pins, and Markdown/CSV exports show one provenance line per displayed
field — captured/extracted/inferred, schema, source name and host, and the
full `observedAt` time (UTC) — including `accountId`, whose value itself is
not shown on the card. The client rejects envelope fields whose
`epistemicState` does not match the fixed schema mapping above, so an
imported case bundle cannot relabel an extracted field as captured or
smuggle in an inferred one.

The server does not emit inferred fields. Client-derived linked-account pivots
are inferred clues, labelled with the profile-link source and its
`observedAt`, not captured or extracted fields. Clues are not identity
proof. Third-party text is escaped for display and Markdown export, CSV
formulas are neutralised, and enrichment URLs require HTTPS without credentials
or private/loopback hostnames and address literals.

Deferred: Tier-2 API/oEmbed, Tier-3 generic extraction, other former usernames,
comment/dork clues,
entity resolution, avatar proxy, paid/engine enrichment, and production
promotion.

## Server logging inventory

The runtime review covers `server.js`, its `lib/` and `staging-probe.js`
handlers, and jobs started by the server. These sites could otherwise log a
username, source ID, profile URL, or raw upstream/exception detail:

| Site and event | Treatment |
| --- | --- |
| `server.js`: `[http]` error response | Status and allowlisted method only; no pathname, query, body or caller-supplied ray header. Paid and recursive routes return before this listener. |
| `server.js`: `[staging-probe]`, `[lab-view]`, `[aux]` handler failures and `[version]` policy failure | Fixed event; exception fields withheld. |
| `lib/probe-engine.js`: `[source-request]` invalid configuration, `[engine-egress]` outcome write and engine pause | Fixed event; source name/ID and raw exceptions withheld. |
| `lib/routes/dork-search.js`: `[dork-search]`; `lib/routes/page-tools.js`: `[snapshot]`; `lib/routes/contact.js`: both `[email]` notification failures | Fixed event; search, browser and mail errors withheld. |
| `lib/routes/billing.js`: `[billing:capture]` refund failure and refunded-but-billed, `[billing]` handler failure | Fixed event; capture source ID and raw exception withheld. Other capture alerts are fixed events. |
| `lib/billing/db.js`: pool error; `lib/billing/stripe.js`: automatic refund failure | Raw exception fields withheld. Billing-specific alerts still include operational purchase/refund identifiers, amounts, statuses and actions. |
| `lib/scan-scheduler.js`: `[turnstile]` validation, HTTP, provider failure, action/hostname mismatch, malformed response and request error | Fixed event and allowlisted expected action; no provider body, returned action/hostname or network error. Timeout and configuration logs are fixed. |
| `lib/suppression.js`: file reload failure | Fixed event; no exception fields. Configuration and invalid-entry counts contain no list entries. |
| `staging-probe.js`: `[guarded-campaign]`, `[guarded-controls]` command holds and `[staging-probe]` execution failure | Fixed event; exception fields withheld. Other staging failure logs are fixed events. |
| `scripts/engine-robots-refresh.js`: failed refreshes, CLI and scheduled failures | Aggregate failure count or fixed event; no instance ID, reason or exception. |
| `scripts/billing-scrub.js`: scheduled pass failure | Fixed event; all exception fields withheld. The job also logs its configured database host/name and aggregate counts. |

Other runtime sites include fixed lab, source-benchmark and billing alerts;
`lib/billing/zyte.js` emits a bounded stage/diagnostic code, not the upstream
error. Billing operation identifiers and configured database identifiers are
not scan targets. Standalone operator CLI,
proxy, hosting and provider logs are outside this review. This inventory covers
logs, not explicit report submissions, response payloads or other storage.
