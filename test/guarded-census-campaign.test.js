'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createCensusCampaign, createControlCampaign } = require('../tools/guarded-census-campaign');
const { openBudget } = require('../tools/guarded-census-budget');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'census-campaign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private', 'campaign.sqlite');
  const options = { file, requestRobots: async () => ({ statusCode: 404, headers: {}, body: '' }) };
  const campaign = createCensusCampaign(options);
  const identity = { instanceId: campaign.identity().instanceId, campaignId: crypto.randomUUID() };
  return { campaign, identity, file, options };
}

test('one-shot campaign exposes budget counts and closes after finish', async t => {
  const { campaign, identity } = fixture(t);
  assert.equal(campaign.command({ action: 'start', ...identity }).used, 0);
  assert.throws(() => campaign.command({ action: 'start', ...identity }), { code: 'staging_campaign_start_already_attempted' });
  const probe = campaign.beginProbe({ url: 'https://example.com/{}' }, 'audit', identity);
  assert.throws(() => campaign.beginProbe({ url: 'https://example.com/{}' }, 'audit', identity),
    { code: 'staging_campaign_busy' });
  const reserve = await probe.requestGuard({ url: 'https://example.com/audit', method: 'GET',
    headers: { 'User-Agent': 'PROBE' } });
  assert.equal(campaign.status(identity).used, 1);
  reserve();
  assert.deepEqual(campaign.status(identity), {
    ...identity, state: 'active', reason: null, requestLimit: 1500, used: 2, remaining: 1498,
  });
  probe.finish();
  assert.equal(campaign.command({ action: 'finish', ...identity }).state, 'finished');
  assert.throws(() => campaign.beginProbe({ url: 'https://example.com/{}' }, 'audit', identity),
    { code: 'staging_campaign_not_active' });
});

test('lost budget aborts the campaign permanently without initializing a replacement', t => {
  const { campaign, identity, file } = fixture(t);
  campaign.command({ action: 'start', ...identity });
  fs.unlinkSync(file);
  assert.throws(() => campaign.status(identity), { code: 'staging_guard_budget_unavailable' });
  assert.equal(campaign.identity().state, 'aborted');
  assert.throws(() => campaign.command({ action: 'start', ...identity }), { code: 'staging_campaign_start_already_attempted' });
  assert.equal(fs.existsSync(file), false);
});

test('a replacement process rejects the old identity even when ephemeral storage was lost', t => {
  const { campaign, identity, file, options } = fixture(t);
  campaign.command({ action: 'start', ...identity });
  fs.unlinkSync(file);
  const restarted = createCensusCampaign(options);
  assert.notEqual(restarted.identity().instanceId, identity.instanceId);
  for (const action of ['start', 'status']) {
    assert.throws(() => restarted.command({ action, ...identity }), { code: 'staging_campaign_identity_mismatch' });
  }
  assert.equal(fs.existsSync(file), false);
});

test('a second process cannot initialize over an existing campaign budget', t => {
  const { campaign, identity, options } = fixture(t);
  campaign.command({ action: 'start', ...identity });
  const other = createCensusCampaign(options);
  assert.throws(() => other.command({ action: 'start', instanceId: other.identity().instanceId,
    campaignId: crypto.randomUUID() }), { code: 'staging_campaign_budget_init_failed' });
  assert.equal(campaign.status(identity).used, 0);
});

test('control campaign uses a separate fixed 500-request budget', t => {
  const { campaign, identity, file, options } = fixture(t);
  campaign.command({ action: 'start', ...identity });
  const control = createControlCampaign({ ...options, file: path.join(path.dirname(file), 'controls.sqlite'), requestLimit: 9999 });
  const controlIdentity = { instanceId: control.identity().instanceId, campaignId: crypto.randomUUID() };
  assert.equal(control.command({ action: 'start', ...controlIdentity }).requestLimit, 500);
  assert.equal(campaign.status(identity).requestLimit, 1500);
  const reuse = createControlCampaign(options);
  assert.throws(() => reuse.command({ action: 'start', instanceId: reuse.identity().instanceId,
    campaignId: crypto.randomUUID() }), { code: 'staging_campaign_budget_init_failed' });
});

test('control campaign stops exactly at 500 reservations', async t => {
  const { options, file } = fixture(t);
  const control = createControlCampaign(options);
  const identity = { instanceId: control.identity().instanceId, campaignId: crypto.randomUUID() };
  control.command({ action: 'start', ...identity });
  const budget = openBudget(file);
  budget.reserve('initial.example');
  const db = new DatabaseSync(file);
  try {
    db.prepare(`WITH RECURSIVE prior(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM prior WHERE n < 498)
      INSERT INTO reservations (host, reserved_at) SELECT 'previous.example', ? FROM prior`)
      .run(Date.now() - 7_200_000);
  } finally { db.close(); }
  budget.reserve('last.example');
  assert.equal(control.status(identity).used, 500);
  const probe = control.beginProbe({ url: 'https://example.com/{}' }, 'audit', identity);
  await assert.rejects(probe.requestGuard({ url: 'https://example.com/audit', method: 'GET',
    headers: { 'User-Agent': 'PROBE' } }), { code: 'staging_guard_request_cap' });
  probe.finish();
  assert.equal(control.identity().state, 'aborted');
});
