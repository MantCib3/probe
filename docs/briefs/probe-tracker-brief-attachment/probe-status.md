# PROBE status

As of Saturday 5 December 2026.

**The short version:** the foundation is real and merged. The paid work is proven in tests but not admitted. A stack of briefs is written but not executed. The nightly runs, but its observe step is broken, so it is collecting nothing fresh.

| Item | Status |
| --- | --- |
| Staging | `bd25e84` |
| Sources | 318 total — 274 automatic, 44 manual |
| Open pull requests | 0 in probe, 0 in probe-lab |
| Paid allowlist | 15 sources |
| Accuracy / coverage | 97.94% / 85.52% — on 30 Nov evidence, ageing |
| Review queue (3 Dec) | 566 reviewed, 397 pending, 963 total |
| Revenue | $0 — no pricing, accounts or billing live |

## Done and live

- Week-1 security and classifier work merged: SSRF guard (PR #4), classifier fix (PR #9), review-sync (PRs #6/#7), source intake (PR #10) and the RuneScape fix (PR #11).
- Real paid path merged (PR #12, 4 Dec) and Threads found-only + Wellfound merged (PR #13, 4 Dec). That is what moved staging to 274 automatic / 44 manual.
- GitHub nightly is live and runs every night. Its first accuracy report is the 97.94% / 85.52% above.
- Paid tests have run: pilot 9 of 20 correct (“promising, unproven”), browser lane 0 of 8 (not worth building), expansion verification admitted Etsy and Poshmark — taking the allowlist to 15.
- Revenue model is done: $1,000 a month net takes about 94 average pack sales alone, or about 24 blended subscribers alone. The $24 / $74 / $249 tiers in it are proposed, not decided.

## Done but not landed

Nothing here is in an open pull request. All of it still needs a PR, a merge and a deploy before it counts.

- **Admit-8 fix** — 7 source changes committed on `feat/paid-admit8` (7cup, Cloudflare, CodePen, Kickstarter, Newgrounds, diigo, Redbubble), plus the Peerlist classifier change sitting uncommitted in the worktree. No push, no PR. Nothing is admitted yet.
- **Review-page draft fix** — committed on the probe branch `fix/review-draft-persistence` (`c2d126b`). It saves in-progress review marks so a swipe-back no longer loses them. Not merged, so the live review page does not have it.
- **Private control registry** — built on a lab branch, 15 offline tests passing, no PR. Its first preflight prepared 0 sources: none has enough fresh reviewed controls. The live evidence runner is still to do.
- **Full-page storage** — brief updated, scoped to lab/test checks only, and in Copilot’s hands. Not landed, and its storage limits are still open (below).

## Brief written, not started

These are briefs only. Copilot has not built any of them.

- **Testing templates** — plan frozen at v1.1, brief written. The four templates and the standard battery have not been written into `docs/testing/` yet.
- **Miner wiring** — brief written 5 Dec. The miner itself has never run: no entry point, no importer, no tests. That is why known positives still come from one frozen snapshot.
- **Found-only sweep** — brief written and re-pinned to `bd25e84`. Not started.
- **Source-list application** — brief written. Sherlock (481 sites) and Maigret lists are downloaded, but this waits on your local dedup and on admit-8 landing first.
- **Observe diagnosis** — brief written for the 4 Dec nightly failure. Ready to hand over, not yet run.

## Waiting on your call

- **Falsification wave 2** — ready to run Monday 7 Dec on `bd25e84`, but only if staging does not move again, and only with your go-ahead and a date. So far: 103 pairs, 0 false-founds — inconclusive. It needs 84 more decided pairs to reach the 189 needed.
- **Admit-8** — needs a PR opened, your merge, and the fee and permission calls. Even then it only takes the allowlist from 15 to 22. Your target is 39+ of the 77 hard sources fixed, so about 17 more sources beyond this fix are still needed.
- **Full-page storage limits** — Copilot needs storage and time ceilings before nightly capture is enabled, in a separate access-restricted directory. A 10 GiB ceiling over 30 days was recommended; you have not answered yet.
- **Order of work** — you set it: full-page storage and the nightly fixes first, then the 39+ hard-source expansion, then adding sources again. Hard sources are only added if Zyte can reach them.
- **Testing plan version** — v1.1 still cites the old staging tip for the Peerlist check. Bump it to v1.2, or leave v1.1 and let the templates brief carry the re-check? Unanswered.

## The real blockers

- **Nightly observe is degraded.** The 4 Dec nightly degraded at the observe step (exit 2, request errors), so no fresh observations were collected. The headline accuracy has not moved because it rests on 30 Nov evidence. Monday’s campaign will run on stale evidence unless observe is fixed first. The same canary flags Alura false-found on 3 negative controls and Prose no longer deciding.
- **No fresh test data.** 0 sources meet the fresh-control bar (at least 2 fresh reviewed positives and 2 negatives, under 30 days). In the expansion run, 24 of 32 sources were untestable for want of a verified positive. The unwired miner is the intended fix.
- **Paid launch bar is not met.** Your bar is: backend working, at least 500 sources, and a better metadata system. Today that is 318 sources (274 automatic), billing is designed and frozen in a brief but not built or live, and datacentre-IP degradation is still unmeasured.
