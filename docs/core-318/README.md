# Core source inventories

The census began at staging commit `9b08d56`; staging advanced to `791b67c`
during follow-up, with an unchanged catalogue and core probe/classifier code.
The deployment verification at `791b67c` confirmed 2,977 catalogued sources and
318 active core sources (274 automatic, 44 manual). These are point-in-time
inventories, not a claim that the original
400-automatic or zero-unresolved-block goals have been reached.

This change proposes reviving `komi`, `Sports Tracker`, `JBZD`, and
`linux.org.ru` using identity-specific response markers. The proposed core counts are 278
automatic and 44 manual; the live staging counts remain unchanged until
deployment. Each revival had two positive and two missing-account controls
through the guarded production probe from GitHub Actions egress. Their
response markers intentionally abstain when the identity is missing.

- `blocked.csv` records the 27 blocked responses observed from GitHub Actions
  during one guarded census. Another 90 sources were held; this is not a
  complete blocked count and does not measure staging egress. Existing paid
  allowlist references are not treated as pack resolutions without confirmed
  execution and rate-card coverage.
- `manual.csv` records all 44 manual sources, catalogue explanations where
  available, and bounded diagnostic observations. Single-pass or held
  observations do not establish a safe conversion.
- `pruned.csv` records all 317 sources from the bulk prune. Absence of current
  evidence is not evidence that a source is dead or that the original
  per-source policy rationale is known. The initial guarded battery screened
  85 sources; untested rows remain explicitly unmeasured.

The public test run used only operator-authorized public GETs, checked robots
before source requests, imposed request and time caps, and did not log in.
Test controls and responses are not published here. Regular source scanning
does not gain a runtime robots or terms check from this audit.
