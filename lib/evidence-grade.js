'use strict';

// Additive v2 presentation; v3 is planned to use versioned hashes and read v2.
const { evidenceGrade, evidenceGradeForDecision } = require('../client/evidence-grade');
const { lookupCalibration } = require('./calibration');

function presentResult(result, options) {
  const { calibration: _calibration, ...shown } = result;
  const calibration = lookupCalibration({
    status: result.status,
    sourceId: result.provenance?.source?.sourceId ?? result.sourceId,
    reasonCode: result.reasonCodes?.[0],
  }, options);
  const bridge = { ...evidenceGrade(result), calibrationState: calibration ? 'measured' : 'uncalibrated' };
  const decision = result.provenance?.decision;
  const sameDecision = decision?.status === result.status &&
    decision?.reasonCodes?.[0] === result.reasonCodes?.[0];
  const provenance = decision && typeof decision.confidence === 'number'
    ? { ...result.provenance, decision: {
      ...decision, confidenceKind: 'uncalibrated_evidence_strength_bucket', ...bridge,
      calibrationState: calibration && sameDecision ? 'measured' : 'uncalibrated',
      ...evidenceGradeForDecision(result, decision),
    } } : result.provenance;
  return {
    ...shown,
    ...(typeof result.confidence === 'number' ? { confidenceKind: 'uncalibrated_evidence_strength_bucket' } : {}),
    ...bridge, ...(provenance ? { provenance } : {}), ...(calibration ? { calibration } : {}),
  };
}

module.exports = { evidenceGrade, presentResult };
