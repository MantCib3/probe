# Phase 6 consolidated review register

**Review point:** 2026-12-14 02:15 UTC
**Residue update:** 2026-12-14 02:39 UTC
**Mode:** the original review was read-only. This narrow residue update records local PF-02/PF-05 remediation and the cohort reconciliation on `fix/phase6-residue` at staging base `7b26fb1`; no live probes, catalog edits, flag changes, deployments, PRs, pushes, or merges.

## Gate, scope, and pins

All requested pins were rechecked and have not moved:

| Repository / ref | Verified commit | Result |
|---|---|---|
| `probe` main | `3e943c08445b6329a5279a3ee9d7ad4f20c594b4` | Unchanged; production inventory is 425 active / 382 automatic / 43 manual-only. |
| `probe` staging | `7b26fb19722503169a498c3d4e00df823c76c624` | Unchanged; frontend findings below are against this pin. |
| `probe-lab` main | `3c4eba9d1b31f10abac6ee384c269be16a6a61d0` | Unchanged; includes lab #66. |

PRs #80–#85 remain open. #80, #81, #83, #84, and #85 have successful visible checks. #82 remains mixed on the same head (`f6c2870d…`): the `test` job failed in “Offline regression and embedded SQL” on run [49186914120](https://github.com/MantCib3/probe/actions/runs/49186914120), while another `test` run on that head succeeded. No rerun was triggered. #84’s checks are green, but its production/Cloudflare post-deploy proof and census-budget root cause remain unresolved; the test-harness adjustment is not a production fix. #85’s checks are now green. PR #86 is open against staging at `fd72c227…` and has no checks reported. Thus the Phase 5 frontend fixes are not in the reviewed staging pin.

Lab #66 is merged. The latest nightly run, at `2026-12-13T10:14Z`, used pre-merge head `8dcebe7…` and failed; no post-merge scheduled run had occurred at this review point. The workflow schedule is `4 10 * * *` UTC (next scheduled time: 2026-12-14 10:04 UTC); no manual run was started.

The operator instruction to keep paid and engine features disabled remains in force; the miner remains parked and Figma remains held. Runtime flag values could not be independently inspected; code-level gates are not proof of deployed dashboard values. The user-supplied 13 Dec paid deep pass remains authoritative for paid backend behavior: it reports 3 S1 and approximately 17 S2 latent findings and says the system is not ready to enable. This register does not repeat that backend review.

## Phase 6 residue execution update

- **PF-02 — public controls:** migrated the two-record legacy queue to the gitignored `.local/source-intake/private-state.json` and replaced the tracked queue with sanitized `tools/source-intake/source-candidates-public.json`. Migration moved four positive and four negative control values, four attempts, four runs, and sixteen checks; the audit record is `docs/testing/source-intake-control-exposure.md`. The local directory/file modes are 0700/0600, and a check found no current or retired control values in the public projection. The offline source-intake suite passes 11/11. The CLI now requires private control inputs and reports aggregate outcomes only; previously public controls are blocked from testing/manual-only decisions until rotated. The old file is deleted from the working tree, and `.gitattributes` suppresses its deletion diff; public Git history is not rewritten. This is local, unmerged work.
- **PF-05 — #82 concurrency test:** the failed run exposes only the `5 !== 6` assertion; the helper did not record individual child results. The test resolved on child `exit`, which may precede the end of stdout/stderr streams, allowing a completed reservation's output to be omitted from the count. It now resolves on `close`, records each child's result and failure-cause chain, and uses one injected wall/monotonic clock for concurrency-only assertions. Production cap logic and exact cap assertions are unchanged; separate rollback/jump tests still cover the fail-closed clock guard. Focused suite: 8/8 passed; host-cap test: 20/20 isolated local runs. The historical CI result remains failed on one run and successful on another; CI was not rerun and #82 remains open.
- **Bare-status cohort:** published the current reproducible definition: `checkMethod === "status_code" && !defunct && !undetectable`, yielding 56 active automatic entries. The catalog has 65 status-code entries total: 60 active (56 automatic, 4 manual-only) and 5 defunct (4 automatic, 1 manual-only). The Phase 4 figure of 52 still does not match this definition; its historical membership rule is unavailable. No accuracy claim is made from either count.

