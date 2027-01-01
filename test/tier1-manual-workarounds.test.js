'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fixtures = require('./fixtures/tier1-manual-workarounds.json');
const { probeWithDeadline } = require('../lib/probe-engine');
const { NAMES, MAX_BYTES, GAP_MS, definition, target, observation,
  pairedResults, createEvaluator, validateEntry } = require('../tools/tier1-manual-workarounds');

const supported = ['Hashnode', 'Mixlr', 'CodeSandbox', 'Exercism', 'Peerlist'];
const env = { PROBE_STAGING: '1', RENDER: 'true', RENDER_SERVICE_NAME: 'probe-staging',
  RENDER_SERVICE_ID: 'synthetic-service', RENDER_INSTANCE_ID: 'synthetic-instance', PROBE_TIER1_LIVE: '1' };
const budget = { reserve: () => ({ reservedAt: Date.now(), sendBy: Date.now() + 5000 }) };
const controls = [
  { username: 'alice', expected: 'found', independentlyVerified: true },
  { username: 'bob', expected: 'found', independentlyVerified: true },
  { username: 'probe_fake_1', expected: 'not_found', independentlyVerified: true },
  { username: 'probe_fake_2', expected: 'not_found', independentlyVerified: true },
];
const entry = source => ({ source, controls,
  terms: { publicAutomationPermitted: true, reference: `${definition(source).urlMain}/terms`, reviewedAt: '2026-12-30' } });

for (const fixture of fixtures.sources) {
  test(`${fixture.name}: synthetic paired candidates never promote the catalogue`, () => {
    assert.equal(definition(fixture.name).undetectable, true);
    const positive = observation(fixture.name, 'alice', fixture.positive);
    const negative = observation(fixture.name, 'probe_fake_1', fixture.negative);
    assert.equal(positive.status, supported.includes(fixture.name) ? 'found' : 'unknown');
    assert.equal(negative.status, 'unknown');
    assert.equal(observation(fixture.name, 'other', fixture.positive).status, 'unknown');
    const rows = [positive, positive, negative, negative].map((row, i) => ({ ...row, ...controls[i] }));
    const result = pairedResults(rows);
    assert.equal(result.separated, supported.includes(fixture.name));
    assert.equal(result.decision, 'stays manual');
    assert.equal(result.controls[2].status, supported.includes(fixture.name) ? 'not_found' : 'unknown');
    assert.equal(pairedResults(rows.slice(1)).separated, false);
    assert.equal(pairedResults([{ ...rows[0], status: 'blocked' }, ...rows.slice(1)]).controls[2].status, 'unknown');
  });

  test(`${fixture.name}: blocked, quota, shell and echo are never absence or identity`, () => {
    for (const response of [
      { statusCode: 403, body: '' }, { statusCode: 429, body: '' },
      { statusCode: 200, body: '<title>Just a moment</title>alice' },
    ]) assert.equal(observation(fixture.name, 'alice', response).status, 'blocked');
    for (const body of ['<title>alice</title>', '{"username":"alice"}', '{"handle":"alice"}',
      '{"errors":[{"message":"quota exceeded"}],"data":{"user":null}}', 'null']) {
      assert.equal(observation(fixture.name, 'alice', { statusCode: 200, body }).status, 'unknown');
    }
    assert.equal(observation(fixture.name, 'alice', { statusCode: 503, body: '{}' }).status, 'unknown');
  });

  test(`${fixture.name}: production manual mechanism short-circuits all controls`, async () => {
    for (const control of controls) {
      const result = await probeWithDeadline(definition(fixture.name), control.username, 1000).promise;
      assert.equal(result.status, 'manual');
      assert.equal(result.statusCode, 0);
      assert.deepEqual(result.reasonCodes, ['manual_check_required']);
    }
  });
}

test('scope and targets explicitly distinguish public liveness, GraphQL and org subdomains', () => {
  assert.equal(fixtures.sources.length, 8);
  assert.deepEqual(fixtures.sources.map(row => row.name), NAMES);
  assert.throws(() => definition('GitHub'));
  const gql = new URL(target('Hashnode', 'alice'));
  assert.equal(gql.origin, 'https://gql.hashnode.com');
  assert.match(gql.searchParams.get('query'), /user\(username: "alice"\).*id username/);
  assert.equal(target('Exercism', 'alice'), 'https://exercism.org/api/v2/profiles/alice');
  assert.equal(target('Buy Me a Coffee', 'alice'), 'https://buymeacoffee.com/alice');
  assert.equal(target('Statuspage', 'alice'), 'https://alice.statuspage.io/api/v2/status.json');
});

