# PROBE Standard Test Battery v1.0

**Battery version: v1.0**. This battery is first issued with **PROBE testing standardisation plan v1.4**. The plan SHA-256, computed on the LF-normalised file with `tr -d '\r' < probe-testing-standardisation-plan.md | sha256sum`, is:

`d4b960349523e6b370a2e9f78cf8cb341a1ef6c89af507199a5f72270ccc2f3b`

Every report must record the battery version, the **spec hash** (SHA-256 of this battery spec document as committed, computed from the committed blob so line endings cannot change it: `git show <commit-sha>:docs/testing/battery-v1.md | sha256sum`, where `<commit-sha>` is a full commit SHA), and the **script hash** (hash of the executable battery script, computed the same way from its committed blob), recorded next to the content hash that already binds test evidence to approval. A pass under v1 is distinguishable from a pass under a later version, and from a pass run with a different script.

## Version-bump rule

The battery and plan are versioned separately: this battery is v1.0 and it is derived from plan v1.4.

Any change to the battery or the plan creates a new version of the thing that changed:

- **Major** (`v2.0`, `v3.0`, ...): a change to what passes or fails — a step's pass/fail bar, a threshold, a bound, or the run order.
- **Minor** (`v1.1`, `v1.2`, ...): a new step or field, a clarification that does not change the bar, or a correction to a reference.
- **Patch** (`v1.2.1`, ...): wording only, with no change to meaning.

The battery spec document states its own version, the plan version it was derived from, and the plan SHA-256. A report must record the battery version it ran under plus the spec hash, which pins the exact content. A pass under one version is not a pass under another.

A patch or minor bump does not invalidate sources admitted under an earlier version. A major bump invalidates those admissions: sources admitted under the old bar are flagged for re-verification under the new bar.

Never hash the working copy or embed the spec hash in this document: that is circular.

## What the battery proves

This battery is a smoke test, not a guarantee. With 3 negatives over 3 runs (9 trials) and zero failures, the 95% upper bound on the false-found rate is roughly 3/9 — up to about 33%. For paid sources (3 negatives over 2 runs, 6 trials) it is roughly 3/6 — up to about 50%.

These bounds assume the controls are representative of the handle space and that the trials are independent. They are not, strictly: repeated runs on the same fixed handles are the same samples repeated over time, which tests stability, not coverage of the handle space. The bound is a stability bound on those handles, not a guarantee about unseen handles.

The battery catches gross failures: a rule that fires on everything, a rule that never fires, a soft-404, or a blocked page misread as `not_found`. It does not prove a low false-positive rate. Do not present a pass as a guarantee.

The nightly tightens the false-found bound over time only insofar as it adds fresh handles. Each nightly run adds one newly generated high-entropy negative per free-path source, with the shape rotated, and stores it in the lab DB: new samples, not repeats of admission handles. Without fresh handles, the nightly only re-tests the same handles and the bound does not tighten.

The nightly does not tighten the recall bound. It re-runs the same positives and generates no fresh positives. Tightening recall needs fresh verified positives added to the control registry by operator review. Paid sources need a separate operator spend decision for fresh paid controls.

For paid recall, 3 positives with zero misses give a bound of roughly 3/3 — up to 100%, so the paid recall check says nothing definitive.

## Control construction and run order

Negative control handles must be high-entropy (random, format-valid) and varied in shape across the controls. Do not verify each control handle is known not to exist before running it: that is circular, because a site that cannot say "not found" cannot confirm absence. Use high-entropy handles so a collision with a real account is unlikely, and state the residual collision risk in the report: a collision would return `found` on a negative and fail the source. This risk is a false failure, so the battery errs on the side of rejecting.

That risk is not uniform across shapes: short handles collide with real accounts far more often than long ones. Short handles must be generated with maximum entropy for their length and must not match any known account for the source. Check the control registry before running: if a short handle matches a known account, regenerate it.

Run order is interleaved; do not run all positives and then all controls. The battery ends with a positive re-check: the positive must resolve `found` again after the controls have run. Without a fixed order and shapes, results are not comparable across rounds.

Admission handles are fixed across admission runs: use the same handles for all runs so the runs are comparable.

A fixed negative can later become a real account. If a negative control returns `found`, verify whether the handle is now a real account. If it is, regenerate the negative and do not count it as a source failure. If it is not, it is a false positive and the source fails.

