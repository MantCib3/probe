# Follow-up: per-source reasons for the found-only sweep's `untestable` label

**For Copilot. No re-run, no code changes, no catalog changes, no PR. This is a question about the sweep that already ran (branch `feat/found-only-sweep`, staging tip `a2fcf92`).**

## Context

The sweep report lists 34 sources as `untestable` with no reason per source:

Facebook, Unsplash, Quora, ProductHunt, Fiverr, Upwork, Etsy, Redbubble, eBay, Society6, Poshmark, Depop, Scribd, Genius, Pinterest, Buy Me a Coffee, VSCO, Anime-Planet, FACEIT, Fortnite Tracker, Playstation Network, CodeSandbox, Udemy, PCPartPicker, Quizlet, Avid Community, Beacons, Bookcrossing, Etoro, peoople (Creator), Pr0gramm, skeb, TF2 Backpack Examiner, Znanija.

The brief asked for a reason when a source does not meet the bar. The report does not give one.

## The ask

For each of the 34, state **one line: the reason it was marked untestable, and the evidence for that reason.** Use the sweep's own run log / session record — do not re-run the sweep or make new requests to recover a reason. If a reason cannot be recovered from the log, say so for that source instead of re-testing it.

The reason must be one of these, with the evidence named:

- **No verified positive in `confirmed-pairs.csv`** — state that the file was checked and the source has no pair there. Note: the operator's own check of the round 1 + round 2 research files (`probe-benchmark-hard-positives.csv`, `probe-benchmark-marker-positives-2.csv`) finds verified positives for about 30 of the 34 (e.g. Genius, FACEIT, Etsy, Udemy, VSCO, Buy Me a Coffee, Quora, Unsplash). If your reason is "no verified positive", reconcile it with that: were those positives not in `confirmed-pairs.csv`, or were they there and something else ruled the source out?
- **Positive(s) exist but do not resolve on the free path** — state what the free fetch returned for the positive control (blocked, challenge, timeout, unknown, redirect) and how many positives were tried.
- **Fewer than 2 verified positives** — state how many exist (1, or 0) and which bar this fails (the found-only bar needs ≥2 positives).
- **Other** — state it plainly with the evidence.

## Format

A table with one row per source: source, reason, evidence (what was checked, what came back). No handles or real account names in the report.

## Done-bar

- 34 rows, one per source, each with a reason and named evidence.
- Any source whose reason cannot be recovered from the log is marked as such, not re-tested.
- No code, catalog or PR changes. No new requests unless a reason genuinely cannot be recovered — and then say so first rather than re-running.

## Report back

- The table.
- Whether the "no verified positive" explanation holds against `confirmed-pairs.csv`, given the round 1 + round 2 files contain positives for most of these sources.
- Anything in the log that shows the sweep used a different bar than the brief's found-only bar.