No live source probes, production scans, external searches, paid egress, or deploy actions were performed. Historical Phase 1–4 registers, the full-system plan, and the paid deep-pass register were not present in the checked repository snapshots. Prior-phase statements below are therefore attributed to the supplied ledger unless explicitly tied to current pinned code.

## Consolidated carry-forward ledger

| Ref | Phase / area | Current disposition and evidence | Severity / likelihood / confidence | Classification / owner |
|---|---|---|---|---|
| C-01 | Paid enablement | **No-go.** Carry the deep-pass result as operator-reported, not independently re-reviewed. PRs #80–#83 remain open; #82 has conflicting same-head test results. Keep paid disabled until the deep-pass release conditions and operator approval are satisfied. | S1 if enabled / conditional / high for the supplied register, not re-audited here | **Fix-now before enablement** / operator and payments owner |
| C-02 | Runtime flags and suppression | Runtime secrets/settings were not accessible. The supplied ledger says production suppression variables are absent; when unconfigured, suppression checks return false (`lib/suppression.js:11–15, 63–70`; scan path `lib/routes/scan.js:117–121`, staging pin). Paid/engine deployment values remain unverified. | S2 / conditional / medium | **Decision-needed** / operator |
| C-03 | Ingress trust chain | Code trusts `CF-Connecting-IP` only with `CF_FRONTED=1`, otherwise the right-most `X-Forwarded-For` entry only with `TRUST_PROXY=1`, else the socket (`lib/request.js:5–27`). The checked-in Render manifest sets `TRUST_PROXY=1` and leaves `CF_FRONTED` operator-configured (`render.yaml:30–33`); the actual production proxy chain and runtime values are not proven by this manifest. | S2 / conditional / medium | **Decision-needed** / operator and deploy owner |
| C-04 | Public source-intake controls | The legacy public queue has been migrated locally to private control storage plus a sanitized tracked queue (`tools/source-intake/intake.js:110–160, 202–368`; `tools/source-intake/README.md:3–34`). The exposure record documents the categories/counts without reproducing values (`docs/testing/source-intake-control-exposure.md:1–15`). Historical commits remain public; exposed controls cannot be tested until rotated. This fix is not merged. | S2 / high when intake is used / high | **Fix-now, locally implemented; operator review/merge, rotate before reuse** / source-intake owner |
| C-05 | Egress policy | Ordinary checks use the catalogued source request path, with DNS/public-address protections (`lib/probe-engine.js:65, 201–207`). The supplied ledger’s broader egress-pool/provider-policy question is not established by this: no live egress was tested, and paid capture is out of scope. | S2 / conditional / medium | **Decision-needed** before expanding probe activity / operator and probe owner |
| C-06 | Phase 2 architecture debt | Still open as design debt: no `lib/env.js` registry was found; `lib/routes/staging.js` imports `scripts/billing-accounting-check` and `tools/guarded-census-campaign` directly (lines 15–22) and coordinates multiple staging concerns. `lib/config.js` still owns catalog, engine, runtime, and environment setup. Do not mix this refactor into release fixes. | Not a §4 finding / n/a | **Accept-and-record** / maintainers |
| C-07 | Profile metadata | The shared extractor is wired into normal probes (`lib/probe-engine.js:8, 24–29`). That does not prove every separate capture/export path uses it. No paid capture backend path was re-reviewed; retain only the narrower capture-path question from the supplied ledger. | Not a §4 finding / n/a | **Accept-and-record; verify only in the relevant capture review** / maintainers |
| C-08 | Script/tool retirement | The supplied ledger’s candidate dead-script cleanup remains unverified. Do not delete scripts until the operator confirms the laptop/operator tools they support and an inventory proves no runtime or workflow dependency. | Not a §4 finding / n/a | **Decision-needed** / operator and maintainers |
| C-09 | Bare-status classifier cohort | `classifier.js:559–574` can return `Found` for a complete status-code 200 after more-specific signals fail. The published current cohort is `checkMethod === "status_code" && !defunct && !undetectable`: 56 active automatic entries. All status-code entries total 65 (60 active, 5 defunct). The historical 52-source membership rule remains unreconciled; no accuracy claims are supported. | S2 / medium / high for code path and current count; limited for historical cohort | **Decision-needed** / classifier and source owners |
| C-10 | High-risk source gating | The supplied Phase 4 ledger says Alura, Plurk, Codecademy, Hashnode, and Instagram remain active and not manual-only. No new per-source gate was verified. Keep the requested source-specific disposition open; do not imply that these are currently gated. | S2 / medium / medium | **Decision-needed** / operator and source owners |
| C-11 | Census/deployment proof | #84 is not completion: its CI is green, but the Cloudflare rule was routed around rather than fixed and the production census post-deploy proof remains unresolved. PR #84's test-harness adjustment is unmerged; the separate local PF-05 harness fix does not close this deployment issue. | S2 / high / high | **Fix-now** / deploy and census owners |
| C-12 | Phase 5 frontend | Findings F-01–F-09 below still describe the reviewed staging baseline. PR #86 contains the requested corrections, but remains open with no checks; do not treat its branch or local test results as deployed behavior. | See individual findings | **Fix-now through operator-reviewed PR** / frontend owner |
| C-13 | Case-file rebuild | The rebuild remains explicitly **ON HOLD**. Carry the ranked investigator gaps below; do not propose the rebuild as a fix-now action. | Not a §4 finding / n/a | **Accept-and-record** / operator |
| C-14 | Lab proof after #66 | Resolver/fixture code is merged, but the most recent nightly predates #66 and failed. The first post-merge scheduled run is still pending. | S2 / medium / high | **Accept-and-record pending scheduled proof** / lab owner |