## Battery steps

One fixed battery runs every source or change in the same order, with the same pass/fail bar. Nothing is added to the catalogue or paid allowlist without clearing it.

### 1. Positive controls and positive recall

For a new source, use at least 5 known positives per source, spread across the three runs (for example 2+2+1), of which at least 2 are verified positives that resolve `found`.

The at least 2 verified positives are included inside the at least 5 known positives; they are not additional. This measures false `not_found`: a rule that says "missing" for a real account must fail.

A positive is verified and a handle is known only if it is in the control registry as a reviewed positive (human-reviewed and no more than 30 days old), or it was confirmed by a live check that returned `found` with the expected profile.

A username claimed only by Sherlock, Maigret or WMN is not a verified positive. These lists go stale, and a stale positive looks identical to a rule failure.

The recall check is a smoke test: 5 positives with zero misses still allows a false-`not_found` rate up to about 60%, roughly 3/5. The nightly re-runs the same positives as a stability check and does not tighten this bound.

### 2. Negative controls

Use 3 format-valid, high-entropy handles covering three shapes:

- (a) short
- (b) dotted or dashed
- (c) long or numeric

They must never resolve `found`. A `found` on a negative is a false positive and fails the source.

Run a fourth handle as an `edge` probe, using a near-real or reserved handle. Exclude the edge probe from the verdict. Reserved words are forbidden in the admission test because they may legitimately redirect or error; the edge probe tests edge behaviour only.

For a full conversion, the 3 negatives must resolve `not_found`.

For a found-only conversion, the 3 negatives may resolve `unknown` or an error, but they must fail consistently in kind. Kind means verdict class: `unknown`, `blocked`, or error, including timeouts and request errors.

All 3 negatives must return the same kind in every run. The kind must be the same across all runs as well as within a run. A mix of kinds, within a run or between runs, is inconsistent and the source does not qualify.

A clean `not_found` on any negative disqualifies the source as found-only: it is a full-conversion candidate instead, or the controls are inconsistent.

The positive must resolve `found` again after the controls. Found-only is a tagged variant of this step within the single battery, with explicit criteria. Mark found-only sources in the catalog so nobody mistakes `unknown` for `not_found`.

### 3. 200-for-everything fixture

Provide a test page that returns HTTP 200 with identical content for any handle. The rule must not resolve `found` for that fixture.

The fixture must be a soft-404 body captured from the source itself, using its actual "user not found" response or equivalent, and served locally. Do not use a generic identical-200 page. A generic page lacks the source's marker, so a marker-based rule passes it trivially and the test proves nothing.

Fixtures come only from the random negative handles in step 2, never from a real account. Before commit, sanitise a captured body: replace every occurrence of the capture handle with `<handle>`. Run the operator-side check in the operator workspace against the control registry handle list, which is not in the repository. The fixture must contain no control handle, no `@`, and no profile URL.

This step is distinct from step 2's negative controls on the actual site. It tests whether the rule fires on a page that says "yes" to everything while looking like the source's own not-found page.

For engine pilot fixture evidence, when the source returns hard 404s instead
of a soft-404, the gate also accepts a sanitized, source-derived B1 negative
capture with HTTP 404 and the observed known-positive HTTP 200/found contrast.
The absence record must include the sanitized capture's SHA-256 and a capture
time within 35 days, not in the future. Blocked-response and lost-identity
redirect records are optional, but must be valid if supplied. The 32 KB marker
position remains required. This alternative does not replace the local
200-for-everything fixture above for the general battery.

### 4. Blocked-is-never-`not_found`

A challenge, 403, 429 or 5xx is `blocked` or `unknown`, never `not_found`, except where the catalog explicitly declares a `notFoundStatus` for that source.

The Peerlist precedent is `notFoundStatus: 500`: the classifier checks that field first, and a 500 on Peerlist returns `not_found` with reason `site_specific_not_found_status`. This is a catalog-level rule, and it is recorded with the caveat that it cannot distinguish an outage 500 from a genuine absent-user 500.

