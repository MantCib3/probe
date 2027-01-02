'use strict';

function isManualLane(result) {
  return result?.lane === 'manual' || result?.status === 'manual';
}

function manualAttemptSummary(results) {
  const summary = { total: 0, attempted: 0, found: 0, blocked: 0, unknown: 0,
    prohibited: 0, deadline: 0, robotsUnverified: 0, notAttempted: 0 };
  for (const result of results) {
    if (!isManualLane(result)) continue;
    summary.total++;
    if (result.attempted === true) {
      summary.attempted++;
      summary[['found', 'blocked'].includes(result.status) ? result.status : 'unknown']++;
    } else if (result.outcome === 'not_attempted_prohibited') summary.prohibited++;
    else if (result.outcome === 'not_attempted_deadline') summary.deadline++;
    else if (result.outcome === 'not_attempted_robots_unverified') summary.robotsUnverified++;
    else summary.notAttempted++;
  }
  return summary;
}

module.exports = { isManualLane, manualAttemptSummary };
