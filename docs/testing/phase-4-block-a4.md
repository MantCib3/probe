# Phase 4 Block A4 — opt-in engine scan wave

## Behavior

- Normal `/api/check` scans exclude engine-backed and promoted engine sources by default. Regular sources in the `forum` category remain in the normal wave.
- The search-page checkbox **Include engine sources (second wave, after standard sources)** is unchecked by default. Checking it adds `include-engines=1` to that scan only.
- An opted-in scan keeps one scan-capacity reservation and the existing concurrency and per-probe deadline for both waves. The engine wave begins only after every normal source result has completed. SSE `start`, `phase`, `result`, and `done` totals cover the combined plan.
- Quick-check and local lab-probe source selection explicitly removes engine sources; the scan checkbox does not affect either endpoint.
- A found result from a `found-only` engine carries a visible **not verified** label. This does not change result classification or the forum category filter.

## Code-derived latency bound

The configured scan concurrency is 20 and the per-probe deadline is 15 seconds. The current scan catalog contains 318 normal sources (274 automatic and 44 manual); all 318 are included in the default scan. The normal wave has `ceil(318 / 20) = 16` deadline-sized batches (240 seconds). Assuming each eligible engine instance contributes one scheduled source and no requests are retried, the additional wave is:

| Engine instances | Engine batches | Engine-wave bound | Combined scan bound |
|---:|---:|---:|---:|
| 250 | `ceil(250 / 20) = 13` | 195 s | 435 s (7 min 15 s) |
| 950 | `ceil(950 / 20) = 48` | 720 s | 960 s (16 min) |

These are conservative code-derived bounds assuming every probe consumes its full deadline; they are not observed production latencies. One scan continues to occupy exactly one of the existing four global active-scan slots while both waves run. Source-host scheduling can affect actual completion time; the request deadline and global scan-capacity rules are unchanged.

## Local verification

`node --test test/scan-waves.test.js` passed 4/4 tests. The two-worker ordering fixture completed in 1.2 seconds; its engine wave started only after all four normal sources finished. The 250/950 cases use the 318-source scan catalog and confirm aggregate plan totals of 568/1,268 respectively, with no over-counting. These fixtures use local promises only and send no network requests.
