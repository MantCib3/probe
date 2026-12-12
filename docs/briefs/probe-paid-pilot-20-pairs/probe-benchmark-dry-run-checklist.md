# PROBE benchmark — free-only dry-run checklist

**Purpose:** run the free sweep only (no paid pass, no Zyte) over the 100 generated handles, to find which sources free leaves unknown — so you know which platforms to open test accounts on for the positive handles.

**List:** `probe-benchmark-handle-list-spec.csv` (use the 100 generated rows: 20 common, 50 mid-frequency, 30 random negatives). The 50 positive slots are not needed for this run.

## Checklist

- [ ] Run the free sweep over the 100 generated handles (free tier only — no paid pass, no Zyte spend).
- [ ] Record, per source, which handles it left unknown (the unknown list). Commit the dry-run results + the unknown list.
- [ ] Check the unknown rate per group: does it match the expected 20–60 unknowns per handle? Note any group that looks off.
- [ ] For each positive handle you plan to supply, check which of its known platforms free left unknown. Those are the platforms where the paid pass can actually resolve something — and where a test account is worth opening.
- [ ] Open test accounts on the platforms where free leaves your positive handles unknown. Record each handle and the platforms it is known on in the spec CSV, with a note.
- [ ] Fill in the 50 positive rows in the spec CSV (20 rare-positive, 30 known-positive) with handle, known platforms and a note.
- [ ] Commit the completed list + the run config to the repo before the first request; record the commit hash.
- [ ] Do not start the paid pass until the list is complete and committed.
