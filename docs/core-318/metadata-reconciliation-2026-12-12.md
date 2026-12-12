# Metadata reconciliation — Parts A–C

Staging tip: `d4cbf88` (verified `git rev-parse origin/staging`, unchanged).
423 active / 380 automatic / 43 manual; 100 decompiled. All field counts
in the brief re-verified exactly from `sites.json`:
{
 "name": 423,
 "url": 423,
 "urlMain": 423,
 "category": 423,
 "checkMethod": 423,
 "notFoundStatus": 324,
 "expectedStatus": 255,
 "errorMsg": 228,
 "apiUrl": 180,
 "cors": 160,
 "requestAdapter": 135,
 "positiveMsg": 68,
 "undetectable": 43,
 "usernameRule": 34,
 "cfProxy": 32,
 "caveat": 26,
 "checkUrl": 22,
 "sourceId": 22,
 "skipBodyCheck": 21,
 "positiveMissingStatus": 14,
 "positiveIdentityMarkers": 7,
 "description": 0
}

## Part A inconsistencies
- Manual/automatic: consistent (43 `undetectable`, 380 automatic).
- Decompiled: exactly 100 with `decompiledFromEngineInstanceId`.
- Categories: 8 values, none under 3 occurrences
  ({'social': 62, 'developer': 74, 'gaming': 39, 'content': 56, 'forum': 106, 'professional': 12, 'shopping': 14, 'misc': 60}).
- URL vs urlMain domain mismatches (recorded, not fixed): 34
  - ('Threads', 'www.threads.com', 'www.threads.net')
  - ('Tellonym', 'tellonym.me', 'api.tellonym.me')
  - ('YouNow', 'www.younow.com', 'api.younow.com')
  - ('zhihu', 'www.zhihu.com', 'api.zhihu.com')
  - ('BoardGameGeek', 'boardgamegeek.com', 'api.geekdo.com')
  - ('Apex Legends', 'apex.tracker.gg', 'api.tracker.gg')
  - ('GeeksForGeeks', 'www.geeksforgeeks.org', 'authapi.geeksforgeeks.org')
  - ('Monkeytype', 'monkeytype.com', 'api.monkeytype.com')
  - ('Scratch', 'scratch.mit.edu', 'api.scratch.mit.edu')
  - ('Mixcloud', 'www.mixcloud.com', 'api.mixcloud.com')
  - ('Discogs', 'www.discogs.com', 'api.discogs.com')
  - ('Blogspot', 'x.blogspot.com', '{}.blogspot.com')
  - ('WordPress.com (Public)', 'x.wordpress.com', 'public-api.wordpress.com')
  - ('carrd.co', 'x.carrd.co', '{}.carrd.co')
  - ('Carbonmade', 'x.carbonmade.com', '{}.carbonmade.com')
  - ('crevado', 'x.crevado.com', '{}.crevado.com')
  - ('freeCodeCamp', 'www.freecodecamp.org', 'api.freecodecamp.org')
  - ('gumroad', 'x.gumroad.com', '{}.gumroad.com')
  - ('inaturalist', 'www.inaturalist.org', 'api.inaturalist.org')
  - ('Mixlr', 'mixlr.com', 'api.mixlr.com')
  - ('mssg.me', 'x.mssg.me', '{}.mssg.me')
  - ('myportfolio', 'x.myportfolio.com', '{}.myportfolio.com')
  - ('Nifty Gateway', 'www.niftygateway.com', 'api.niftygateway.com')
  - ('Nightbot', 'nightbot.tv', 'api.nightbot.tv')
  - ('Picsart', 'picsart.com', 'api.picsart.com')
  - ('shopify', 'x.myshopify.com', '{}.myshopify.com')
  - ('SmugMug', 'x.smugmug.com', '{}.smugmug.com')
  - ('sofurry', 'x.sofurry.com', '{}.sofurry.com')
  - ('Statuspage', 'x.statuspage.io', '{}.statuspage.io')
  - ('StreamElements', 'streamelements.com', 'api.streamelements.com')
  - ('weebly', 'x.weebly.com', '{}.weebly.com')
  - ('WeTransfer', 'x.wetransfer.com', '{}.wetransfer.com')
  - ('Xanga', 'x.xanga.com', '{}.xanga.com')
  - ('YesWeHack', 'yeswehack.com', 'api.yeswehack.com')

Audit CSV: `metadata-audit-2026-12-12.csv` (423 rows).

## Part B: description — not applicable
The catalogue schema does not expect a `description` field. Evidence:
catalogue validation is `usernameRules.validateCatalog` and
`sourceRequestAdapter.validateCatalog` (`lib/config.js:46-47`), neither
references `description`; no `lib/`, `scripts/` or catalogue test reads a
catalogue-entry `description`. The only frontend reads are captured
metadata (`script.js:763,911,969,1032`, `m.description` from
`captures[p.url].metadata`), not the catalogue. No descriptions added;
`sites.json` unchanged.

## Part C: identity markers
7 sources carry `positiveIdentityMarkers`:
- Wellfound: <link href="https://wellfound.com/u/{}" rel="canonical">; <link href="https://wellfound.com/p/{}" rel="canonical">
- Avid Community: <title>{} Taylor - Avid Community</title>; <title>{} - Avid Community</title>
- hoo.be: <meta property="profile:username" content="{}"/>
- JBZD: <h2 class="user-name">
                            {}
                        </h2>
- komi: "username":"{}","accountStatus":"active"
- linux.org.ru: <span class="nickname">
        {}</span>
- Sports Tracker: "error":null,"payload":{"username":"{}",

Decision-mechanism groups for all 423: {'bare_status': 20, 'status_codes': 141, 'manual': 43, 'positive_msg': 49, 'error_msg': 163, 'identity_markers': 7}.
Inventory: `metadata-identity-markers-2026-12-12.csv`. No markers added.
