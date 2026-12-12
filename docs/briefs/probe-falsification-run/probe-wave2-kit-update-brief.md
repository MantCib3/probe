# Wave-2 kit update brief — pin the falsification kit to staging `a2fcf92`

**For Copilot, on the laptop. This brief is the kit update ONLY — it does not authorise the wave-2 run. The run itself still needs the operator's go-ahead and a date.**

## Source of truth

- Design doc: `falsification-wave-2-design.md`, **re-pinned 6 Dec 2026 to staging `a2fcf92`** (see the "Re-pin, third" note at the top and §7.1, §7.4, §7.5). If anything in this brief disagrees with §7.4 of the design doc, the design doc wins — stop and report the disagreement.
- Kit location (laptop): `C:\dev\probe\probe-falsification`. Edit the files there. The kit is not in any repo; do not copy it into one.

## The pin (exact values — copy verbatim)

- Staging commit: `a2fcf92828973748c364612469aa9bb532574557` (short `a2fcf92`)
- Runtime fingerprint (classifier SHA-256): `c198c493f099e9fa623c313385b6f2077f50d30d9ea0d5c9c8f9d7450202f088` (short `c198c493…`)
- Catalog SHA-256: `aece95f1d8ef01c513b11e252e0c9fa5386803f082746a9f645d7a7e4cfe9eed` (short `aece95f1…`)
- Server port for the wave-2 run: **3740**
- Run id / date (planned run day is Monday 7 Dec 2026): `RUN_ID = 'falsification-wave2-2026-12-07'`, `RUN_DATE = '2026-12-07'`. If the run date moves, change both together and record the new date in the report — do not leave them mismatched.

## Changes, file by file

### 1. `common.js`
- `RUN_ID`: `'falsification-2026-12-01'` → `'falsification-wave2-2026-12-07'`
- `RUN_DATE`: `'2026-12-01'` → `'2026-12-07'`
- `SOURCES` table: **unchanged** for the 12 sources.
- Alura oracle entry: add it (profile URL; absent = status 404 with the error JSON) **only if design §5.3 admits Alura**. If §5.3 does not admit it, leave Alura out of the table and say so in the report. Do not guess — read §5.3.

### 2. `probe-run.js`, `probe-retry.js`, `merge-retry.js`, `score.js` — add the `wave2` pin
Each of these four files allowlists pins `before | after` today. Add `wave2` to each:
- `probe-run.js`: add to the `PINS` table — `{ port: 3740, commit: 'a2fcf92828973748c364612469aa9bb532574557', classifierSha256: 'c198c493f099e9fa623c313385b6f2077f50d30d9ea0d5c9c8f9d7450202f088' }`. Keep the `before` / `after` entries untouched.
- `probe-retry.js`: allowlist becomes `before | after | wave2`; wave-2 port is 3740.
- `merge-retry.js`: allowlist becomes `before | after | wave2`.
- `score.js`: allowlist becomes `before | after | wave2`.
- `probe-run.js` and `score.js` must read the wave-2 pair file (`wave2-pairs.json`) instead of `verified-pairs.json` when the pin is `wave2`. `before` / `after` behaviour is unchanged.

### 3. `verify.js`
- Read `candidates-wave2.json` (Lists A + B + C) instead of `candidates.json`.
- Patterned names: apply the per-platform validity check (design §4.3) **before** the oracle call. Do not call the oracle on a name that fails the validity check.

### 4. `score.js` — implement the §6 rules
- Both analyses (fresh-build primary, pooled secondary), the re-probe gate (§6.3), critical-k lookup from Appendix A for the actual decided n, and the four strata (`wave1-primary`, `wave1-reserve`, `wave2-fresh`, `wave2-patterned`).
- The Wilson and exact-binomial functions already in `score.js` are re-used **unchanged** — they were verified against wave-1 design §1.3's table. Do not rewrite them.

### 5. `build-candidates.js`
- Extend it to emit `wave2-verified-absent-candidates.json` (all verified-absent pairs from wave 2, origin `falsification-wave2-2026-12-07`) for later import into the lab's `cases/candidates.json`.
- Same rule as wave 1: **do not import directly** — the laptop import step applies the lab's candidate schema. This brief does not include the import.

### 6. Artifacts directory
- Wave-2 output goes under `artifacts/<run-date>/wave2/` — the probe run, with `verification-wave2.jsonl`, `wave2-pairs.json`, `wave2-verified-pairs.json` and `spotchecks-wave2.json` alongside it.
- Results are never overwritten and never silently pooled across runs.

## Verification (before reporting done)

1. `node --check` on every file changed. All must pass.
2. `node probe-run.js wave2` with no pair file present must fail cleanly on the missing `wave2-pairs.json` (not on an unknown pin). `node score.js wave2` likewise. This proves the pin is registered and the file switch is wired.
3. Grep the four pin files for `wave2`, `3740`, `a2fcf92`, `c198c493` and confirm each appears where §7.4 requires it, and that no `before` / `after` value was altered.
4. Confirm `common.js` has the new `RUN_ID` / `RUN_DATE` and that the `SOURCES` table is unchanged for the 12 sources (diff it against the pre-change copy).

## Done-bar

Report back: the per-file diff (or a list of exactly what changed in each file), the `node --check` results, the grep confirmation from step 3, the `common.js` diff confirmation from step 4, and the Alura decision (added per §5.3, or left out with the reason). State the run date the kit is set for.

## Constraints

- No pushes, PRs, or merges. No writes to any repo. Read-only against GitHub.
- **Do not start a server and do not probe anything.** This brief is the kit update only. The run (design §7.3 steps 1–11) is a separate job and needs the operator's go-ahead and a date first.
- Do not run the probe while the 20:04 nightly is running — not applicable here, since nothing runs.
- If the design doc and this brief disagree, stop and report the disagreement — do not resolve it yourself.
