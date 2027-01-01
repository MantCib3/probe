'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

test('scan streams automatic first, attempts manual sources, and reports exact separate denominators', async t => {
  const manual = Array.from({ length: 56 }, (_, index) => ({
    name: `Manual ${index}`, category: 'test', undetectable: true,
    url: `https://example.test/${index}/{}`,
  }));
  const automatic = { name: 'Automatic', category: 'test', url: 'https://example.test/auto/{}' };
  const config = require('../lib/config');
  config.isStagingDeployment = () => true;
  config.getScanSites = () => [automatic, ...manual];
  const scheduler = require('../lib/scan-scheduler');
  scheduler.reserveScanSlot = () => true;
  scheduler.verifyTurnstile = async () => true;
  scheduler.acquireScanCapacity = () => ({ ready: Promise.resolve(true), cancel() {} });
  scheduler.releaseScanCapacity = () => {};
  scheduler.sourceCooldownResult = () => null;
  scheduler.recordSourceHealth = () => {};
  require('../lib/suppression').isSuppressed = () => false;
  require('../lib/scan-follow-up').createScanFollowUp = () => async result => result;
  const controls = require('../lib/control-probe');
  controls.controlProbeEnabled = () => true;
  controls.generateControlUsername = () => 'madeupcontrol987';
  const calls = [];
  const engine = require('../lib/probe-engine');
  engine.probeWithDeadline = (site, username, deadline) => {
    calls.push({ site: site.name, username, deadline });
    const index = manual.indexOf(site);
    const control = username === 'madeupcontrol987';
    const result = index === -1
      ? { name: site.name, category: site.category, url: site.url, status: 'found',
        reasonCodes: ['site_positive_message'] }
      : { name: site.name, category: site.category, url: site.url,
        lane: 'manual', attempted: index < 49, statusCode: index < 49 ? 200 : 0,
        attemptedAt: index < 49 ? '2027-01-01T00:00:00Z' : null,
        finalUrl: index < 49 ? 'https://example.test/profile/alice' : null,
        status: index === 0 || control ? 'found' : index < 20 ? 'blocked' : index < 49 ? 'unknown' : 'manual',
        outcome: index < 49 ? 'unknown' : index === 55 ? 'not_attempted_deadline' : 'not_attempted_prohibited',
        reason: index < 49 ? 'Synthetic fixture response' : 'Robots prohibits this profile path',
        reasonCodes: [index === 0 ? 'manual_identity_marker' : 'manual_no_identity_marker'] };
    return { controller: new AbortController(), cancel() {}, promise: Promise.resolve(result) };
  };
  const logs = [];
  const info = console.info;
  console.info = line => logs.push(JSON.parse(line));
  t.after(() => { console.info = info; });
  const { handleScan, probeFailureResult } = require('../lib/routes/scan');
  const rejected = probeFailureResult(manual[0], 'alice');
  assert.equal(rejected.lane, 'manual');
  assert.equal(rejected.attempted, false);
  assert.equal(rejected.outcome, 'not_attempted_error');
  const req = new EventEmitter();
  req.socket = { remoteAddress: '127.0.0.1' };
  req.headers = {};
  const res = new EventEmitter();
  let body = '';
  res.writeHead = () => {};
  res.write = chunk => { body += chunk; };
  await new Promise(resolve => {
    res.end = () => { res.writableEnded = true; resolve(); };
    handleScan(req, res, new URL('http://localhost/api/check?username=alice'));
  });
  const events = body.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events[0].sourceCounts, { automatic: 1, manual: 56 });
  const results = events.filter(event => event.type === 'result');
  assert.equal(results.length, 57);
  assert.equal(results[0].name, 'Automatic');
  assert.ok(calls.slice(1).every(call => call.deadline > 0 && call.deadline <= 8000));
  assert.equal(calls.filter(call => call.username === 'alice' && call.site.startsWith('Manual')).length, 56);
  const demoted = results.find(result => result.name === 'Manual 0');
  assert.equal(demoted.status, 'unknown');
  assert.equal(demoted.outcome, 'unknown');
  assert.equal(demoted.sourceNeedsFix, true);
  const done = events.find(event => event.type === 'done');
  assert.equal(done.done, 57);
  assert.equal(done.total, 57);
  assert.deepEqual(done.manualAttempts, { total: 56, attempted: 49, found: 0,
    blocked: 19, unknown: 30, prohibited: 6, deadline: 1, robotsUnverified: 0, notAttempted: 0 });
  assert.equal(done.controlProbe.demoted, 1);
  assert.equal(logs.length, 56);
  const controlLog = logs.find(log => log.source === 'Manual 0');
  assert.equal(controlLog.sourceNeedsFix, true);
  assert.equal(controlLog.controlOutcome, 'control_found');
});
