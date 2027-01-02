# Former-handle exposure audit

**Scope: plumbing only, not a delivered former-handles feature.** No active source has been verified to expose former handles in its already-fetched profile body. The extractor and presentation paths have synthetic test coverage, but do not establish support for any real source. Issue #314 remains open for source verification, source-specific evidence, and delivery of the feature.

Audit snapshot: 2026-12-29, updated for staging 0b8e4c4683a1b8ed6fa53d020ebd93a536c534b6. The denominator is the 425 sources returned by the staging runtime scan catalogue (getScanSites() in lib/config.js), which applies active/defunct and promoted-engine rules. Staging has 369 automatic and 56 manual sources; the non-staging split is 368 automatic and 57 manual because StackOverflow is staging-automatic. This is a repository-evidence audit, not a live-service survey.

Recounted at staging 937ca450d2077a84501a4c5c4dd7e9eb1fa0dde4: `getScanSites()` still returns 425 active sources, with 369 automatic and 56 manual. All 425 catalogue names match the audit rows; exposure classifications have not been independently re-audited.

The prior snapshot covered 424 sources; Tumblr is newly included as unknown. Other classifications remain those of the original evidence snapshot.

**Verified buckets: 0/425 expose in fetched body, 1/425 expose only via extra fetch, 0/425 do not expose, 424/425 not checked / unknown.** The filed 6/424 figure could not be reproduced: this checkout contains no source-derived captured response fixtures or explicit prior-name field documentation to substantiate six sources. Lack of evidence is reported as unknown, not as does-not-expose.

The one known extra-fetch case is Bluesky's PLC audit log. It is listed only to make the source boundary explicit; that separate fetch is existing #209 scope and was not changed or expanded here. No new outbound requests were added. For the other 424 rows, the audit does not claim that a source lacks former names; its captured shape was not evidenced here.

The new extractor is intentionally limited to identity-matched JSON account objects and explicit keys: formerHandle, formerUsername, oldHandle, oldUsername, previousHandle, previousUsername, handleHistory, and usernameHistory. It does not parse display names, bios, redirects, titles, or ambiguous formerName properties. It retains at most 10 values per source. This generic extraction support is not evidence that any particular row exposes those fields.

