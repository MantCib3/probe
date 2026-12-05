# Template D — Classifier change

## Classifier change

`<classifier-change>`

## Full-catalog regression

Run a deterministic record-and-replay regression against the full catalog. At this staging pin, the catalog has 663 entries. Do not run this as a live full-catalog regression.

The pass criterion is: **no verdict changes except the intended ones**.

## Classifier hash

Use the hash already computed in the lab runtime fingerprinting. If unavailable, use:

`git hash-object lib/classifier.js`

`<classifier-hash>`

## Corpus manifest

- Entry IDs: `<entry-ids>`
- Capture date: `<capture-date>`
- Corpus SHA-256: `<corpus-hash>`

The corpus lives in the operator workspace, never in the repository and never in the lab. Bodies can contain real handles. The repository carries only this manifest.

The replay corpus must include deliberate blocked, 5xx and redirect fixtures. Organic captures rarely contain them, but the replay needs them to test those paths.

### Exact corpus-hash recipe

Run from the corpus root, with the manifest file kept outside the corpus directory:

```sh
LC_ALL=C find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum | sha256sum
```

Paths are relative to the corpus root and use POSIX `/` separators, with no leading `./`. Sort in byte order with `LC_ALL=C`. Hash each file as captured, with no newline conversion. Each line in `sha256sum` format is `<64-hex digest>  <path>` and is terminated by a single LF, including the last line. The corpus hash is the SHA-256 of that whole text.

## Intended verdict changes

Declare all intended verdict changes up front:

`<source-and-verdict-change-from-to>`
