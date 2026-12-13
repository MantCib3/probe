'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { collectLedger, computeSummary } = require('../scripts/actions-minutes');

test('billing summary includes shared compute, not storage, and reports thresholds', () => {
  const row = (sku, grossAmount) => ({ product: 'fixture', sku, unitType: 'minutes',
    grossAmount, discountAmount: 0, netAmount: grossAmount });
  const result = computeSummary([row('actions_linux', 6), row('sandbox_memory', 4),
    row('actions_storage', 100)], 12);
  assert.equal(result.knownComputeGrossUsd, 10);
  assert.deepEqual(result.thresholdWarnings, [50, 80]);
  const unknown = computeSummary([row('sandbox_new_compute', 1)], 12);
  assert.deepEqual(unknown.unknownComputeSkus, ['sandbox_new_compute']);
  assert.deepEqual(unknown.thresholdWarnings, []);
  assert.throws(() => computeSummary([{ sku: 'actions_linux' }], 12), /Incomplete/);
});

test('ledger reports account billing and both repositories without contacting GitHub', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    if (url.includes('/settings/billing/')) return { ok: true, json: async () => ({ usageItems: [] }) };
    if (url.includes('/jobs?')) return { ok: true, json: async () => ({ total_count: 2, jobs: [
      { status: 'completed', started_at: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T00:01:01Z' },
      { status: 'in_progress' },
    ] }) };
    return { ok: true, json: async () => ({ total_count: 1, workflow_runs: [{ id: 1, name: 'nightly' }] }) };
  };
  const result = await collectLedger({ owner: 'fixture', token: 'fixture', now: new Date('2026-12-12T00:00:00Z'), fetchImpl });
  assert.equal(result.month, '2026-12');
  assert.deepEqual(result.repositoryWorkflowEstimates.map(entry => entry.repository), ['probe', 'probe-lab']);
  assert.equal(result.repositoryWorkflowEstimates[0].workflows[0].estimatedMinutes, 2);
  assert.equal(result.repositoryWorkflowEstimates[1].workflows[0].incompleteJobs, 1);
  assert.ok(urls.some(url => url.includes('/users/fixture/settings/billing/usage/summary')));
  assert.ok(urls.some(url => url.includes('/repos/fixture/probe-lab/')));
});

test('ledger fails explicitly on API errors and incomplete run listings', async () => {
  const denied = async () => ({ ok: false, status: 403 });
  await assert.rejects(collectLedger({ owner: 'fixture', token: 'fixture', fetchImpl: denied }), /HTTP 403/);
  const overflow = async url => url.includes('/settings/billing/')
    ? { ok: true, json: async () => ({ usageItems: [] }) }
    : { ok: true, json: async () => ({ total_count: 1001, workflow_runs: [] }) };
  await assert.rejects(collectLedger({ owner: 'fixture', token: 'fixture', fetchImpl: overflow }), /1000-result/);
});
