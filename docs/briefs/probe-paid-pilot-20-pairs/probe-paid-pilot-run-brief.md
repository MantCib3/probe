# Brief: run the paid pilot (Route B — accepted harness)

**For Copilot. Approved by No 3 Dec 2026.**

## The decision

No has accepted the harness. The pilot runs via the operator endpoint (`POST /api/staging-billing-paid-pilot`), NOT the jobs API. The result is labelled **"paid via a pilot harness, not the customer path"** — a pass means Zyte resolves unknowns, not that the customer product works. If the pilot passes, the next step is to build the real path (rate card + jobs API) and test that separately.

## Conditions (part of the approval)

1. **Label:** every report of the pilot result uses the label "paid via a pilot harness, not the customer path."
2. **Written note on the `zyte.js` change:** the branch passes `site.expectedStatus` to the classifier for every source, not just pilot ones. Write a short note explaining why it was needed, what it does, and why it is safe (it aligns paid with the free engine). Include it in the report.
3. **Staging only, never merges:** the harness endpoint and the pilot branch never merge to main. After the pilot, the branch is discarded (or the endpoint removed). Do not merge `pilot/paid-20` into staging or main.

## The run plan

**Steps 1–2 and 5 are No's — Copilot cannot reach the Render dashboard.** Copilot does steps 3–4.

1. **(No, in the Render dashboard for probe-staging)** Set `PAID_INFRA_ENABLED`, `PAID_MONEY_PATH_VERIFIED`, `PAID_WORKER_ENABLED` back to **0**. Leave `PAID_USD_MONEY_PATH_VERIFIED` unset. (The operator endpoint only runs while spending is disabled.) While there, **check the Zyte key is actually set on probe-staging** — if it is not, the pilot is blocked; tell Copilot.
2. **(No, after tonight's 20:04 nightly finishes)** Point probe-staging at branch `pilot/paid-20` (`ad87b11`) and deploy. Verify the deployed commit matches `ad87b11` before Copilot runs anything.
3. **(Copilot) Check the submitted attempts against `confirmed-pairs.csv` before starting.** The 20 attempts must be: 15 positives from the confirmed pairs (rows 237, 238 Anime-Planet; 29, 30 Avid Community; 188 Beacons; 36 Bookcrossing; 20 Depop; 54 Fiverr; 223 Playstation Network; 126 Quora; 124 Udemy; 73 Upwork; 94 VSCO; 44 Znanija; 231 peoople (Creator)) + 5 controls on Anime-Planet, Avid Community, Beacons, Bookcrossing, Depop (generate the control handles). Max 3 per source, at least 8 sources. No more than 20 paid attempts total.
4. **(Copilot)** Run **1 attempt** first. Check the Zyte Stats cost for it. Then run the remaining 19.
5. **(No)** After the run, point probe-staging back to `staging` and redeploy. Verify staging is back on `d8726a1`.

## Reporting

Report: resolve count X/20, per-pair verdicts (verdict, ground-truth match, Zyte cost per attempt where available), total Zyte cost, the `zyte.js` note, and a one-line recommendation. The reading (agreed in advance): 0 = paid does not work; 1–4 = below the 25% gate; 5–9 = meets 25% as a point estimate but unproven at n=20 ("Promising, unproven"); 10–20 = strong signal to proceed to the full benchmark. A blocked pilot reads as blocked, not 0/20. Per-attempt cost is reconciled against Zyte usage records manually (the endpoint returns `supplierCostVerified: false` + a provider reference).

## Constraints

- Staging only. No merges, no changes to `main`, no changes to paid/billing code beyond what is already on the branch.
- No more than 20 paid attempts without No's approval.
- Do not run during the 20:04 nightly window.
- If anything is blocked (no Zyte key on staging, endpoint errors, provider errors 400/401/402/403/422/429), stop and report it as blocked — do not substitute a manual fetch.