Catalog validation is present at the pinned runtime (`lib/config.js:49–50`). The source-intake boundary is corrected locally, but historical public copies remain and the change awaits operator review/merge. The current bare-status cohort has an explicit definition; its mismatch with the historical 52-source report remains unresolved. The separate lab resolver fix is verified at `probe-lab` main: `src/probe-root.js:14–57` requires an explicit app checkout, checks required files and fingerprints, and fails loudly on mismatch; `README.md:10–21` documents that contract.

## Closed or verified mechanisms

- Production inventory recomputes to 425 / 382 / 43. The current maintaining-catalog article’s title/body are current, but its social-image alt fields still show 2,977 / 2,933 / 44 at the staging pin.
- The Phase 2 merges #77–#79 are present. PR #79’s engine-pilot archive is merged; the documented preservation branch `archive/engine-pilot-family-2026-12-13` still exists at `6768fe2f…`.
- Engine UI remains hidden in markup and `include-engines=1` requires the local test flag (`index.html:94–96`; `lib/scan-waves.js:14–20`). Production paid routes are hidden outside staging (`lib/routes/billing.js:129–131`). These are code fences only, not confirmation of runtime flag values.
- The asset-drift gate covers all four generated minified assets (`script.min.js`, `roadmap.min.js`, `styles.min.css`, `editorial.min.css`): `build-assets.js:27–32`; `.github/workflows/test.yml:24–29`. The hidden-attribute regression remains in the suite.
- Result labels keep `Found`, `Not found`, `Unknown`, `Blocked`, and manual-only distinct. Cooldown remains a `Blocked` result but its reason copy identifies the temporary cooldown (`lib/scan-scheduler.js:116–139`; `script.js:367–380`). It is not presented as weak absence.
- Lab operator UI: skip advances locally without writing (`public/lab-review.js:174–190`); disagreement/drift rows are prioritized (`lib/routes/lab-view.js:128–150`); drafts remain browser-local until decision, and failed saves remain on-card (`public/lab-review.js:13–32, 142–172`). Report staleness is shown at report level after 36 hours, not per candidate (`lib/routes/lab-view.js:177–185`).
- Billing scrub scheduling and suppression hashing exist in code (`server.js:251`; `scripts/billing-scrub.js`; `lib/billing/store.js:385–408`). The scheduled mechanism is not evidence of a successful production run, and the actual runtime settings remain unverified.
- Source-intake controls no longer appear in the current tracked queue in this worktree; the private-state migration, sanitization guard, and exposure record are local changes awaiting operator review/merge. Git history remains unchanged.

## Privacy claims against current behavior