Verified at staging `2d2baf7` and re-confirmed at `bd25e84`: the JSON-predicate check (`classifyJsonResponse`) in `lib/classifier.js` runs only inside the `expectedStatus` branch, when the status matches `expectedStatus`, and the `sc === 200` branch. A 500 never reaches it: it falls through to `unhandled_status_500` → `unknown`. The classifier changed between those pins (PR #13, Wellfound `positiveIdentityMarkers` support), and that change was verified as behaviourally inert for Peerlist: only Wellfound carries `positiveIdentityMarkers`, and Peerlist does not. The mechanism statement holds at `bd25e84`.

A structured-predicate exception for 5xx matching the JSON body is not how Peerlist works today. Implementing it would require a classifier change prohibited in the paid brief and governed here by Template D. It is a future classifier change, not part of the battery today.

Add a test: a bare 500 with no `notFoundStatus` declared must stay `unknown`, not `not_found`.

### 5. Redirect check

A redirect that loses the username returns `unknown`.

### 6. Size check

The marker the rule depends on must sit inside the 32 KB read cap. If the marker sits past 32 KB, the source is `hold`, not admitted and not rejected, with a named follow-up: full-page storage, when implemented, or a rule change that finds a marker within the cap. Record the follow-up against the source. "`hold`" is an outcome only when the follow-up is named; "flagged as needing full-page storage" alone is not an outcome.

### 7. Runs

For free-path sources, perform three runs at least 1 hour apart, and all runs must pass.

For paid sources, perform two runs: the initial verification plus one spaced re-run at least 1 hour later. Three runs would triple Zyte cost and are not accepted for paid sources. The spaced re-run is the paid stability check.

### 8. Zyte HTTP control

For a paid source, run the same battery through Zyte (HTTP), with a sequential control: run the control only if the positive was found.

### 9. Stats reconciliation

For every paid attempt, reconcile unique tags and record cost.

### 10. Paid false-positive check

No paid control may resolve `found`.

### 11. Paid recall

Paid sources get two runs and each positive is a Zyte attempt. Use 3 known positives, spread across the two runs: 2 in the first run and 1 in the re-run. The check costs at most 3 Zyte attempts and is counted within the attempt cap.

3 positives with zero misses gives a bound of roughly 3/3 — up to 100% — which says nothing definitive. Paid recall is a smoke test only.

The nightly does not tighten it because it generates no fresh positives. Tightening recall needs fresh verified positives added by operator review.

### 12. Economics

Check the resolve rate and cost per resolved source against the private cost cap and price floor, according to the paid brief's kill thresholds: resolve rate at least 25% aggregate and cost per resolved source no more than 30% of the intended price.

The cost cap, price floor and intended price are private product unit-economics targets in the private rate card and paid brief, and are not written here or in the battery document.

Exclude the cost of running the admission battery itself. It is a one-time verification cost, not a per-resolved-source cost.

The 25% threshold is aggregate and can hide a source at 0%. A source that resolves 0% of its battery attempts is not admitted even if the aggregate passes.

The per-source rate decides the paid list. Use at least 20 attempts per source for ongoing measurement; the battery's own small sample is a smoke check, not the 20-attempt bar.

### 13. Rule-change regression

For a rule change on an existing source, run the same battery on the changed source and a regression check that sources sharing the same `requestAdapter` shape or `checkMethod` still pass.

The catalog has adapters but no engine field. Define regression scope as the union: a source is in scope if it shares the adapter shape OR the checkMethod.

Siblings run as replay against the frozen corpus, not live, because a live regression is non-deterministic. Apply the same bar as Template D: no verdict changes except the intended ones.

A source that fails any step stays out. The battery is identical whether the source came from intake, Sherlock, Maigret, WMN or a rule comparison.

## Pipeline

The battery is a fixed production line. Each stage has one owner and one exit criterion.

**The inspector is separate from the builder.** The battery is an executable script in the repository, versioned, and the builder cannot edit it in the same PR that adds or changes a source. A PR that adds a source must pass the battery script without modifying it.

**Enforcement:** the protected path covers the battery script, the spec document, the fixtures, the config and the check workflow, not the script alone. Otherwise the builder can edit fixtures or the workflow to make the battery pass. Enforcement is a pinned battery hash that the PR check compares against the PR base branch (staging for staging PRs, not `main`, because PRs target staging). CODEOWNERS alone is weak in a solo repository where the operator is the only reviewer, so a mechanical hash check is required. The first script itself is written by the builder and needs review once, by the operator or by Muse, before it becomes the enforced standard.

1. **Intake.** Owner: whoever proposes it. A candidate arrives from a list, research or a rule comparison and is logged with its source, URL pattern and rule. Exit: the candidate is in the queue with evidence attached.
2. **Verify.** Owner: the battery script, run by Copilot but not editable by Copilot in the same PR. Exit: pass with evidence or fail with the reason recorded.
3. **Review.** Owner: the operator. Exit: admit, admit as found-only, `hold`, or reject. A `hold` from step 6 is recorded against the source with the named follow-up and owner (the operator). The revisit trigger is completion of that follow-up, such as full-page storage or a new rule proposal. The source then re-enters at stage 2. A `hold` is neither rejection nor admission.
4. **Merge.** Owner: Copilot. The admitted source is committed, one commit per source, count files are regenerated, and a PR is opened against staging. Exit: a PR the operator can merge.
5. **Deploy + confirm.** Owner: the nightly. After merge, the next nightly is the production check. It uses the source's known positives and negatives and considers success when it returns the expected verdict on those controls. Controls are in the private lab DB behind `/lab`, confined to the lab and never written to the public repository or public report. Nightly state persists to the private `nightly-state` branch in the private probe-lab repository, not the public probe repository. Confirm it never holds handles outside that private repository. Local and GitHub egress are not production egress, so the nightly is a proxy for production, not proof of it. Exit: the source decides correctly in the nightly or is flagged.
6. **Demote (proposal, not automatic).** Owner: the operator after a demotion proposal. Positives go stale, as with claimed usernames that have stopped existing. If a source fails the nightly 3 consecutive times, meaning it does not return the expected verdict on its controls, open a demotion proposal for the operator. The operator decides whether to demote it to `unknown` for re-review or `defunct` if the site is confirmed dead.

Demotion never changes the catalog itself, because the operator's go-ahead is required before any write. Three consecutive failures cannot distinguish a dead source from a bad night: GitHub egress blocks or provider outages could flag healthy sources. Record the failure kind for each run and include a canary source that should always pass.

One canary cannot cover three egress paths, so use one canary per path: GitHub Actions, laptop and Zyte. Discount a night for a path only when that path's canary failed.

The 3-count is per source and per path:

- A **counting failure** (`drifting`) increments the count: the source returned the wrong verdict on its controls on a night when the path canary passed and the positives were validated as below.
- A **passing night** resets the count to 0: the source returned the expected verdict on a night when the path canary passed.
- A **discounted night** pauses the count when the path canary failed.
- A **non-counting night** pauses the count for `blocked`, `observation_error` or `needs_seeding`, which indicate access, probe or data problems rather than rule failures.
- Discounted and non-counting nights neither increment nor reset the count.

Stale positives are re-validated by an independent check before a failure counts. Re-running the same rule on the same positive proves nothing. Use a human or browser check that the account still exists and do not use the rule under test.

If the positive is stale, do not count the failure and flag the source for re-seeding, not demotion.

No stage is skipped. A source that fails verification does not reach review, and a source the operator has not approved does not reach merge.

## PR #10 gate mapping

| Intake gate (PR #10) | Battery or governance |
|---|---|
| 1. Add with no approval → refused | Pipeline stages 3/4 governance: operator approval required before merge/write |
| 2. Approval with no test evidence → refused | Evidence rule: reports record battery version, spec hash and script hash |
| 3. Edit after testing → refused (hash mismatch) | Content-hash binding between evidence and approval |
| 4. Soft-404 fixture → must fail the negative control | Battery step 3, 200-for-everything fixture |
| 5. Flaky fixture → must fail repeatability | Battery step 7, fixed repeated runs |
| 6. Blocked fixture → must record `blocked`, not `not_found` | Battery step 4 |
| 7. Happy path end to end (propose → test → approve → add) | Pipeline stages 1–4 |

Gates 1–3 are governance and live in the pipeline and evidence rules, not in the battery. Gates 4–6 are battery steps 3, 7 and 4. Gate 7 is the pipeline itself. If a future intake gate has no row in this table, close the gap in the plan before running it as an unmapped check.

## Time measurement

Record machine time and human wait separately for the next two rounds. Machine time is the time the battery and verification actually take. Human wait is the time waiting for the operator's review and decision. Include both fields in the report, alongside battery version, spec hash, script hash and machine/human wait data.
