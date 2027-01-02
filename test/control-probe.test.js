'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  ABSENCE_FOUND_REASONS, controlProbeEnabled, isControlProbeEligible,
  generateControlUsername, applyControlOutcome, createControlProbeBudget,
} = require('../lib/control-probe');
const { isValidUsername } = require('../lib/validation');
const { incompatibleReason } = require('../username-rules');

test('control probe gate is staging-only and can be toggled at call time', () => {
  assert.equal(controlProbeEnabled({}), false);
  assert.equal(controlProbeEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(controlProbeEnabled({ PROBE_STAGING: '1', PROBE_CONTROL_PROBE: '0' }), false);
  assert.equal(controlProbeEnabled({ PROBE_STAGING: '0', PROBE_CONTROL_PROBE: '1' }), false);
  const env = process.env;
  const prior = { PROBE_STAGING: env.PROBE_STAGING, PROBE_CONTROL_PROBE: env.PROBE_CONTROL_PROBE };
  try {
    env.PROBE_STAGING = '1';
    delete env.PROBE_CONTROL_PROBE;
    assert.equal(controlProbeEnabled(), true);
    env.PROBE_CONTROL_PROBE = '0';
    assert.equal(controlProbeEnabled(), false);
  } finally {
    if (prior.PROBE_STAGING === undefined) delete env.PROBE_STAGING;
    else env.PROBE_STAGING = prior.PROBE_STAGING;
    if (prior.PROBE_CONTROL_PROBE === undefined) delete env.PROBE_CONTROL_PROBE;
    else env.PROBE_CONTROL_PROBE = prior.PROBE_CONTROL_PROBE;
  }
});

test('only absence-based public-source Founds are eligible', () => {
  const site = {};
  for (const reason of ABSENCE_FOUND_REASONS) {
    assert.equal(isControlProbeEligible(site, { status: 'found', reasonCodes: [reason] }), true, reason);
  }
  for (const reason of [
    'site_positive_message', 'username_present_in_body', 'adapter_json_positive',
    'engine_json_identity_match', 'engine_exact_member_link', 'site_redirect_identity_marker',
  ]) {
    assert.equal(isControlProbeEligible(site, { status: 'found', reasonCodes: [reason] }), false, reason);
  }
  for (const excluded of [
    { engineId: 'engine' }, { engineProvenance: {} }, { credential: {} },
    { resolvedCredential: {} }, { requiresAuth: true }, { undetectable: true },
  ]) {
    assert.equal(isControlProbeEligible(excluded, {
      status: 'found', reasonCodes: ['site_expected_status'],
    }), false);
  }
  for (const status of ['unknown', 'not_found', 'blocked', 'timeout']) {
    assert.equal(isControlProbeEligible(site, {
      status, reasonCodes: ['site_expected_status'],
    }), false);
  }
  assert.equal(isControlProbeEligible(site, { status: 'found', reasonCodes: ['site_positive_message', 'site_expected_status'] }), false);
});

test('Instagram and Wikimedia matches require a conclusive negative control', () => {
  for (const reason of ['instagram_profile_identity_match', 'wikipedia_local_account_match',
    'wikimedia_global_account_match']) {
    const primary = { status: 'found', reasonCodes: [reason, 'site_positive_message'],
      profile: { displayName: 'Alice' } };
    assert.equal(isControlProbeEligible({}, primary), true, reason);
    assert.equal(isControlProbeEligible({ requiresAuth: true }, primary), false, reason);
    assert.equal(applyControlOutcome(primary, 'not_found').status, 'found', reason);
    for (const [status, override, outcome] of [
      ['found', undefined, 'control_found'], ['blocked', undefined, 'control_inconclusive'],
      [undefined, undefined, 'control_inconclusive'], [undefined, 'cap_reached', 'cap_reached'],
      [undefined, 'control_unavailable', 'control_unavailable'],
    ]) {
      const result = applyControlOutcome(primary, status, override);
      assert.equal(result.status, 'unknown', `${reason}: ${outcome}`);
      assert.equal(result.controlProbe.outcome, outcome);
      assert.equal(result.controlProbe.demoted, true);
      assert.equal(result.sourceNeedsFix === true, outcome === 'control_found');
      assert.equal(result.profile, undefined);
      assert.equal(result.reasonCodes.length, 3);
    }
  }
});

test('control usernames preserve separators, satisfy validation and source rules, and meet the entropy floor', () => {
  const bytes = size => Buffer.alloc(size, 35);
  const name = generateControlUsername({}, 'Jane.Doe_7', bytes);
  assert.equal(name.length, 12);
  assert.equal(name[0] >= 'a' && name[0] <= 'z', true);
  assert.equal(name.indexOf('.'), 'Jane'.length + 2);
  assert.equal(name.indexOf('_'), name.indexOf('.') + 'Doe'.length + 1);
  assert.notEqual(name.toLowerCase(), 'jane.doe_7');
  assert.equal(isValidUsername(name), true);
  assert.equal(incompatibleReason({}, name), null);

  const ruled = generateControlUsername({
    usernameRule: {
      pattern: '^[a-z0-9._-]{16}$', description: 'fixture rule',
      source: 'https://example.test/rules',
    },
  }, 'abc.def', bytes);
  assert.equal(ruled.length, 16);
  assert.equal(incompatibleReason({
    usernameRule: {
      pattern: '^[a-z0-9._-]{16}$', description: 'fixture rule',
      source: 'https://example.test/rules',
    },
  }, ruled), null);

  const impossible = generateControlUsername({
    usernameRule: { pattern: '^never$', description: 'impossible',
      source: 'https://example.test/rules' },
  }, 'abc', bytes);
  assert.equal(impossible, null);
});

test('control Found demotes an absence verdict without mutating it or retaining profile data', () => {
  const primary = {
    name: 'Codecademy', category: 'education', url: 'https://example.test/alice',
    status: 'found', confidence: 0.9, statusCode: 200, bodyHash: 'primary-hash',
    detectionMethod: 'http', reasonCodes: ['site_expected_status'],
    evidence: { method: 'http', statusCode: 200, bodyHash: 'primary-hash',
      reasons: ['site_expected_status'] },
    profile: { displayName: 'Alice' }, profileMetadata: { displayName: 'Alice' },
    profileProvenance: { name: { schema: 'html_title' } },
    captureMetadata: { title: 'Alice' },
    enrichment: { fields: {} }, clues: [{ clue: 'private' }], entityLinks: ['private'],
    displayName: 'Alice',
  };
  const original = structuredClone(primary);
  const demoted = applyControlOutcome(primary, 'found');
  assert.equal(demoted.status, 'unknown');
  assert.equal(demoted.confidence, 0.3);
  assert.equal(demoted.sourceNeedsFix, true);
  assert.deepEqual(demoted.reasonCodes, ['site_expected_status', 'control_probe_also_found']);
  assert.deepEqual(demoted.evidence.reasons, demoted.reasonCodes);
  assert.deepEqual(demoted.evidence, { ...primary.evidence, reasons: demoted.reasonCodes });
  assert.deepEqual(demoted.controlProbe, { eligible: true, outcome: 'control_found', demoted: true });
  for (const key of ['profile', 'profileMetadata', 'profileProvenance', 'captureMetadata', 'enrichment', 'clues', 'entityLinks', 'displayName']) {
    assert.equal(Object.hasOwn(demoted, key), false, key);
  }
  for (const key of ['name', 'category', 'url', 'statusCode', 'bodyHash', 'detectionMethod']) {
    assert.equal(demoted[key], primary[key], key);
  }
  assert.deepEqual(primary, original);
});

test('not-found control preserves verdict evidence; other statuses are inconclusive', () => {
  const primary = {
    status: 'found', confidence: 0.68, reasonCodes: ['site_status_code_200'],
    evidence: { evidenceHash: 'unchanged' }, url: 'https://example.test/alice',
    captureMetadata: { title: 'Alice' }, profileProvenance: { name: { schema: 'html_title' } },
  };
  const corroborated = applyControlOutcome(primary, 'not_found');
  const { controlProbe, ...unchanged } = corroborated;
  assert.deepEqual(unchanged, primary);
  assert.deepEqual(corroborated.controlProbe, {
    eligible: true, outcome: 'control_not_found', demoted: false,
  });
  for (const status of ['blocked', 'unknown', 'timeout', 'error', 'skipped']) {
    const result = applyControlOutcome(primary, status);
    assert.equal(result.status, 'found');
    assert.deepEqual(result.reasonCodes, primary.reasonCodes);
    assert.equal(result.controlProbe.outcome, 'control_inconclusive');
    assert.equal(result.controlProbe.demoted, false);
  }
});

test('control budget enforces a concurrent cap and keeps exact denominator invariants', () => {
  const budget = createControlProbeBudget();
  const slots = Array.from({ length: 41 }, () => budget.reserve());
  assert.equal(slots.filter(Boolean).length, 40);
  assert.equal(slots.filter(slot => slot === null).length, 1);
  for (const [index, slot] of slots.filter(Boolean).entries()) {
    assert.equal(slot.start(), true);
    slot.finish(index % 3 === 0 ? 'demoted' : index % 3 === 1 ? 'corroborated' : 'inconclusive');
  }
  const summary = budget.summary();
  assert.equal(summary.eligible, 41);
  assert.equal(summary.attempted, 40);
  assert.equal(summary.capSkipped, 1);
  assert.equal(summary.eligible, summary.attempted + summary.unavailable + summary.capSkipped);
  assert.equal(summary.attempted, summary.demoted + summary.corroborated + summary.inconclusive);

  const unavailableBudget = createControlProbeBudget();
  unavailableBudget.reserve().unavailable();
  const unavailableSummary = unavailableBudget.summary();
  assert.equal(unavailableSummary.eligible, unavailableSummary.attempted +
    unavailableSummary.unavailable + unavailableSummary.capSkipped);
  const empty = createControlProbeBudget().summary();
  assert.deepEqual(Object.values(empty).slice(1), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(empty.enabled, true);
  assert.ok(Object.entries(empty).filter(([key]) => key !== 'enabled')
    .every(([, value]) => Number.isFinite(value)));
});

test('priority control retains a budget slot and releases it if no control is needed', () => {
  const budget = createControlProbeBudget({ priorityPending: true });
  const slots = Array.from({ length: 39 }, () => budget.reserve());
  assert.ok(slots.every(Boolean));
  assert.equal(budget.reserve(), null);
  const priority = budget.reserve(true);
  assert.ok(priority);
  for (const slot of slots) { slot.start(); slot.finish('corroborated'); }
  priority.start();
  priority.finish('inconclusive', true);
  assert.deepEqual(budget.summary(), { enabled: true, eligible: 41, attempted: 40,
    demoted: 1, corroborated: 39, inconclusive: 1, unavailable: 0, capSkipped: 1 });
  const released = createControlProbeBudget({ priorityPending: true });
  released.releasePriority();
  assert.equal(Array.from({ length: 40 }, () => released.reserve()).filter(Boolean).length, 40);
});

test('handleScan limits controls, discards control data, and includes honest done summaries', async () => {
  const fixtureSite = {
    name: 'Control fixture', sourceId: 'control-fixture', category: 'test',
    url: 'https://example.test/{}',
  };
  let fixtureSites = [fixtureSite];
  const config = require('../lib/config');
  config.SITES = [fixtureSite];
  config.getScanSites = () => fixtureSites;
  const scheduler = require('../lib/scan-scheduler');
  const recordHealth = scheduler.recordSourceHealth;
  const cooldownResult = scheduler.sourceCooldownResult;
  const healthCalls = [];
  scheduler.reserveScanSlot = () => true;
  scheduler.refundScanSlot = () => {};
  scheduler.verifyTurnstile = async () => true;
  scheduler.acquireScanCapacity = () => ({ ready: Promise.resolve(true), cancel() {} });
  scheduler.releaseScanCapacity = () => {};
  scheduler.sourceCooldownResult = () => null;
  scheduler.recordSourceHealth = (...args) => {
    healthCalls.push(args);
    recordHealth(...args);
  };
  const suppression = require('../lib/suppression');
  let suppressedControl = null;
  suppression.isSuppressed = name => name === suppressedControl;
  const controlModule = require('../lib/control-probe');
  const generate = controlModule.generateControlUsername;
  const generated = [];
  let unavailable = false;
  controlModule.generateControlUsername = () => {
    if (unavailable) return null;
    const next = ['blocked-control', 'safe-control'][generated.length] || 'safe-control';
    generated.push(next);
    return next;
  };
  const probeEngine = require('../lib/probe-engine');
  const calls = [];
  let controlStatus = 'found';
  let primaryStatus = 'found';
  let primaryReasons = ['site_expected_status'];
  let instagramGate = null;
  let resolveInstagram;
  let otherPrimaries = 0;
  probeEngine.probeWithDeadline = (site, username, deadline, options) => {
    calls.push({ site: site.name, username, deadline, options });
    const control = username !== 'primary-user';
    if (instagramGate && !control && site.name !== 'Instagram' && ++otherPrimaries === 40) resolveInstagram();
    return {
      cancel() {},
      controller: new AbortController(),
      promise: (instagramGate && !control && site.name === 'Instagram' ? instagramGate : Promise.resolve()).then(() => control ? {
        name: 'hidden control result', url: `https://example.test/${username}`,
        status: controlStatus, bodyHash: 'hidden-body-hash',
        profile: { displayName: 'hidden profile' }, clues: [{ clue: 'hidden clue' }],
      } : {
        name: site.name, category: site.category,
        url: 'https://example.test/primary-user', status: primaryStatus,
        statusCode: 200, bodyHash: 'primary-body-hash', detectionMethod: 'http',
        reasonCodes: concurrent && site.name === 'Instagram'
          ? ['instagram_profile_identity_match'] : primaryReasons,
      }),
    };
  };
  const scanWaves = require('../lib/scan-waves');
  const actualRunScanWaves = scanWaves.runScanWaves;
  let concurrent = false;
  scanWaves.engineWaveRequested = () => false;
  scanWaves.planScanWaves = () => ({
    normal: { total: fixtureSites.length, queue: fixtureSites, skipped: [] },
    engine: { total: 0, queue: [], skipped: [] }, total: fixtureSites.length, scheduled: fixtureSites.length, skipped: 0,
  });
  scanWaves.runScanWaves = async (waves, options) => {
    if (concurrent) return actualRunScanWaves(waves, options);
    for (const [index, site] of waves[0].plan.queue.entries()) {
      const result = await options.probe(site);
      options.onResult(result, site, index + 1);
    }
    return fixtureSites.length;
  };
  let followUps = 0;
  const followUpModule = require('../lib/scan-follow-up');
  followUpModule.createScanFollowUp = () => async result => { followUps++; return result; };
  const { handleScan } = require('../lib/routes/scan');
  const requestScan = async () => {
    const req = new EventEmitter();
    req.socket = { remoteAddress: '127.0.0.1' };
    req.headers = {};
    const res = new EventEmitter();
    res.body = '';
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    res.writeHead = () => {};
    res.write = chunk => { res.body += chunk; };
    res.end = () => { res.writableEnded = true; finish(); };
    handleScan(req, res, new URL('http://localhost/api/check?username=primary-user'));
    await finished;
    return res.body.split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6)));
  };
  const env = process.env;
  const prior = { PROBE_STAGING: env.PROBE_STAGING, PROBE_CONTROL_PROBE: env.PROBE_CONTROL_PROBE };
  const seedHealth = blocks => {
    recordHealth(fixtureSite, { status: 'found' });
    for (let i = 0; i < blocks; i++) recordHealth(fixtureSite, { status: 'blocked' });
    healthCalls.length = 0;
  };
  const assertTwoBlocksPreserved = () => {
    assert.equal(cooldownResult(fixtureSite, 'primary-user'), null);
    recordHealth(fixtureSite, { status: 'blocked' });
    assert.ok(cooldownResult(fixtureSite, 'primary-user'));
  };
  try {
    env.PROBE_STAGING = '1';
    delete env.PROBE_CONTROL_PROBE;
    seedHealth(2);
    let events = await requestScan();
    const result = events.find(event => event.type === 'result');
    const done = events.find(event => event.type === 'done');
    assert.equal(result.status, 'unknown');
    assert.equal(result.reasonCodes.includes('control_probe_also_found'), true);
    assert.equal(result.sourceNeedsFix, true);
    assert.equal(healthCalls.length, 1);
    assert.equal(healthCalls[0][1].status, 'unknown');
    assertTwoBlocksPreserved();
    assert.deepEqual(done.controlProbe, {
      enabled: true, eligible: 1, attempted: 1, demoted: 1, corroborated: 0,
      inconclusive: 0, unavailable: 0, capSkipped: 0,
    });
    assert.equal(followUps, 0);
    const controlCall = calls.find(call => call.username !== 'primary-user');
    assert.equal(controlCall.deadline, 10000);
    assert.equal(typeof controlCall.options.plcFetch, 'function');
    assert.equal(events.some(event => JSON.stringify(event).includes(controlCall.username)), false);
    assert.equal(events.some(event => JSON.stringify(event).includes(
      `https://example.test/${encodeURIComponent(controlCall.username)}`)), false);
    assert.equal(events.some(event => JSON.stringify(event).includes('hidden-body-hash')), false);

    for (const status of ['not_found', 'blocked', 'unknown', 'timeout']) {
      seedHealth(2);
      controlStatus = status;
      events = await requestScan();
      const outcome = status === 'not_found' ? 'control_not_found' : 'control_inconclusive';
      assert.equal(events.find(event => event.type === 'result').status, 'found');
      assert.equal(healthCalls.length, 1);
      assert.equal(healthCalls[0][2], outcome);
      if (status === 'not_found') {
        recordHealth(fixtureSite, { status: 'blocked' });
        assert.equal(cooldownResult(fixtureSite, 'primary-user'), null);
      } else {
        assertTwoBlocksPreserved();
      }
    }

    seedHealth(2);
    unavailable = true;
    events = await requestScan();
    assert.equal(events.find(event => event.type === 'result').status, 'found');
    assert.equal(healthCalls.length, 1);
    assert.equal(healthCalls[0][2], 'control_unavailable');
    assertTwoBlocksPreserved();
    unavailable = false;

    seedHealth(2);
    fixtureSites = Array.from({ length: 40 }, (_, index) => ({
      ...fixtureSite, name: `Control fixture ${index}`, sourceId: `control-fixture-${index}`,
    })).concat(fixtureSite);
    controlStatus = 'found';
    events = await requestScan();
    assert.equal(events.filter(event => event.type === 'result').at(-1).status, 'found');
    assert.equal(events.find(event => event.type === 'done').controlProbe.capSkipped, 1);
    assert.equal(healthCalls.length, 41);
    assert.equal(healthCalls.at(-1)[2], 'cap_reached');
    assertTwoBlocksPreserved();
    fixtureSites = [fixtureSite];

    for (const reason of ['instagram_profile_identity_match', 'wikipedia_local_account_match',
      'wikimedia_global_account_match']) {
      primaryReasons = [reason];
      controlStatus = 'blocked';
      events = await requestScan();
      assert.equal(events.find(event => event.type === 'result').status, 'unknown');
      assert.deepEqual(events.find(event => event.type === 'done').controlProbe, {
        enabled: true, eligible: 1, attempted: 1, demoted: 1, corroborated: 0,
        inconclusive: 1, unavailable: 0, capSkipped: 0,
      });
      unavailable = true;
      events = await requestScan();
      assert.equal(events.find(event => event.type === 'result').controlProbe.outcome, 'control_unavailable');
      assert.equal(events.find(event => event.type === 'result').status, 'unknown');
      assert.equal(events.find(event => event.type === 'done').controlProbe.demoted, 1);
      unavailable = false;
    }
    primaryReasons = ['wikimedia_global_account_match'];
    controlStatus = 'not_found';
    fixtureSites = Array.from({ length: 41 }, (_, index) => ({
      ...fixtureSite, name: `Wikimedia ${index}`, sourceId: `wikimedia-${index}`,
    }));
    events = await requestScan();
    assert.equal(events.filter(event => event.type === 'result').at(-1).status, 'unknown');
    assert.deepEqual(events.find(event => event.type === 'done').controlProbe, {
      enabled: true, eligible: 41, attempted: 40, demoted: 1, corroborated: 40,
      inconclusive: 0, unavailable: 0, capSkipped: 1,
    });
    primaryReasons = ['site_expected_status'];
    controlStatus = 'found';
    fixtureSites = Array.from({ length: 40 }, (_, index) => ({
      ...fixtureSite, name: `Control fixture ${index}`, sourceId: `control-fixture-${index}`,
    })).concat({ ...fixtureSite, name: 'Instagram', sourceId: 'Instagram' });
    instagramGate = new Promise(resolve => { resolveInstagram = resolve; });
    concurrent = true;
    calls.length = 0;
    events = await requestScan();
    assert.equal(calls[0].username, 'primary-user');
    assert.equal(calls[0].site, 'Instagram');
    assert.equal(events.find(event => event.name === 'Instagram').controlProbe.outcome, 'control_found');
    assert.equal(events.find(event => event.name === 'Instagram').sourceNeedsFix, true);
    assert.equal(events.find(event => event.type === 'done').controlProbe.capSkipped, 1);
    assert.equal(events.some(event => JSON.stringify(event).includes('safe-control')), false);
    concurrent = false;
    instagramGate = null;
    fixtureSites = [fixtureSite];

    seedHealth(3);
    events = await requestScan();
    assert.equal(events.find(event => event.type === 'result').status, 'unknown');
    assert.ok(cooldownResult(fixtureSite, 'primary-user'));

    env.PROBE_CONTROL_PROBE = '0';
    calls.length = 0;
    seedHealth(2);
    events = await requestScan();
    assert.equal(calls.length, 1);
    recordHealth(fixtureSite, { status: 'blocked' });
    assert.equal(cooldownResult(fixtureSite, 'primary-user'), null);
    assert.deepEqual(events.find(event => event.type === 'done').controlProbe, {
      enabled: false, eligible: 0, attempted: 0, demoted: 0, corroborated: 0,
      inconclusive: 0, unavailable: 0, capSkipped: 0,
    });

    delete env.PROBE_CONTROL_PROBE;
    primaryReasons = ['site_positive_message'];
    seedHealth(2);
    events = await requestScan();
    assert.equal(events.find(event => event.type === 'result').status, 'found');
    recordHealth(fixtureSite, { status: 'blocked' });
    assert.equal(cooldownResult(fixtureSite, 'primary-user'), null);

    primaryStatus = 'blocked';
    seedHealth(2);
    await requestScan();
    assert.ok(cooldownResult(fixtureSite, 'primary-user'));
    primaryStatus = 'not_found';
    seedHealth(2);
    await requestScan();
    recordHealth(fixtureSite, { status: 'blocked' });
    assert.equal(cooldownResult(fixtureSite, 'primary-user'), null);
    primaryStatus = 'found';
    primaryReasons = ['site_expected_status'];
    generated.length = 0;
    suppressedControl = 'blocked-control';
    calls.length = 0;
    events = await requestScan();
    assert.equal(calls.some(call => call.username === 'blocked-control'), false);
    assert.equal(calls.some(call => call.username === 'safe-control'), true);
    assert.equal(events.some(event => JSON.stringify(event).includes('blocked-control')), false);
  } finally {
    recordHealth(fixtureSite, { status: 'found' });
    controlModule.generateControlUsername = generate;
    suppressedControl = null;
    if (prior.PROBE_STAGING === undefined) delete env.PROBE_STAGING;
    else env.PROBE_STAGING = prior.PROBE_STAGING;
    if (prior.PROBE_CONTROL_PROBE === undefined) delete env.PROBE_CONTROL_PROBE;
    else env.PROBE_CONTROL_PROBE = prior.PROBE_CONTROL_PROBE;
  }
});
