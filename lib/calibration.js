'use strict';

// Measured calibration from the nightly-control snapshot (aggregate counts only).
// Looked up when a response is built; never an input to any verdict. Every gate
// is re-checked here and anything doubtful yields no number at all.

const fs = require('node:fs');
const path = require('node:path');
const { CLASSIFIER_VERSION } = require('./evidence-envelope');

const SNAPSHOT_PATH = path.join(__dirname, 'calibration-snapshot.json');
const GATES = {
  source_reason: { minN: 30, maxWidth: 0.25 },
  reason_pooled: { minN: 100, maxWidth: 0.20 },
};
const SNAPSHOT_FIELDS = ['schemaVersion', 'generatedAt', 'window', 'classifierVersion', 'source_reason', 'reason_pooled'];
const COUNT_FIELDS = ['correct', 'n', 'TP', 'TN', 'FP', 'FN', 'abstentions'];
const ENTRY_FIELDS = ['reasonCode', ...COUNT_FIELDS, 'intervalLow', 'intervalHigh', 'sufficient', 'expiresAt'];
const SCOPE_FIELDS = { source_reason: ['sourceId', ...ENTRY_FIELDS], reason_pooled: ENTRY_FIELDS };

const hasOnly = (value, fields) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key));
const isTime = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) &&
  Number.isFinite(Date.parse(value));

function validSnapshot(snapshot) {
  return hasOnly(snapshot, SNAPSHOT_FIELDS) && snapshot.schemaVersion === 1 && isTime(snapshot.generatedAt) &&
    hasOnly(snapshot.window, ['start', 'end']) && isTime(snapshot.window.start) && isTime(snapshot.window.end) &&
    typeof snapshot.classifierVersion === 'string' &&
    Object.entries(SCOPE_FIELDS).every(([scope, fields]) => Array.isArray(snapshot[scope]) &&
      snapshot[scope].every(entry => hasOnly(entry, fields) && /^[a-z0-9_]+$/.test(entry.reasonCode) &&
        (scope !== 'source_reason' || /^[a-z0-9][a-z0-9._-]*$/i.test(entry.sourceId))));
}

function loadSnapshot(file = SNAPSHOT_PATH) {
  try {
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    return validSnapshot(snapshot) ? snapshot : null;
  } catch (error) {
    console.error(`[calibration] Snapshot unavailable: ${error.message}`);
    return null;
  }
}

function wilson95(correct, n) {
  const z = 1.959963984540054;
  const p = correct / n;
  const scale = 1 + z * z / n;
  const centre = (p + z * z / (2 * n)) / scale;
  const margin = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / scale;
  return [centre - margin, centre + margin];
}

function passesGates(entry, scope, status, now) {
  const { minN, maxWidth } = GATES[scope];
  const { correct, n, TP, TN, FP, FN, intervalLow, intervalHigh } = entry;
  if (entry.sufficient !== true || !COUNT_FIELDS.every(key => Number.isSafeInteger(entry[key]) && entry[key] >= 0)) return false;
  if (n < minN || correct !== TP + TN || n !== TP + TN + FP + FN) return false;
  // The counts must measure this verdict branch only, never a mix of Found and Not found.
  if (status === 'found' ? TN + FN !== 0 : TP + FP !== 0) return false;
  const [low, high] = wilson95(correct, n);
  if (!(Math.abs(intervalLow - low) <= 0.005 && Math.abs(intervalHigh - high) <= 0.005)) return false;
  return intervalHigh - intervalLow <= maxWidth && isTime(entry.expiresAt) && now <= Date.parse(entry.expiresAt);
}

function sentenceFor(status, scope, { correct, n, intervalLow, intervalHigh }, windowEnd) {
  const pooled = scope === 'reason_pooled' ? ' pooled across sources for this evidence type, not this source' : '';
  return `This kind of ${status === 'found' ? 'Found' : 'Not found'} was right in ${correct} of ${n} nightly control checks${pooled} ` +
    `(95% interval ${Math.floor(intervalLow * 100 + 1e-6)}–${Math.ceil(intervalHigh * 100 - 1e-6)}%), ` +
    `measured to ${new Date(windowEnd).toISOString().slice(0, 10)}.`;
}

const currentSnapshot = loadSnapshot();

function lookupCalibration({ status, sourceId, reasonCode }, { snapshot = currentSnapshot, now = Date.now() } = {}) {
  if (!['found', 'not_found'].includes(status) || !reasonCode || !validSnapshot(snapshot) ||
      snapshot.classifierVersion !== CLASSIFIER_VERSION) return null;
  for (const scope of ['source_reason', 'reason_pooled']) {
    const entry = snapshot[scope].find(item => item.reasonCode === reasonCode &&
      (scope === 'reason_pooled' || (sourceId && item.sourceId === sourceId)));
    if (!entry || !passesGates(entry, scope, status, now)) continue;
    const round = number => Math.round(number * 10000) / 10000;
    return {
      value: round(entry.correct / entry.n),
      intervalLow: round(entry.intervalLow),
      intervalHigh: round(entry.intervalHigh),
      correct: entry.correct,
      n: entry.n,
      scope,
      windowStart: snapshot.window.start,
      windowEnd: snapshot.window.end,
      expiresAt: entry.expiresAt,
      classifierVersion: snapshot.classifierVersion,
      basis: 'nightly_controls',
      sentence: sentenceFor(status, scope, entry, snapshot.window.end),
    };
  }
  return null;
}

module.exports = { SNAPSHOT_PATH, GATES, validSnapshot, loadSnapshot, wilson95, lookupCalibration };
