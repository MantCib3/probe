'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCensusCampaign } = require('../tools/guarded-census-campaign');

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
