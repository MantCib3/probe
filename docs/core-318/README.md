# Core source inventories

The guarded follow-up was pinned to staging commit `7ad8cd60a1f1d3c83a5906dcb6f515ce7c6669d9`; the live version endpoint and catalogue hash matched that checkout. At that time staging had 2,977 catalogued sources and 318 active core sources (274 automatic, 44 manual). PR #43 subsequently merged the four previously verified revivals at staging commit `4818515918799819bf0120ec4713b181f2e35feb`; that staging branch now has 322 active core sources (278 automatic, 44 manual). This follow-up adds `hoo.be` and converts `Avid Community`, proposing 323 active core sources (280 automatic, 43 manual). The public count synchronizer reports 2,982 total, 2,939 automatic, and 43 manual, including the separate engine catalogue.

- `pruned.csv` records the full 317-source prune cohort. The first 85 were screened in the earlier pass; all remaining 232 were screened in eight sequential guarded Actions batches. `hoo.be` was the only new revival candidate: two identity-bearing positive controls and two HTTP 404 missing-account controls passed both the direct classifier and production probe. The other 231 were not revived; their per-source reason and control outcomes are recorded in the table. The other four revivals are now active on staging through PR #43.
- `manual.csv` retains the full original 44-source inventory. Fresh controls were run in two independent passes for Spotify, Redbubble, Avid Community, and Peerlist. Avid passed both; a third guarded pass captured redacted, identity-bearing title templates, which the classifier now requires. Spotify's missing controls were `found` by the production probe; Redbubble and Peerlist were blocked with HTTP 403 by the production probe. Those three remain manual.
- `blocked.csv` remains the earlier snapshot of 27 blocked responses from GitHub Actions egress. It was not re-run in this follow-up, and its unresolved entries are not claimed as fixed or pack-resolved.

All live source requests were operator-authorized public GETs from GitHub Actions, with robots checked first, hard request/deadline caps, no login, and no staging-origin source probes. These results describe GitHub Actions egress, not staging egress. Regular source scanning still has no runtime robots or terms check. No engine/tier or billing changes were made.

Validation on a temporary, unmerged preview against current staging: `npm test` passed 556 tests with 5 skipped; `npm run check` passed.

## Staging-egress census, 11 December 2026

The staging tip for this follow-up is `d4cbf883adb8fcfb4c26a66c4417a2b4c38e4d22`; main was `4d85456e3f5d34b3d1e10f73751d01f271d557a9`. The catalogue at that staging tip has 763 entries: 423 active (380 automatic and 43 manual) and 340 defunct. The manual inventory retains the historical Avid Community row, although Avid is automatic.

The completed [guarded staging census](https://github.com/MantCib3/probe/actions/runs/48763391358) ran at commit `d7ebdd2ed8c740769adf6c4d1bea3678be7b05d6`; its artifact `guarded-staging-census-48763391358` (ID `16521452912`) contains the campaign and the exact CSV reproduced as `blocked-staging-census-2026-12-11.csv`. The campaign reports 722 requests against a cap of 1,500. Of 380 automatic sources, 27 were blocked in both passes, not 36; the artifact does not establish why the earlier figure differed. Pass 1 also recorded 252 not found, 94 unknown, four held and three found. Robots-related unknowns and held sources are not counted as blocked.

The census adds Voices.com, forum.mx5oc.co.uk forum, www.sextfun.com forum and www.uscardforum.com forum to the blocked inventory. It did not establish Trakt.tv's status: that source was held as ineligible. Patreon, DeviantArt and Geocaching returned not-found responses. These four earlier inventory entries remain pending the required guarded re-check; their presence does not imply they were blocked by this census. The newly added sources have not been established as reachable by Zyte and are not pre-approved for a paid path.

The earlier follow-up recorded fresh controls and two guarded passes for Spotify, Redbubble and Peerlist, rather than only a single pass as described in the current brief. A staging-egress re-check on 12 December confirmed Spotify's two positive controls, but both proposed missing controls returned `found` (HTTP 200); Spotify remains manual and is excluded from the current verification manifest. Redbubble and Peerlist's staging-egress re-checks remain outstanding; none has been converted.

## Guarded-controls manifest handling

The guarded-controls workflow reads `GUARDED_CONTROLS_MANIFEST_JSON` from the protected `guarded-controls` Actions environment and materializes it with owner-only permissions in runner temp. Do not commit control handles or retain the manifest in the uploaded campaign artifact. The one-shot workflow remains operator-authorized and requires the deployed staging commit to equal the run's reviewed commit.

## uwu.ai and Myspace revival, 12 December 2026

Guarded run [48935211000](https://github.com/MantCib3/probe/actions/runs/48935211000) completed using 39 of 500 requests. Verification and two repeatability passes produced 24 correct observations. The wired title markers are `<title>{}</title>` and `<title>{} Vtuber / Vstreamer</title>` for uwu.ai, and `<title>{} | Listen and  Stream Free Music, Albums, New Releases, Photos, Videos</title>` for Myspace. Other customised uwu.ai title forms remain unknown; Myspace's existing mojibake error-message path remains unproven.

Active sources increase from 423 to 425, automatic sources from 380 to 382, and defunct sources decrease from 340 to 338. Manual sources remain at 43 and the catalogue total remains 763.
