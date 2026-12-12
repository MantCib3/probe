'use strict';

async function compareFreeAndPaid({
  enabled = false,
  approvedCap = 0,
  controls = [],
  freeTransport,
  paidTransport,
}) {
  if (enabled !== true) return { status: 'disabled', comparisons: [] };
  if (!Number.isSafeInteger(approvedCap) || approvedCap < 1 ||
      !Array.isArray(controls) || controls.length < 1 ||
      typeof freeTransport !== 'function' || typeof paidTransport !== 'function') {
    throw new TypeError('Enabled egress comparison needs an approved cap, controls, and injected transports');
  }
  const comparisons = [];
  for (const [index, control] of controls.slice(0, approvedCap).entries()) {
    const freeStartedAt = Date.now();
    const free = await freeTransport(control);
    const freeDurationMs = Date.now() - freeStartedAt;
    const paidStartedAt = Date.now();
    const paid = await paidTransport(control);
    const paidDurationMs = Date.now() - paidStartedAt;
    comparisons.push({
      controlSlot: index,
      free: { status: free.status, durationMs: freeDurationMs },
      paid: { status: paid.status, durationMs: paidDurationMs },
    });
  }
  return { status: 'complete', comparisons };
}

module.exports = { compareFreeAndPaid };
