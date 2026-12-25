# Enrichment cards

Enrichment is available only for found results and contains observed/extracted
clues from the identity-matched, hinted body already captured by the scan. It
does not generally make follow-up requests, expand APIs or oEmbed, perform generic
extraction, or backfill missing fields. Clues do not contribute to or change
the verdict, status confidence, reason codes, or evidence. Status confidence
is confidence in one source's status only; it does not show that accounts
belong to the same person.

Except for the Bluesky PLC lookup below, scans do not fetch follow-up endpoints:
fields mapped only there, such as
Mastodon `mastodonFields`, Dev.to `twitterUsername`/`githubUsername`, and
Gravatar `accountId`/`contactEmail`, are not collected from their normal HTML
scan responses. The mappings exist, but follow-up fetching is deferred pending
the field-precision audit. If a scan body is already matching JSON, its
follow-up account mapping can be reused without another request. Profile and
enrichment capture is suppressed for `forum.breastcancernow.org` and
`www.sextfun.com`; verdicts are unaffected.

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
source also records the profile and fetched URLs. Legacy pins may lack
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

Deferred: Tier-1 follow-up (pending the ≥98% field-precision audit), Tier-2
API/oEmbed, Tier-3 generic extraction, other former usernames, comment/dork clues,
entity resolution, avatar proxy, paid/engine enrichment, and production
promotion.
