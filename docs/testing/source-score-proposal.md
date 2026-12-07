# Source scoring: initial operator review proposal

`lib/source-score.js` exports the pure `scoreSource(observations)` helper. It
does not fetch data, change state, or admit, disable, or remove a source.
Scores are a prioritization aid, not evidence that an admission or safety
gate has passed. All pruning remains an explicit operator decision.

## Observations and calculation

All fields are optional or null when unknown. Objects supplied must contain
the fields below; counts are nonnegative safe integers. Unrecognized fields,
inconsistent counts, and non-finite numbers are rejected. Use the same
observation window for comparisons and keep its dates and provenance outside
the helper. Do not infer missing data from a lack of observations.

| Input | Component (weight) | Calculation, from 0 to 100 |
| --- | --- | --- |
| `activityUserCount` | activity (10) | `100 * min(1, log1p(count) / log1p(100000))` |
| `realSearches: { hits, misses }` | hit rate (25) | `100 * hits / (hits + misses)` |
| `lightChecks: { passed, failed }` | light checks (20) | `100 * passed / (passed + failed)` |
| `reliability: { successes, failures, p95LatencyMs? }` | reliability (15), latency (10) | success percentage; latency is 100 at or below 1s, falling linearly to 0 at 10s |
| `metadata: { availableFields, knownFields }` | metadata (10) | `100 * availableFields / knownFields` |
| `cost: { kind: 'free' }` or `{ kind: 'paid', usd, searches }` | cost (10) | free is 100; paid is `100 * max(0, 1 - usd / searches / 0.01)` |

Real search hits and misses are definitive results from real searches only;
exclude unknown, blocked and errored outcomes rather than calling them misses.
Reliability successes and failures count actual attempts, including failed
attempts; define failure consistently, and calculate p95 latency from
successful attempts in the same window. Supply latency only with at least one
success. Metadata counts refer to the same explicitly enumerated fields and
knownFields is the number assessed, not the total of unknown fields. Paid cost
is total USD attributable to the supplied paid searches; free must be known,
not assumed. Paid cost with zero searches must be zero and is unscored.

Each component with a zero denominator is missing, not zero. Missing
components are excluded and the remaining weights are renormalized. The
returned `coverage` is the sum of observed weights, from 0 to 100;
`score` is null at zero coverage. Component values and score are rounded to
two decimals, after aggregation. Sample counts are returned separately.
Scores with different coverage or small samples are not directly comparable.
An observed zero user count or zero hit rate is meaningful, unlike missing data.

## Initial thresholds and cadence

As a tentative starting point, review monthly using a trailing 90-day window;
also review after repeated light-check failures. Flag scores below 40 for
investigation, 40–69 for routine review, and 70 or above as lower priority.
Only use these bands when coverage is at least 70 and there are at least 100
definitive real searches, 4 light checks, and 100 requests, including at least
20 successful requests for p95; otherwise label the evidence insufficient.
For paid sources also require at least 100 paid searches. These are review
priorities, not automatic actions or a substitute for existing safety gates.
Operators should inspect uncertainty, traffic mix, trends, availability and
cost before deciding whether to retain or propose pruning; recalibrate the
weights and thresholds after three monthly reviews.
