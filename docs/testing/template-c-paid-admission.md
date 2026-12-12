# Template C — Paid admission

## Sources

`<sources>`

## Paid battery

Run the paid battery through Zyte HTTP with sequential controls, Stats reconciliation, paid false-positive checks and paid recall:

`<paid-battery-details>`

## Fee-coverage check

The fee-coverage check verifies that measured per-source supplier cost plus payment fees is covered by the approved price and margin.

Use the private fee schedule:

- Contracted payment percentage: `<private-percentage>`
- Fixed fee: `<private-fixed-fee>`
- Charge/settlement currency and conversion: `<private-currency-and-conversion>`
- Usage batching into charges: `<private-batching-method>`
- Measured supplier cost: `<per-source-supplier-cost>`
- Payment fees: `<payment-fees>`
- Approved price and margin: `<approved-price-and-margin>`

Record the check per source. It is not verified or waived until the operator confirms it.

The rate card is private and is not included in this template with actual prices or card contents.

## Economics: battery step 12

Check resolve rate and cost per resolved source against the private thresholds held in the private rate card and paid brief.

- Resolve rate: `<resolve-rate>`
- Cost per resolved source: `<cost-per-resolved-source>`
- Aggregate threshold: `<private-aggregate-threshold>`
- Per-source 0% rejection: `<battery-result>`
- Admission battery cost excluded: `<confirmation>`

## Rate-card step

The rate-card step uses these fields only:

- Per-source supplier cost: `<per-source-supplier-cost>`
- Margin: `<margin>`
- Price: `<price>`

Do not add actual private card values to this repository file or filled-in file in the repository.

## Attempt cap

Set per batch by the operator:

`<attempt-cap>`
