'use strict';
// Pure logic mirrored in script.js pinStore (browser has no module loader).
const PIN_RETENTION_DAYS = 90;
const CAPTURE_PER_ITEM_CAP_BYTES = 2 * 1024 * 1024;
const CAPTURE_TOTAL_CAP_BYTES = 25 * 1024 * 1024;
function captureBytes(c) {
  return (c.screenshot ? c.screenshot.length : 0) + JSON.stringify(c.metadata || {}).length;
}
function planEviction(records, incomingBytes, totalCap = CAPTURE_TOTAL_CAP_BYTES) {
  const sorted = [...records].filter(r => r.screenshot && !r.screenshotEvicted)
    .sort((a, b) => (a.capturedAt || 0) - (b.capturedAt || 0));
  let total = records.reduce((sum, r) => sum + (r.bytes || captureBytes(r)), 0) + incomingBytes;
  const evict = [];
  for (const r of sorted) {
    if (total <= totalCap) break;
    evict.push(r.url); total -= (r.screenshot ? r.screenshot.length : 0);
  }
  return evict;
}
function isExpired(at, now = Date.now()) {
  return (at || 0) < now - PIN_RETENTION_DAYS * 86400000;
}
module.exports = { PIN_RETENTION_DAYS, CAPTURE_PER_ITEM_CAP_BYTES,
  CAPTURE_TOTAL_CAP_BYTES, captureBytes, planEviction, isExpired };
