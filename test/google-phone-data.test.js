'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDatasetService, parseDataset, REVISION } = require('../lib/google-phone-data');

const phone = { e164: '+61412345678', countryCallingCode: '+61' };
const fixtures = {
  'carrier-61': '# invented\n61|General\n614|Example Network\n61412|Example Mobile\n',
  'area-61': '61|Example Country\n6141|Example Area\n',
  timeZones: '61|Etc/UTC\n614|Example/First&Example/Second\n',
};

function enable() {
  process.env.PROBE_STAGING = '1';
  process.env.NODE_ENV = 'test';
  delete process.env.RENDER_SERVICE_NAME;
  delete process.env.PROBE_SERVICE_NAME;
  delete process.env.PROBE_GOOGLE_PHONE_ENABLED;
}

test('gating and allowlist prevent requests, including outside staging', async () => {
  const saved = { ...process.env };
  let requests = 0;
  const service = createDatasetService({ fetcher: () => { requests++; }, clock: () => Date.parse('2026-12-31') });
  try {
    enable();
    process.env.PROBE_STAGING = '0';
    assert.equal(service.lookup(phone).status, 'not_wired');
    assert.equal(service.lookup({ e164: '+999123456789', countryCallingCode: '+999' }).status, 'not_wired');
    process.env.PROBE_STAGING = '1';
    process.env.NODE_ENV = 'production';
    delete process.env.PROBE_DEV;
    assert.equal(service.lookup(phone).status, 'not_wired');
    process.env.PROBE_SERVICE_NAME = 'production';
    assert.equal(service.lookup(phone).status, 'not_wired');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests, 0);
    process.env.PROBE_GOOGLE_PHONE_ENABLED = '1';
    assert.equal(service.lookup(phone).status, 'unknown');
    delete process.env.PROBE_GOOGLE_PHONE_ENABLED;
    process.env.PROBE_SERVICE_NAME = 'probe-staging';
    assert.equal(service.lookup(phone).status, 'unknown');
  } finally { process.env = saved; }
});

test('background cache uses longest prefix and provides per-field provenance', async () => {
  const saved = { ...process.env };
  try {
    enable();
    let now = Date.parse('2026-12-31T00:00:00Z');
    const calls = [];
    const service = createDatasetService({
      clock: () => now,
      fetcher: async key => { calls.push(key); return Buffer.from(fixtures[key]); },
    });
    assert.equal(service.lookup(phone).status, 'unknown');
    await Promise.all(Object.keys(fixtures).map(key => service.refresh(key)));
    const result = service.lookup(phone);
    assert.equal(result.status, 'found');
    assert.equal(result.data.originalCarrier, 'Example Mobile');
    assert.equal(result.data.area, 'Example Area');
    assert.deepEqual(result.data.timeZones, ['Example/First', 'Example/Second']);
    assert.equal(result.provenance.originalCarrier.revision, REVISION);
    assert.equal(result.provenance.area.rowCount, 2);
    assert.match(result.provenance.area.sha256, /^[0-9a-f]{64}$/);
    assert.equal(calls.length, 3);
    assert.match(result.reason, /porting/);
    now += 46 * 86400000;
    assert.equal(service.lookup(phone).status, 'unknown');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.lookup(phone).status, 'found');
  } finally { process.env = saved; }
});

test('partial fetch failures and missing prefixes never claim absence', async () => {
  const saved = { ...process.env };
  try {
    enable();
    const service = createDatasetService({
      clock: () => Date.parse('2026-12-31'),
      fetcher: async key => {
        if (key === 'area-61') throw new Error('offline');
        return Buffer.from(key === 'timeZones' ? '1222|Example/Zone' : '1222|Example');
      },
    });
    await Promise.allSettled(Object.keys(fixtures).map(key => service.refresh(key)));
    const result = service.lookup(phone);
    assert.equal(result.status, 'unknown');
    assert.equal(result.data.fields.area.status, 'unknown');
    assert.match(result.data.fields.originalCarrier.reason, /incomplete/);
    assert.equal(result.data.originalCarrier, null);
    assert.deepEqual(result.data.timeZones, []);
  } finally { process.env = saved; }
});

test('parser rejects malformed, duplicate, oversized and invalid timezone datasets', () => {
  for (const text of ['61|ok\n61|duplicate', '61|ok\nbad row', '61|', '61|bad|separator']) {
    assert.throws(() => parseDataset(Buffer.from(text)));
  }
  assert.throws(() => parseDataset(Buffer.from('61|Bad Zone'), true));
  assert.throws(() => parseDataset(Buffer.alloc(5 * 1024 * 1024 + 1)));
});