| Source | Bucket | Field/path | Evidence basis |
|---|---|---|---|
| X (Twitter) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Instagram | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Facebook | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| TikTok | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Tumblr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| VK | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Mastodon | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bluesky | exposes-only-via-extra-fetch | PLC audit log (separate request; #209, excluded) | Existing Bluesky PLC implementation; out of scope for this change |
| Threads | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Minds | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Plurk | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| LiveJournal | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Flickr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Myspace | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| GitHub | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| GitLab | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bitbucket | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| npm | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| PyPI | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Hacker News | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Dev.to | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| CodePen | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Replit | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Keybase | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| HuggingFace | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Kaggle | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Exercism | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Hashnode | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Codeberg | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| CodeWars | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| HackerEarth | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| SourceForge | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Steam | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Chess.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Lichess | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Speedrun.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Kongregate | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Newgrounds | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Itch.io | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| PSN Profiles | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Roblox | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Kick | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Rumble | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Trakt.tv | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| YouTube | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Medium | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Substack | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Patreon | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Ko-fi | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Behance | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Dribbble | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ArtStation | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| DeviantArt | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| 500px | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| SoundCloud | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bandcamp | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Last.fm | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Unsplash | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wattpad | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Vimeo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Dailymotion | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Imgur | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Spotify | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Odysee | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Reddit | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Quora | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Disqus | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ProductHunt | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Lobste.rs | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Slashdot | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| LinkedIn | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wellfound | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Fiverr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Freelancer | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Upwork | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Etsy | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Redbubble | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| eBay | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Society6 | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Poshmark | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Depop | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| About.me | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Linktree | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Gravatar | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wikipedia | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| WordPress.org | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Slideshare | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Scribd | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Telegram | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Goodreads | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Letterboxd | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Carrd | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Instructables | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Strava | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Duolingo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Genius | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Pinterest | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Snapchat | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Docker Hub | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Packagist | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Buy Me a Coffee | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| VSCO | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Pastebin | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Clubhouse | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| AniList | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| MyAnimeList | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Gettr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| KnowYourMeme | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Neocities | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| OpenStreetMap | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Speaker Deck | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Tellonym | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Truth Social | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Twitcasting | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wikidot | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Xing | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| YouNow | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Zomato | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Trello | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| tripadvisor | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| postcrossing | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Anime-Planet | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Zepeto | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| LINE | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Geocaching | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| zhihu | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| FACEIT | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Fandom | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Fortnite Tracker | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Game Jolt | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Gamespot | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| GOG | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Habbo.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| MCUUID (Minecraft) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Mod DB | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| OPGG | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| osu! | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Playstation Network | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| pokemonshowdown | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| BoardGameGeek | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| BIGO Live | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Apex Legends | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Xbox Gamertag | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| TETR.IO | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| SteamGifts | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wowhead | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wakatime | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| HackerRank | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Codecademy | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| AtCoder | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| CodeChef | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Codeforces | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| CodeSandbox | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| devRant | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| GeeksForGeeks | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Hackster | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| JSFiddle | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Monkeytype | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| RubyGems.org | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Scratch | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bugcrowd | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| HackerOne | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| TryHackMe | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Udemy | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Chocolatey | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| PCPartPicker | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| sporcle | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Mixcloud | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Audiojungle | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Discogs | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bandlab | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Blogspot | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| WordPress.com (Public) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Quizlet | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| 247CTF | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| 7cup | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ACF | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| AdmireMe.VIP | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Alura | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Ameblo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Arduino (Forum) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Arduino (Project Hub) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Artbreeder | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| asciinema | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Avid Community | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Beacons | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bimpos | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bio Site | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Blogmarks | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bookcrossing | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Booth | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Bunpro | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Cameo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Carbonmade | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Career.habr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| cfx.re | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| championat | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Cloudflare | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| cnet | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Coda | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| codementor | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Coderwall | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Cracked | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| crevado | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Crowdin | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Cults3D | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| datezone | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| diigo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Discourse | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Etoro | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Figma | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| fine_art_america | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Fotolog Archived Profile | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| freeCodeCamp | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Garmin connect | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Gitee | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Greasy Fork | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| gumroad | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Habr (Q&A) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Hackaday.io | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| HackAdvisor | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| hoo.be | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Hubski | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| HudsonRock | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ifunny | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| inaturalist | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Intigriti | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Issuu | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| JBZD | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Kickstarter | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| kik | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| komi | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| LeakIX | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Lemon8 | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Liberapay | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| linux.org.ru | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| LoLProfile | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Magix | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Malpedia Actors | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Meta-Wiki (Wikimedia) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Metacritic | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Microsoft Learn | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Mixlr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| mssg.me | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Muck Rack | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| MyFitnessPal Community | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| myportfolio | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Naver | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Nifty Gateway | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Nightbot | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ok.ru | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Opencollective | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| OpenSource | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Origins.Habbo.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| PatientsLikeMe | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Paypal | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Peerlist | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| peoople (Creator) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Picsart | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| pixelfed.social | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Poe.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Polarsteps | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Poll Everywhere | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Pr0gramm | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Pravda.me | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Privacy Guides | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Pronouns.Page | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Pronouny | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Prose | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Rarible | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Revolut | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| rsi | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| RuneScape | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ScoutWiki | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Sepia Search (PeerTube) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| SFD | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| shopify | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| shutterstock | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| skeb | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| slides | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| SmugMug | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Snipfeed | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| sofurry | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Sports Tracker | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| StackOverflow | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Statuspage | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| StreamElements | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| StreamLabs | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Subscribestar | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Suzuri | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Tagged | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| taskrabbit | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Teamtreehouse | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Tenor | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| TF2 Backpack Examiner | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| theguardian | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| themeforest | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Thetattooforum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Tinder | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| toyhou.se | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| tradingview | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| TRAKTRAIN | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Twitch | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Ultimate Guitar | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| uwu.ai | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| vapenews | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Venmo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Vero | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| vibilagare | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| VirusTotal | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Voices.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| W3Schools | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| weebly | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Weibo | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| WeTransfer | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wikimapia | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Wishlistr | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| WordPress.org (Forums) | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Xanga | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| YesWeHack | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| youpic | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Zenn | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Zillow | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| zmarsa.com | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| Znanija | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.ai.google.dev forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.doctolib.fr forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.unrealengine.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.trae.cn forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.openai.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| www.uscardforum.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.ewelink.cc forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.codechef.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.bambulab.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.doctolib.de forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.norton.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.leasehackr.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| www.sextfun.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.steinberg.net forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.inderes.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.linxea.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.choiceofgames.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.intervals.icu forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.shopify.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.cursor.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| worldguessr.forum forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.homey.app forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| krita-artists.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.appinventor.mit.edu forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.valuepickr.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.simon42.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forumschinese.quectel.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.asana.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.eveonline.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.stashapp.cc forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| dastereo.ru forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.smartthings.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| blenderartists.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.mcneel.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.ankihub.net forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| answers.netlify.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| xpeng-fahrer.de forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.wayfarer.scopely.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| meta-edge.appinn.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.codingame.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.webostv.developer.lge.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.victronenergy.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.cachyos.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.frame.work forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| talk.zabanshenas.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.godotengine.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.brave.app forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.nixos.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.talkingpointsmemo.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.sketchup.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| club.faxianai.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.threejs.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.rapid7.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.creality.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.ubuntu.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| wowlazymacros.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.vmp.ir forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.remodelai.app forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.escapecollective.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.uit.edu.vn forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.python.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.huggingface.co forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.inaturalist.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.wyze.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.inductiveautomation.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discuss.kde.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.gl-inet.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.netwrix.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.hacf.fr forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discussion.fedoraproject.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.revopoint3d.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| feuniverse.us forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| devtalk.kakao.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| www.epiusers.help forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| bcharts.com.br forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.gregmat.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| devcommunity.amd.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.breastcancernow.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.breadtopia.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.mx5oc.co.uk forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.ankiweb.net forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forumcdn.freemdict.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.w2g.tv forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.freemdict.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.chaos.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.algoriddim.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ask.vrchat.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.stayforever.de forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| community.e.foundation forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.jag-lovers.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.llvm.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.pega.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| discourse.shapr3d.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.casinoworld.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forums.truenas.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.navigraph.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| users.rust-lang.org forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| ziggit.dev forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.playinzoi.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
| forum.becomealivinggod.com forum | not-checked / unknown | Not established | Catalogue entry only; no usable sanitized response fixture or documented former-name field found in this checkout |