| Data / claim | Code trace at reviewed pin | Assessment |
|---|---|---|
| Case title and notes | `localStorage` keys `probe_case_title` and `probe_case_content`; read/write in `script.js:1652–1664`. | Browser-local, no app expiry or dedicated clear-notes action; retained until browser data is cleared. |
| Pins and captures | IndexedDB `pins` / `captures`, restored on load (`script.js:478–584, 1652–1664`). | 90-day expiry is lazy on load, not a background timer. Oldest saved screenshots are selected first for eviction. The 2 MiB screenshot limit counts JavaScript string length. The 25 MiB total is a soft screenshot-eviction target, not a hard stored-data cap; metadata can exceed it. Quota retry drops a screenshot; final failures are swallowed (`script.js:531–556`). |
| Clear path | “Clear saved pins & captures” appears only when there are saved records, below the pin list; confirmation says notes/title remain (`index.html:421–430`; `script.js:977–1023, 1683–1695`). | Not a global clear control; there is no in-app notes clear control. |
| Pin-time preview | Pinning sends the URL to `/api/link-preview` (`script.js:894–900, 965–968`); the route fetches the target page (`lib/routes/page-tools.js:229–270`). | A privacy claim that pinned URLs are “never sent” is inaccurate. PR #86 proposes corrected wording but is not merged. |
| Paid capture | After explicit user action/confirmation, the browser submits a selected URL or `sourceId`/username and read limit (`script.js:1088–1104`). | Transmission is visible in the reviewed UI flow; storage, cookie, consent, billing, and retention details remain delegated to the paid deep pass. |
| Scan search terms | Ordinary scans send username to `/api/check` (`script.js:2218–2219`); no search-history persistence was found in the scan/suppression path. HMAC suppression is a separate configured exception (`lib/suppression.js:6–14, 42–68`). App request logging records path, not query (`server.js:60–74`); proxy/deployment logs were not audited. | “No server-side search-history storage” is supported for inspected app paths, not a claim about infrastructure logs. |
| Dork lookup | Baseline calls `/api/dork-search?target=…` automatically at scan start and finish (`script.js:1498–1505, 2187–2203, 2330–2341`); the route constructs external engine URLs (`lib/routes/dork-search.js:29–41, 174–186`). | The target is sent beyond the core scan without a separate action. PR #86 changes this to explicit user action and discloses external search transmission; not yet merged. |
| Contact and accuracy reports | `/api/contact` and `/api/report` append JSONL records (`lib/routes/contact.js:48–98`). | Persistence is code-backed; no expiry/deletion policy is established by these routes. |
| Cookies / third parties | Ordinary scan path did not establish a first-party app cookie. Paid guest/recovery cookies and consent are described in the unavailable paid deep-pass register; Turnstile and remote fonts are third-party behavior. | Not independently re-audited; do not claim a complete cookie inventory from this review. |

## Search UX, counts, gates, and performance

- On the staging baseline, SSE `EventSource.onerror` calls the normal completion path, forces progress to 100%, and announces completion (`script.js:2292–2296, 2330–2337`). Results are preserved but interruption is not distinguished from server `done`. PR #86 changes this to a partial/interrupted terminal state; it is unmerged.
- Current-scan status counts update from results. Main, roadmap, `llms.txt`, and blog body counts state 425 / 382 / 43; the maintaining-catalog social-image alt metadata remains stale at 2,977 / 2,933 / 44 (`blog/maintaining-a-source-catalog.html:10–12, 38–40`). PR #86 includes the metadata fix and extends the test, but is unmerged.
- The UI does not compare the found count against prior scans, so it cannot surface a cross-run drop. This is a data-model limitation, not evidence that an individual scan count is wrong.
- At 425 streamed results, six full-array passes per result imply approximately 543,150 simple item visits (`script.js:2138–2155, 2280–2284`); this is an algorithmic estimate, not a browser profile. No user-visible lag was measured.
- The engine checkbox is hidden and the local test flag gates `include-engines`. The production paid panel is hidden by the non-staging route, but in staging a successful config response can reveal the paid panel even with flags off; the disabled panel can show rates/status and consent terms, while per-pin paid controls/read-limit remain visible (`script.js:292–345, 1004–1015, 1080–1087`; `lib/routes/billing.js:128–135`). Confirmation shows the applicable credit cost and balance (`script.js:1088–1104`). The free read limit is 512 KiB; the UI also offers `until-decision`, 1 MiB, and 5 MiB. The deep-pass 10 MiB ceiling is not verified by this frontend review. PR #86 hides paid surfaces while flags are off and clarifies the ceiling; no check rollup exists yet.
- Native keyboard paths exist for scan submission, result controls, case-note fields, pin URL entry, and the manual-check toggle (`script.js:2619–2622, 2665–2674`; `index.html:410–430`), but note title/editor rules suppress visible focus (`styles.css:78, 2292–2343`). `NOT FOUND` text contrast is about 2.54:1 and note placeholder contrast about 1.36:1, below 4.5:1 (`styles.css:983–984, 2343–2346`). PR #86 contains focus and contrast corrections.
- Local first-load payload was measured at approximately 79.6 KiB gzip for index, styles, script, and sites JSON, before external fonts/Turnstile. No browser render trace or real-device accessibility audit was performed.

