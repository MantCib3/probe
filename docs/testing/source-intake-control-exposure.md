# Source-intake control exposure

## Exposure record

The tracked source-intake queue first appeared in public repository history at commit `ffa25e00` on 2026-12-03. Its contents included two candidate records, four positive-control values, four negative-control values, four signal attempts, four runs, and sixteen per-control checks. The public data included the control values and hashes, check usernames and instantiated profile URLs, and associated test outcomes and metadata. No control values or per-check identities are reproduced here.

The legacy queue has been migrated out of the current tracked tree. The replacement tracked queue contains candidate review fields and aggregate evidence only; control values, per-check identities, and instantiated URLs are stored under the ignored `.local/source-intake/` directory with user-only directory and file permissions. Controls that appeared in public history remain exposed and must not be reused. The intake refuses tests and manual-only decisions on those controls until they are rotated.

## Historical availability

Removing the legacy file from the current tree does not remove it from existing Git commits, forks, caches, or copies. Repository history was not rewritten. Treat every positive and negative control in the former tracked queue as permanently disclosed; rotate before using a candidate again.

## Verification

Migration completed with two candidates, four positive controls, four negative controls, four attempts, four runs, and sixteen checks moved into the private store. The public projection was checked against all current and retired control values before it was written. Future queue writes repeat that check, and the CLI displays only control counts and aggregate outcomes.