test('live runner refuses sandbox, production, missing opt-in, unreviewed terms and invalid controls', () => {
  for (const overrides of [{ RENDER: '' }, { PROBE_STAGING: '' }, { PROBE_TIER1_LIVE: '' },
    { RENDER_SERVICE_NAME: 'probe' }, { RENDER_SERVICE_ID: '' }, { RENDER_INSTANCE_ID: '' }]) {
    assert.throws(() => createEvaluator({ budget, env: { ...env, ...overrides } }), /staging egress only/);
  }
  assert.throws(() => createEvaluator({ env }), /durable/);
  assert.throws(() => validateEntry({ ...entry('Hashnode'), terms: {} }), /terms/);
  assert.throws(() => validateEntry({ ...entry('Hashnode'), terms: {
    ...entry('Hashnode').terms, reference: 'https://example.org/terms' } }), /terms/);
  assert.throws(() => validateEntry({ ...entry('Hashnode'), terms: {
    ...entry('Hashnode').terms, reviewedAt: '2999-01-01' } }), /terms/);
  assert.throws(() => validateEntry({ ...entry('Hashnode'), controls: [controls[0], ...controls.slice(0, 3)] }), /control/);
  assert.throws(() => validateEntry({ ...entry('Hashnode'), controls: controls.map(row => ({ ...row, username: 'a.b' })) }), /control/);
});

test('robots checks API explicitly, holds disallowed profiles and makes no profile request', async () => {
  const seen = [];
  const delays = [];
  const run = createEvaluator({ env, budget, sleep: async ms => delays.push(ms), request: async (url, options) => {
    seen.push(url);
    assert.equal(options.maxBytes, MAX_BYTES);
    assert.equal(options.timeoutMs, 10000);
    return { statusCode: 200, headers: { 'content-type': 'text/plain' },
      body: 'User-agent: PROBE\nDisallow: /profiles/\nAllow: /api/' };
  } });
  const result = await run(entry('Exercism'));
  assert.deepEqual(seen, ['https://exercism.org/robots.txt']);
  assert.equal(result.robots[0].api.allowed, true);
  assert.equal(result.robots[0].profile.allowed, false);
  assert.equal(result.controls[0].status, 'blocked');
  assert.equal(result.separated, false);
  assert.ok(delays.every(ms => ms === GAP_MS));
  await assert.rejects(run(entry('Exercism')), /repeated/);
});

test('unavailable robots or transport, redirects, and blocked known controls cannot pass', async () => {
  for (const failure of ['robots', 'transport', 'redirect', 'blocked']) {
    let calls = 0;
    const run = createEvaluator({ env, budget, sleep: async () => {}, request: async url => {
      calls++;
      if (url.endsWith('/robots.txt')) {
        if (failure === 'robots') throw new Error('offline');
        return { statusCode: 200, headers: {}, body: 'User-agent: *\nAllow: /' };
      }
      if (failure === 'transport') throw new Error('offline');
      return { statusCode: failure === 'blocked' ? 429 : 302, body: '' };
    } });
    const result = await run(entry('Hashnode'));
    assert.equal(result.separated, false);
    assert.ok(result.controls.every(row => ['unknown', 'blocked'].includes(row.status)));
    if (failure === 'robots') {
      assert.equal(result.robots[0].api.available, false);
      assert.equal(result.robots[0].api.robotsStatus, 0);
    }
    assert.ok(calls <= 6);
  }
});

test('robots HTTP challenges retain status and hash evidence without probing profiles', async () => {
  const seen = [];
  const run = createEvaluator({ env, budget, sleep: async () => {}, request: async url => {
    seen.push(url);
    return { statusCode: 403, headers: {}, body: 'Cloudflare challenge' };
  } });
  const result = await run(entry('Peerlist'));
  assert.deepEqual(seen, ['https://peerlist.io/robots.txt']);
  assert.equal(result.robots[0].api.robotsStatus, 403);
  assert.match(result.robots[0].api.robotsSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.controls[0].status, 'blocked');
});

test('strict Hashnode pairing gates null absence and records response evidence', async () => {
  let calls = 0;
  const run = createEvaluator({ env, budget, sleep: async () => {}, request: async url => {
    calls++;
    if (url.endsWith('/robots.txt')) return { statusCode: 200, headers: {}, body: '' };
    const query = new URL(url).searchParams.get('query');
    const username = JSON.parse(query.match(/username: ("[^"]+")/)[1]);
    return { statusCode: 200, body: JSON.stringify({ data: { user: username.startsWith('probe_fake')
      ? null : { id: 'u1', username } } }) };
  } });
  const result = await run(entry('Hashnode'));
  assert.equal(result.separated, true);
  assert.deepEqual(result.controls.map(row => row.status), ['found', 'found', 'not_found', 'not_found']);
  assert.equal(calls, 6);
  assert.equal(result.decision, 'stays manual');
  assert.ok(result.controls.every(row => /^[a-f0-9]{64}$/.test(row.bodySha256) && row.bytes > 0));
});