## Case-file gaps, ranked by investigator value

The rebuild remains on hold. Current fallback includes metadata JSON and individual screenshot downloads; “export all images” starts separate downloads, not a portable archive (`script.js:1237–1361`). These are recorded gaps, not fix-now proposals:

1. Portable export containing Markdown and screenshot bytes, with an offline import/round-trip fixture. Current export is a `.txt` Markdown rendering with screenshot references only (`script.js:1324–1360`); the separate image downloads are not bundled.
2. Honest storage bounds and durability: hard stored-byte accounting or precisely labelled soft screenshot-eviction target, plus visible failure on quota/final-write errors.
3. Per-pin notes and relationships; current title/notes are global to the browser origin, not individual evidence.
4. Multiple isolated named cases; current data model is one global case.
5. A prominent clear-notes action and clear-retention explanation; current clear only removes pins/captures.
6. Mechanically shared or parity-tested browser/helper eviction and expiry logic (`lib/pin-persistence.js` versus inline browser IndexedDB implementation).

## §4 findings

Likelihood is the chance of encountering the behavior under ordinary use; confidence reflects evidence strength. Classification is `fix-now`, `optimisation-candidate`, `decision-needed`, or `accept-and-record`. The six S3 findings (F-04–F-09) are within the remainder cap; no S4 finding is established.

