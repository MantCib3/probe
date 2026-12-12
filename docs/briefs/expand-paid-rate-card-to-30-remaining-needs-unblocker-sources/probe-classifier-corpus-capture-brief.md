# Capture brief: frozen response corpus for the Peerlist classifier change (Template D)

## Background

The admit-8 fix brief includes a Peerlist classifier change (Template D): a 500 should return `not_found` only when the structured JSON predicate matches; a bare 500 stays `unknown`. Today the classifier returns `not_found` for any 500 on Peerlist via the catalog `notFoundStatus: 500` field.

Template D requires record-and-replay against a frozen response corpus, with the pass criterion "no verdict changes except the intended ones." The corpus does not exist yet. This brief captures it. It is the prerequisite for the Peerlist classifier change — the change cannot be verified by replay until this corpus exists.

The classifier change affects only sources with a 5xx `notFoundStatus`. At staging `bd25e84` there are exactly **4 active** ones: **LeakIX, Naver, Peerlist, Thetattooforum** (6 more have a 5xx `notFoundStatus` but are defunct). The scope is narrow, which is why this capture is small.

## Base pin

- Work on a branch off staging **`bd25e84`** (full `bd25e8419ffc81f36ca4fb698a547e35f0d82491`). Confirm with `git ls-remote` before starting; stop if staging has moved.
- This brief captures responses only. It makes **no code changes, no catalog changes, no PR**. The corpus lives in the operator workspace — never the repo, never the lab.

## Scope

- **Hard maximum: 100 network requests.** The runner stops at 100, no exceptions. Expected use is far below that (see below).
- Capture for:
  1. **Peerlist** — the three cases the change distinguishes: a positive (200, found), a negative (500 with the structured "User Not found" JSON), and a generic 500 (no JSON body, or a body that does not match the predicate). ~3–5 requests.
  2. **The other 3 active 5xx sources (LeakIX, Naver, Thetattooforum)** — a positive and a negative each, to confirm the change does not alter them. ~6 requests.
  3. **A representative sample of ~30 active sources** across the different `checkMethod` values, one positive and one negative each where a verified pair exists, to confirm no unintended verdict changes on the normal paths. Use verified pairs from the lab's control registry / `confirmed-pairs.csv` where available; do not invent handles.
- Each captured entry records: catalog entry id, the request (URL template + handle used), response status, headers, body, capture date.
- Bodies are stored **as the engine sees them** — the first 32 KB (`MAX_BODY`), with the full size noted. The corpus is therefore tied to the current 32 KB cap; a full-page corpus (after full-page storage lands) would be a new capture round with a new corpus hash.
- Do NOT capture for defunct sources. Do NOT use Zyte — free-path fetch only. The classifier change is about the shared classifier, and this corpus is for the free-path replay; paid-path replay is out of scope for this capture.

## Method

- Fetch each response through the same path the engine uses (direct fetch, same headers and identity as the free path).
- Store the corpus under the operator workspace (session files), with a manifest: entry ids, capture date, corpus hash (SHA-256 over the captured files).
- Report: corpus hash, request count, per-source capture status (captured / failed + reason), and any source where the expected response could not be captured.

## Constraints

- No code changes, no catalog changes, no PR, no merges.
- No real handles in the report or repo. The corpus (which contains real handles) stays in the operator workspace and is never committed, never put in the lab.
- If staging has moved from `bd25e84`, stop and report. Do not rebase without No's go-ahead.
- If the 100-request cap is reached before the scope is covered, stop and report what was captured and what was not — do not exceed the cap.

## Deliverable

- The corpus + manifest in the session workspace, and a short report (corpus hash, request count, per-source capture status). The admit-8 fix brief's Peerlist classifier change (Template D) then replays against this corpus.
