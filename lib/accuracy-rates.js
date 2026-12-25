'use strict';

function measureControls(runs) {
  const groups = {
    absent: { found: 0, notFound: 0, unknown: 0, blocked: 0 },
    present: { found: 0, notFound: 0, unknown: 0, blocked: 0 },
  };
  let excludedRuns = 0;
  for (const run of runs) {
    if (run.quality !== 'clean') {
      excludedRuns++;
      continue;
    }
    for (const control of run.controls) {
      const group = Object.hasOwn(groups, control.truth) ? groups[control.truth] : null;
      const key = { Found: 'found', 'Not found': 'notFound', Unknown: 'unknown', Blocked: 'blocked' }[control.status];
      if (!group || !['found', 'notFound', 'unknown', 'blocked'].includes(key)) throw new TypeError('Invalid control outcome');
      group[key]++;
    }
  }
  function summarize(group, errors) {
    const decided = group.found + group.notFound;
    const total = decided + group.unknown + group.blocked;
    return { ...group, errors, decided, total,
      errorRate: decided ? errors / decided : null,
      undecidedRate: total ? (group.unknown + group.blocked) / total : null };
  }
  return { absent: summarize(groups.absent, groups.absent.found),
    present: summarize(groups.present, groups.present.notFound), excludedRuns };
}

function formatRate(rate) {
  return rate === null ? 'not measured' : `${(rate * 100).toFixed(1)}%`;
}

module.exports = { measureControls, formatRate };
