# Template B — Verify a rule change

## Source

`<source>`

## Old rule

`<old-rule>`

## New rule

`<new-rule>`

## Battery

Run the standard battery and battery step 13:

- Changed-source battery: `<battery-run>`
- Regression scope: the union of sources sharing the same `requestAdapter` shape OR the same `checkMethod`
- Replay siblings against the frozen corpus, not live
- Pass criterion: no verdict changes except the intended changes declared below

## Evidence to retain

`<evidence-to-retain>`

## Corpus manifest

- Entry IDs: `<entry-ids>`
- Capture date: `<capture-date>`
- Corpus SHA-256: `<corpus-hash>`

The corpus lives in the operator workspace and is never committed or placed in the lab. The filled-in brief and real handles remain in the operator workspace.

## Intended verdict changes

Declare the intended verdict changes up front:

`<source-and-verdict-change-from-to>`