| ID | Severity | Likelihood | Confidence | Classification | Finding, evidence, and owner |
|---|---|---|---|---|---|
| PF-01 | S1 | Conditional on enablement | High for the supplied deep-pass register; not re-audited | Fix-now before enablement | Paid system remains reported not-ready (3 S1 / ~17 S2 latent); #80–#83 are open and #82 has mixed same-head CI. Keep disabled; payments owner/operator. |
| PF-02 | S2 | High when source intake is used | High | Fix-now, implemented locally; operator merge pending | Legacy controls were public. The queue is now sanitized and control state is gitignored/private; past commits remain public. The exposure record is `docs/testing/source-intake-control-exposure.md`; rotate before reusing exposed controls. |
| PF-03 | S2 | Medium | High for classifier behavior/current cohort; limited for historical 52 membership | Decision-needed | Generic complete HTTP 200 can classify as `Found` (`lib/classifier.js:559–574`). Current cohort is explicitly 56 active, non-manual `status_code` entries; the historical 52-source rule remains unreconciled. Make no accuracy claims; classifier/source owners. |
| PF-04 | S2 | Conditional on deployment topology | Medium | Decision-needed | Client-IP trust depends on `CF_FRONTED`/`TRUST_PROXY`; checked-in Render config is not proof of the deployed hop chain (`lib/request.js:5–27`; `render.yaml:30–33`). Verify the actual trusted chain and Cloudflare rule; deploy owner. |
| PF-05 | S2 | High | High for the test-harness race; exact historical child outcome unavailable | Fix-now, corrected locally; operator review/merge pending | The old helper resolved on child `exit` before stdout/stderr were guaranteed drained, so a committed child's result could be missed; the failed run logged only `5 !== 6`. It now waits for `close`, captures child failure causes, and fixes the concurrency test clock while retaining exact cap assertions (`test/guarded-census-budget.test.js:20–65, 112–160`). Focused suite passed 8/8 and the host-cap test passed 20/20 isolated local runs. #82's existing CI remains mixed; no rerun was triggered. |
| PF-06 | S2 | High for attempted post-deploy verification | High | Fix-now | #84’s green CI did not fix the Cloudflare rule or census-budget root cause. Require the actual rule fix and a valid post-deploy proof; deploy/census owners. |
| F-01 | S2 | High | High | Fix-now (PR #86, pending) | Automatic dork lookup sends the target to an external search path at scan start/finish (`script.js:1498–1505, 2187–2203, 2330–2341`; `lib/routes/dork-search.js:29–41, 174–186`). Make lookup explicit and disclose the destination. |
| F-02 | S2 | Medium | High | Fix-now (PR #86, pending) | Privacy wording says pinned URLs/captures are never sent, while pin preview and confirmed paid capture transmit selected data (`privacy.html:38`; `script.js:894–900, 1088–1104`; `lib/routes/page-tools.js:229–270`). Correct the claim; paid backend remains deferred. |
| F-03 | S2 | Medium | High | Fix-now (PR #86, pending) | SSE interruption is rendered as 100% complete rather than partial/interrupted (`script.js:2292–2296, 2330–2337`). Preserve results and distinguish it from server `done`. |
| F-04 | S3 | Medium | High | Accept-and-record; rebuild held | The 25 MiB total is not a hard cap, character lengths are treated as bytes, and final IndexedDB failures are silent (`script.js:480–489, 531–556`; helper `lib/pin-persistence.js:2–24`). PR #86 updates wording; enforcement remains part of the held rebuild. |
| F-05 | S3 | High | High | Accept-and-record; rebuild held | Export omits screenshot bytes and has no import/round-trip (`script.js:1324–1360`); the offline fixture reproduced the missing archive content. |
| F-06 | S3 | High | High | Fix-now (PR #86, pending) | Current social-image alt counts are stale at 2,977/2,933/44 while current totals are 425/382/43 (`blog/maintaining-a-source-catalog.html:10–12, 38–40`). PR #86 changes metadata and the count test. |
| F-07 | S3 | Medium | High | Fix-now (PR #86, pending) | Note title/editor have no visible keyboard focus after later CSS overrides (`styles.css:78, 2292–2343`). |
| F-08 | S3 | Medium | High | Fix-now (PR #86, pending) | `NOT FOUND` and note-placeholder contrast are below 4.5:1 (`styles.css:983–984, 2343–2346`). |
| F-09 | S3 | Medium | High (UI); paid backend deferred | Fix-now (PR #86, pending) | Staging can reveal the paid panel when both flags are off; per-pin controls remain visible, and the selector does not explain the 10 MiB ceiling/`until-decision` (`script.js:292–345, 1004–1015, 1080–1087`; `lib/routes/billing.js:128–135`). PR #86 hides disabled UI and updates copy; backend remains deferred. |

No other material findings were established for the lab review controls, current result-label separation, current status-count computation, or the four-asset drift gate. No finding is inferred from missing live probes.

## Operator decisions, batched with recommendations

1. **Paid go/no-go:** remain disabled. Recommendation: no enablement until the deep-pass S1/S2 gates are resolved and the operator explicitly approves.
2. **Source-intake controls:** the private/sanitized boundary is implemented locally. Recommendation: operator-review and merge this change; rotate every previously exposed control before any further testing, and do not rewrite history without explicit approval.
3. **Bare-status sources:** the current 56-source active/non-manual cohort is now reproducibly defined; the historical 52 remains unresolved. Recommendation: suspend accuracy claims and keep source-specific disposition open until the original cohort membership is recovered or reconciled.
4. **Ingress/deployment trust:** confirm actual proxy hops and runtime flags, including whether Cloudflare is in front. Recommendation: document the exact trust chain and verify the corresponding origin rule; do not infer runtime state from `render.yaml`.
5. **Census proof:** decide the owner and acceptance criteria for #84’s unresolved root cause. Recommendation: close the Cloudflare rule and test root cause before treating the green harness as completion.
6. **Phase 5 fixes:** operator review/merge of #86 remains outstanding. Recommendation: use the open PR’s requested defaults; do not treat the PR or local tests as deployed until merged and checked.
7. **Case-file contract:** rebuild stays on hold. Recommendation: carry the ranked gaps without implementation until the operator reopens scope.
8. **Phase 2 refactor/dead-script cleanup:** decide priority separately from release gates. Recommendation: defer as bounded maintenance work; inventory dependencies before retiring any scripts.
9. **Lab schedule:** wait for the next scheduled post-#66 run. Recommendation: evaluate that run at its pinned app revision; do not manually dispatch it as part of this review.
10. **Falsification run:** no approval/date was supplied; the tracked brief says the designed run is not approved (`docs/briefs/move-probe-nightly-to-github-actions/probe-github-nightly-brief.md:102`). Recommendation: keep it unrun until the operator explicitly approves the scope and pins.

## Optimization candidates

| Candidate | Expected gain | Risk | Regression test |
|---|---|---|---|
| Batch status/stat/filter refreshes or maintain incremental counts instead of six full-array passes per result. | Reduce estimated ~543,150 simple item visits on a 425-result stream and improve render smoothness if profiling confirms user-visible cost. | Counts can drift when verdicts change, filters update, or a stream is interrupted. | Offline 425-result fixture asserting exact counts/filters before and after a client-side verdict change and partial completion. |
| Preserve the current first-load payload and all-four-asset drift gate. | Avoid transfer regressions and stale generated bundles. | A future page-loaded minified asset could be omitted from the gate. | Assert every minified asset referenced by page HTML is generated and included in CI drift comparison. |

## Contradictions and unverifiable inputs

- The supplied Phase 4 census says 52 bare-status sources. The current catalog definition `checkMethod === "status_code" && !defunct && !undetectable` yields 56 active automatic entries (65 total status-code entries). The historical 52-source membership is still not reproducible; do not make accuracy claims from either count.
- The failed #82 run logged only the host-cap assertion (`5 !== 6`), not per-child results, so the exact historical child outcome cannot be proven. The local harness fix addresses the identified `exit`/stdio-drain race and isolates clock safety from atomic-cap testing; the existing CI result remains mixed and was not rerun.
- The supplied Phase 2 ledger refers to a 66-file brief index. At this pin, PR #78 changed four paths and `docs/briefs` has 64 tracked files. The historical “66” scope is ambiguous; retain it as an unreconciled ledger count, not a current inventory.
- The checked-in Render manifest sets `TRUST_PROXY=1`, while actual service configuration and the production Cloudflare/origin path were not accessible. This does not prove the live service uses that manifest or that the Cloudflare rule is correct.
- The scheduled lab run after #66 has not occurred; the last visible run is pre-merge. The failure on that run is not attributed to the fixture fix.
- The extractor is verified on ordinary scan results, but the broader capture-specific path is not; paid backend inspection is explicitly deferred.
- Historical Phase 1–4 and paid deep-pass registers were unavailable. Original IDs, exact original severity/confidence wording, and any items omitted from the supplied ledger cannot be reconstructed here.
- Phase 5’s offline suite result (590 passed, 2 skipped) is from the prior implementation work, not PR #86 CI. At this review point #86 has no checks. The prior dependency install also reported six npm audit findings (five moderate, one high); those findings were not package-triaged here.
- Browser-measured render cost, real-device keyboard/contrast checks, deployment/proxy logs, live paid cookies/retention, and current runtime secret values were not verified.
- No falsification run was approved or executed; its authorization and date remain an operator input.

## Inputs required for the next consolidation/closure pass

- The missing full-system plan and Phase 1–4 registers, including original finding IDs and dispositions.
- The 13 Dec paid deep-pass register and authoritative paid capture/read-limit/consent/retention acceptance criteria.
- Operator review/merge of the local PF-02/PF-05 residue changes; rotation of exposed controls before any further intake tests.
- Resolution evidence for #82’s mixed CI result and #84’s Cloudflare/census root causes.
- Post-merge CI and operator disposition for #86, plus the first scheduled post-#66 lab report.
- Historical membership criteria reconciling the 52-source report with the current 56-entry cohort, and a decision on the five named source gates.
- Deployment owner confirmation of the live proxy chain, runtime flags, and origin rule.
- Operator disposition of the held case-file rebuild.
