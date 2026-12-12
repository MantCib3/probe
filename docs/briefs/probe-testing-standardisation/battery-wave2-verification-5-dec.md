# Battery and wave-2 verification — 5 Dec 2026

Verified by Muse from the merged staging tip `a2fcf92` (PR #14 full-page storage + PR #15 testing templates, both merged 5 Dec 2026). Sources: `docs/testing/battery-v1.md`, `template-c-paid-admission.md`, `template-d-classifier-change.md` read from staging via the GitHub connector; PR #14 and PR #15 file lists; the approved plan v1.3 on file (`~/workspace/your_files/probe-testing-standardisation-plan.md`, SHA-256 `7928ecbf…`); the wave-2 design doc (`~/workspace/probe-engineering-review/falsification-wave-2-design.md`).

## 1. Battery doc vs plan v1.3 — VERIFIED FAITHFUL

The committed `docs/testing/battery-v1.md` (battery v1.0) copies plan v1.3's steps faithfully. Checked, step by step:

- **Step 1** — ≥5 known positives, ≥2 verified inside the ≥5; "verified" = registry-reviewed ≤30 days or live-confirmed; a list-claimed username alone is NOT verified. Matches v1.3.
- **Step 2** — 3 negatives (short, dotted/dashed, long/numeric); edge probe excluded; found-only as a tagged variant with "consistently in kind" defined (same verdict class: `unknown`, `blocked`, or error); a clean `not_found` disqualifies as found-only. Matches v1.3.
- **Step 3** — fixture is a soft-404 body captured from the source, not a generic identical-200 page. Matches v1.3.
- **Step 4** — blocked-is-never-`not_found` with the `notFoundStatus` exception (Peerlist precedent); verified at `2d2baf7`, re-confirmed at `bd25e84`; PR #13 inertness stated; bare 500 stays `unknown`. Matches v1.3.
- **Steps 5–7** — redirect check; size check with `hold` + named follow-up; 3 runs free / 2 runs paid. Matches v1.3.
- **Steps 8–11** — Zyte control, Stats reconciliation, false-positive check, paid recall (3 positives; 3/3 stated as a vacuous 100% bound). Matches v1.3.
- **Step 12** — economics: aggregate gate + per-source rule (a 0% source is not admitted even if the aggregate passes); dollar figures private, not written in the doc; admission battery cost excluded. Matches v1.3.
- **Step 13** — regression scope is the union (adapter shape OR `checkMethod`); siblings run as replay against the frozen corpus. Matches v1.3.
- **Pipeline** — protected path covers script, spec, fixtures, config AND check workflow; pinned hash compares against the PR base branch (staging); stage 3 `hold` exit with owner + revisit trigger; demotion with one canary per egress path, a discounted night pauses (not resets) the 3-count, only `drifting` counts, stale positives re-validated. Matches v1.3.
- **Versioning** — battery and plan versioned separately; major = change to what passes/fails; minor = new step/field, clarification, or reference correction; patch = wording only; patch/minor does not invalidate admitted sources, major flags them for re-verification. Matches v1.3.
- **Bounds** — independence limit stated honestly (repeated runs test stability, not coverage); nightly tightens only via fresh handles (one new high-entropy negative per free-path source per night, shape rotated, lab DB). Matches v1.3.
- **PR #10 mapping** — all 7 intake gates mapped to battery steps/governance. Matches v1.3.
- **Template C** — fee-coverage definition ("measured per-source supplier cost plus payment fees is covered by the approved price and margin"), private fee schedule fields, rate card private, step-12 economics fields, attempt cap set per batch by the operator. Matches v1.3.
- **Template D** — 663 entries pinned ("at this staging pin, the catalog has 663 entries"); pass criterion "no verdict changes except the intended ones"; classifier hash via the lab runtime fingerprint with `git hash-object lib/classifier.js` fallback; corpus manifest (entry IDs, capture date, corpus SHA-256); corpus in the operator workspace, repo carries only the manifest; deliberate blocked/5xx/redirect fixtures required; exact corpus-hash recipe (sorted file list, per-file SHA-256, hash of that text); intended-verdict-changes field. Matches v1.3.

## 2. The v1.4 problem — the battery doc claims a plan I do not have

The battery doc opens: **"This battery is first issued with PROBE testing standardisation plan v1.4"**, and states the plan SHA-256 as `d4b960349523e6b370a2e9f78cf8cb341a1ef6c89af507199a5f72270ccc2f3b` (computed on the LF-normalised file).

That hash is exactly the one Copilot reported. So Copilot did work from a plan v1.4 — it is real, and it lives on the laptop. It is **not** in this workspace: the plan on file here is v1.3 (SHA-256 `7928ecbf9c0774fe9cc60b775b66ce63be0263b685837870a4de861958fcbcf6`), and a full-workspace search found no v1.4 plan and no occurrence of the v1.4 hash.

Consequence: the battery doc's steps match v1.3, so the bar it states is the v1.3 bar — but I cannot verify what v1.4 changed from v1.3, or whether the battery doc was derived from v1.4's steps rather than v1.3's. If v1.4 changed the bar (a major bump), the battery doc may state a different bar than the approved v1.3. If v1.4 is only clarifications (minor/patch), the content is the same and only the version label is wrong.

**Needed:** the v1.4 plan file from the laptop, so the v1.3 → v1.4 diff can be checked. Until then, treat the battery doc as "content matches v1.3, version label says v1.4, v1.4 content unverified".

Not independently verified here: the committed battery spec SHA-256 Copilot reported (`39b50f8e532f63f8fb488e6fbeb0681cba9b62d0ca053a7114c52cb4a81bae34`). The content was read and compared; the hash itself was not recomputed from the committed blob.

## 3. Wave-2 re-pin to `a2fcf92` — classifier and catalog unchanged; fingerprint changed

Staging moved twice tonight: PR #15 (docs only) then PR #14 (code). Verified from the PR file lists:

- **PR #14 files:** `STAGING.md`, `lib/billing/zyte.js`, `lib/lab-body-capture.js` (new), `lib/probe-engine.js`, `lib/routes/staging.js`, `lib/source-benchmark.js`, `server.js`, `staging-probe.js`, plus 4 test files. **No `lib/classifier.js`, no `sites.json`.**
- **PR #15 files:** only the 5 `docs/testing/` files.

Therefore, between `bd25e84` and `a2fcf92`:

- **`lib/classifier.js` is unchanged.** The Wellfound `positiveIdentityMarkers` change from PR #13 is still the latest classifier change, and it remains behaviourally inert for all 12 falsification sources.
- **`sites.json` is unchanged.** All 12 falsification sources' catalog entries are unchanged, and the catalog SHA-256 stays `aece95f1…` (full `aece95f1d8ef01c513b11e252e0c9fa5386803f082746a9f645d7a7e4cfe9eed`).
- **The §2.4 pooling justification holds** for `a2fcf92`: no intervening change touches the found / not_found boundary for any of the 12 sources. PR #14's engine change preserves the classifier input (capture uses the original first-32 KB input; the verdict does not change).

**But the runtime fingerprint has changed.** The fingerprint is SHA-256 over `server.js` + every `lib/**/*.js` in sorted order, and PR #14 touched `server.js`, `lib/billing/zyte.js`, `lib/probe-engine.js`, `lib/routes/staging.js`, `lib/source-benchmark.js`, and added `lib/lab-body-capture.js`. The §7.5 fingerprint gate (which requires `b3286c8b…`) **will fail** at `a2fcf92`.

**Needed before wave 2 runs Monday:** the design doc (§7.1, §7.4, §7.5) and the kit (`probe-run.js`, `score.js` pin allowlist) re-pinned to `a2fcf92` with a newly computed runtime fingerprint. The fingerprint must be computed from a checkout at `a2fcf92` (Copilot on the laptop, or the lab's fingerprint tooling) — it was not computed here, because the exact byte-concatenation recipe is not written down in the design doc beyond "SHA-256 over `server.js` + every `lib/**/*.js` in sorted order", and a wrong value would be worse than none.

## Bottom line

- Battery doc content: **verified against v1.3, faithful**. Version label says v1.4; the v1.4 plan file is missing — send it and the check can be completed.
- Wave 2: **pooling holds at `a2fcf92`, but the fingerprint gate needs a new value**. Do not run wave 2 on Monday until the design is re-pinned with the recomputed fingerprint.
