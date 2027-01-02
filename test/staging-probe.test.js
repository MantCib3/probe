'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createStagingHandler, extractControlMarkerEvidence } = require('../staging-probe');

const secret = 'a'.repeat(64);

test('marker discovery returns only redacted title templates and identity JSON paths', () => {
  const titleEvidence = extractControlMarkerEvidence({
    body: Buffer.from('<title>Alice Profile - Example</title>'), complete: true, truncated: false,
  }, 'Alice');
  assert.deepEqual(titleEvidence, {
    positiveIdentityMarkers: ['<title>{} Profile - Example</title>'], jsonIdentityPaths: [],
  });
  const jsonEvidence = extractControlMarkerEvidence({
    body: Buffer.from('{"user":{"login":"alice","name":"Alice Example"},"bio":"alice"}'),
    complete: true, truncated: false,
  }, 'alice');
  assert.deepEqual(jsonEvidence, { positiveIdentityMarkers: [], jsonIdentityPaths: ['/user/login'] });
  assert.equal(JSON.stringify(jsonEvidence).includes('alice'), false);
  assert.deepEqual(extractControlMarkerEvidence({
    body: Buffer.from('<title>Alice - Example</title>'), complete: false, truncated: false,
  }, 'Alice'), { positiveIdentityMarkers: [], jsonIdentityPaths: [] });
});
function setup(overrides = {}) {
  let calls = 0;
  const handler = createStagingHandler({
    enabled: true, secret,
    sites: [{ name: 'Example' }, { name: 'Manual', undetectable: true }],
    isValidUsername: value => /^[a-zA-Z0-9._-]{1,50}$/.test(value),
    readBody: async req => req.body,
    probeWithDeadline: () => {
      calls++;
      return { promise: Promise.resolve({ status: 'unknown', reasonCodes: ['fixture'] }), cancel() {} };
    },
    normalizeResult: value => value,
    deadlineMs: 15000,
    runtimeFingerprint: { classifierSha256: 'fixture' },
    deployment: { commit: 'fixture' },
    ...overrides,
  });
  async function request({ method = 'POST', authorization = `Bearer ${secret}`, body = '{"site":"Example","username":"alice"}', route = '/api/staging-probe' } = {}) {
    const req = { method, headers: { authorization }, body, setTimeout() {} };
    const res = new EventEmitter();
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.end = value => { res.payload = JSON.parse(value); res.writableEnded = true; };
    await handler(route, req, res);
    return res;
  }
  return { request, calls: () => calls };
}

test('staging verdict envelopes include the resolved catalogue and source identity', async () => {
  const { normalizeResult } = require('../lib/classifier');
  const catalogueHash = 'b'.repeat(64);
  const fixture = setup({
    sites: [{ name: 'Example', sourceId: 'fixture-source' }],
    runtimeFingerprint: { catalogueHash },
    normalizeResult,
  });
  const response = await fixture.request();
  assert.equal(response.status, 200);
  assert.equal(response.payload.result.provenance.catalogueHash, catalogueHash);
  assert.equal(response.payload.result.provenance.source.sourceId, 'fixture-source');
  assert.equal(response.payload.result.provenance.handle, 'alice');
  assert.match(response.payload.result.provenance.evidenceHash, /^[a-f0-9]{64}$/);
});

test('supplier allocation acceptance requires authentication, POST, bounded input and a configured callback', async () => {
  const route = '/api/staging-billing-supplier-acceptance';
  let calls = 0;
  const fixture = setup({ supplierAcceptance: async input => {
    calls++;
    assert.equal(input.action, 'status');
    return { maximumRequests: 2, paidExecutionEnabled: false };
  } });
  assert.equal((await fixture.request({ route, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, method: 'GET' })).status, 405);
  assert.equal(calls, 0);
  assert.equal((await fixture.request({ route, body: '{invalid' })).status, 400);
  const result = await fixture.request({ route, body: '{"action":"status"}' });
  assert.equal(result.status, 200);
  assert.equal(result.payload.acceptance.maximumRequests, 2);
  assert.equal(calls, 1);
  assert.equal((await setup().request({ route })).status, 404);
  const oversized = setup({ supplierAcceptance: async () => assert.fail('must not execute'),
    readBody: async (req, limit) => {
      assert.equal(limit, 16384);
      throw Object.assign(new Error('large'), { code: 'BODY_TOO_LARGE' });
    } });
  assert.equal((await oversized.request({ route })).status, 413);
});

test('staging is opt-in and refuses a missing or short key', async () => {
  assert.throws(() => setup({ secret: '' }), /at least 32 bytes/);
  assert.throws(() => setup({ secret: 'short' }), /at least 32 bytes/);
  const fixture = setup({ enabled: false, secret: '' });
  assert.equal((await fixture.request()).status, 404);
  assert.equal(fixture.calls(), 0);
});

test('guarded census requires a configured guard and rejects credentialed sources and body capture', async () => {
  const guarded = '{"site":"Example","username":"alice","guardedCensus":true}';
  assert.equal((await setup().request({ body: guarded })).status, 400);
  let guardOptions;
  const fixture = setup({
    sites: [{ name: 'Example' }, { name: 'Credentialed', credential: { env: 'KEY' } }],
    censusCampaign: {
      beginProbe: () => ({ requestGuard: () => {}, finish() {} }),
      status: () => ({ used: 0 }),
    },
    probeWithDeadline: (_site, _username, _deadline, options) => {
      guardOptions = options;
      return { promise: Promise.resolve({ status: 'unknown' }), cancel() {} };
    },
  });
  assert.equal((await fixture.request({ body: guarded })).status, 200);
  assert.equal(typeof guardOptions.requestGuard, 'function');
  assert.equal((await fixture.request({ body: guarded.replace('Example', 'Credentialed') })).status, 400);
  assert.equal((await fixture.request({ body: guarded.replace('true}', 'true,"captureLabBody":true}') })).status, 400);
  assert.equal((await fixture.request({ body: '{"guardedCensus":true,"census":{}}' })).status, 400);
});

test('guarded controls are opt-in, exclude held and credentialed sources, and forbid authenticated headers', async () => {
  const body = JSON.stringify({ site: 'Manual', username: 'alice', guardedControls: true,
    instanceId: 'instance', campaignId: 'campaign' });
  assert.equal((await setup().request({ body })).status, 400);
  let probeSite;
  let guard;
  let finished = 0;
  const fixture = setup({
    sites: [
      { name: 'Manual', undetectable: true },
      { name: 'Figma', undetectable: true },
      { name: 'Defunct', defunct: true },
      { name: 'Credentialed', undetectable: true, credential: { env: 'KEY' } },
      { name: 'Login', undetectable: true, requiresAuth: true },
      { name: 'OutsideScope' },
    ],
    controlCampaign: {
      beginProbe: () => ({ requestGuard: () => 'allowed', finish() { finished++; } }),
      status: () => ({ used: 0 }),
    },
    probeWithDeadline: (site, _username, _deadline, options) => {
      probeSite = site;
      guard = options.requestGuard;
      return { promise: Promise.resolve({ status: 'unknown' }), cancel() {} };
    },
  });
  const response = await fixture.request({ body });
  assert.equal(response.status, 200);
  assert.equal(response.payload.guardedControls.used, 0);
  assert.equal(probeSite.undetectable, false);
  assert.equal(finished, 1);
  assert.equal(guard({ headers: { 'User-Agent': 'PROBE' } }), 'allowed');
  for (const header of ['Cookie', 'Authorization', 'x-api-key']) {
    assert.throws(() => guard({ headers: { [header]: 'secret' } }),
      { code: 'staging_guard_credentials_or_custom_headers' });
  }
  for (const name of ['Figma', 'Defunct', 'Credentialed', 'Login', 'OutsideScope']) {
    assert.equal((await fixture.request({ body: body.replace('Manual', name) })).status, 400);
  }
  assert.equal((await fixture.request({ body: body.replace('true,', 'true,\"captureLabBody\":true,') })).status, 400);
  assert.equal((await fixture.request({ body: body.replace('true,', 'true,\"guardedCensus\":true,') })).status, 400);
});

test('defunct verification captures redacted identity markers under the same guarded campaign', async () => {
  const site = { name: 'BuzzFeed', url: 'https://example.com/{}', defunct: true, expectedStatus: 200 };
  let probeOptions;
  const fixture = setup({
    sites: [site],
    controlCampaign: {
      beginProbe: () => ({ requestGuard: () => 'reserved', finish() {} }),
      status: () => ({ used: 1 }),
    },
    probeWithDeadline: (_site, _username, _deadline, options) => {
      probeOptions = options;
      return {
        promise: Promise.resolve({ status: 'found', statusCode: 200, reasonCodes: ['site_expected_status'] }),
        labBody: Promise.resolve({
          body: Buffer.from('<title>Alice Profile - BuzzFeed</title>'), complete: true, truncated: false,
        }),
        cancel() {},
      };
    },
  });
  const response = await fixture.request({ body: JSON.stringify({
    site: site.name, username: 'Alice', guardedControls: true, captureControlMarkers: true,
    instanceId: 'instance', campaignId: 'campaign',
  }) });
  assert.equal(response.status, 200);
  assert.equal(typeof probeOptions.requestGuard, 'function');
  assert.equal(probeOptions.captureLabBody, true);
  assert.deepEqual(response.payload.controlMarkerEvidence, {
    positiveIdentityMarkers: ['<title>{} Profile - BuzzFeed</title>'], jsonIdentityPaths: [],
  });
  assert.equal(JSON.stringify(response.payload).includes('Alice'), false);
  assert.equal(response.payload.labBody, undefined);
});

test('guarded verification overlays identity markers without changing the catalog', async () => {
  const { classify } = require('../lib/classifier');
  const site = { name: 'BuzzFeed', url: 'https://example.com/{}', defunct: true, expectedStatus: 200 };
  let probedSite;
  const fixture = setup({
    sites: [site],
    controlCampaign: {
      beginProbe: () => ({ requestGuard: () => 'reserved', finish() {} }),
      status: () => ({ used: 1 }),
    },
    probeWithDeadline: (candidate, _username, _deadline, options) => {
      probedSite = candidate;
      assert.equal(typeof options.requestGuard, 'function');
      return { promise: Promise.resolve({ status: 'found', statusCode: 200, reasonCodes: ['site_positive_message'] }), cancel() {} };
    },
  });
  const response = await fixture.request({ body: JSON.stringify({
    site: site.name, username: 'alice', guardedControls: true,
    controlIdentityEvidence: { positiveIdentityMarkers: ['<title>{} Profile - BuzzFeed</title>'] },
    instanceId: 'instance', campaignId: 'campaign',
  }) });
  assert.equal(response.status, 200);
  assert.deepEqual(probedSite.positiveIdentityMarkers, ['<title>{} Profile - BuzzFeed</title>']);
  assert.equal(site.positiveIdentityMarkers, undefined);
  const classifyBody = (username, body) => classify(probedSite, username,
    probedSite.url.replace('{}', username), 200, {}, body, 'https', false, probedSite.expectedStatus).status;
  assert.equal(classifyBody('alice', '<title>alice Profile - BuzzFeed</title>'), 'found');
  assert.equal(classifyBody('bob', '<title>alice Profile - BuzzFeed</title>'), 'unknown');
});

test('API identity evidence requires a guarded JSON equality predicate for the requested username', async () => {
  const { classifyJsonResponse } = require('../source-request-adapter');
  const site = { name: 'Gitea', url: 'https://gitea.com/api/v1/users/{}', defunct: true, expectedStatus: 200 };
  let probedSite;
  const fixture = setup({
    sites: [site],
    controlCampaign: {
      beginProbe: () => ({ requestGuard: () => 'reserved', finish() {} }),
      status: () => ({ used: 1 }),
    },
    probeWithDeadline: candidate => {
      probedSite = candidate;
      return { promise: Promise.resolve({ status: 'found', statusCode: 200, reasonCodes: ['adapter_json_positive'] }), cancel() {} };
    },
  });
  const response = await fixture.request({ body: JSON.stringify({
    site: site.name, username: 'alice', guardedControls: true,
    controlIdentityEvidence: { jsonPositivePath: '/login' },
    instanceId: 'instance', campaignId: 'campaign',
  }) });
  assert.equal(response.status, 200);
  const predicate = probedSite.requestAdapter.response.json.positive;
  assert.deepEqual(predicate, { path: '/login', op: 'equals', value: 'alice' });
  assert.deepEqual(classifyJsonResponse(probedSite.requestAdapter, '{"login":"alice"}'),
    { status: 'found', reason: 'adapter_json_positive' });
  assert.deepEqual(classifyJsonResponse(probedSite.requestAdapter, '{"login":"someone-else"}'),
    { status: 'unknown', reason: 'adapter_json_inconclusive' });
  const invalid = await fixture.request({ body: JSON.stringify({
    site: site.name, username: 'alice', guardedControls: true,
    controlIdentityEvidence: { jsonPositivePath: '/alice/login' },
    instanceId: 'instance', campaignId: 'campaign',
  }) });
  assert.equal(invalid.status, 400);
});

test('guarded control campaign commands require staging authentication and no conflicting fields', async () => {
  const fixture = setup({ controlCampaign: { command: () => ({ used: 0 }) } });
  const body = '{"controlCampaign":{"action":"start"}}';
  assert.equal((await fixture.request({ body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ body })).payload.guardedControls.used, 0);
  assert.equal((await fixture.request({ body: '{"controlCampaign":{},"site":"Manual"}' })).status, 400);
});

test('campaign commands are authenticated, bounded, and do not invoke a profile probe', async () => {
  const seen = [];
  const fixture = setup({ censusCampaign: { command: input => { seen.push(input); return { used: 0 }; } } });
  const body = '{"guardedCampaign":{"action":"start"}}';
  assert.equal((await fixture.request({ body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ body, method: 'GET' })).status, 405);
  assert.equal((await fixture.request({ body })).payload.guardedCampaign.used, 0);
  assert.equal(fixture.calls(), 0);
  assert.deepEqual(seen, [{ action: 'start' }]);
  assert.equal((await fixture.request({ body: '{"guardedCampaign":{},"site":"Example"}' })).status, 400);
  assert.equal((await setup().request({ body })).status, 404);
});

test('body capture is authenticated, explicitly requested and returned separately from the verdict', async () => {
  let captures = 0;
  const fixture = setup({ probeWithDeadline: (_site, _username, _deadline, options) => {
    const enabled = options?.captureLabBody === true;
    if (enabled) captures++;
    return {
      promise: Promise.resolve({ status: 'found', reasonCodes: ['fixture'] }),
      ...(enabled ? { labBody: Promise.resolve({ body: Buffer.from('profile'), complete: true, truncated: false, statusCode: 200 }) } : {}),
      cancel() {},
    };
  } });
  const body = '{"site":"Example","username":"alice","captureLabBody":true}';
  assert.equal((await fixture.request({ body, authorization: '' })).status, 401);
  assert.equal(captures, 0);
  const response = await fixture.request({ body });
  assert.equal(response.payload.result.status, 'found');
  assert.equal(response.payload.result.labBody, undefined);
  assert.equal(Buffer.from(response.payload.labBody.body, 'base64').toString(), 'profile');
  assert.equal(typeof response.payload.captureWaitMs, 'number');
  assert.equal((await fixture.request()).payload.labBody, undefined);
  assert.equal((await fixture.request({ body: body.replace('true', '"yes"') })).status, 400);
});

test('rich clues are opt-in, authenticated and do not alter the staging verdict', async () => {
  const https = require('node:https');
  const site = require('../sites.json').find(item => item.name === 'GitHub');
  const result = { status: 'found', confidence: 0.9, reasonCodes: ['fixture'], evidence: { bodyHash: 'fixture' },
    enrichment: { source: { fetchedUrl: 'https://api.github.com/users/alice' } } };
  let fetches = 0;
  const get = test.mock.method(https, 'get', (_url, _options, callback) => {
    fetches++;
    const req = new EventEmitter();
    req.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = true;
      res.destroy = () => {};
      callback(res);
      res.emit('data', Buffer.from('[{"provider":"twitter","url":"https://x.com/fixture"}]'));
      res.emit('end');
    });
    return req;
  });
  try {
    const fixture = setup({ sites: [site], probeWithDeadline: (_site, _username, _deadline, options) => ({
      promise: Promise.resolve(result), cancel() {},
      ...(options?.captureLabBody ? { labBody: Promise.resolve({
        body: Buffer.from('{"login":"alice"}'), complete: true, truncated: false,
      }) } : {}),
    }) });
    const body = '{"site":"GitHub","username":"alice","captureRichClues":true}';
    assert.equal((await fixture.request({ body, authorization: '' })).status, 401);
    const plain = await fixture.request({ body: '{"site":"GitHub","username":"alice"}' });
    assert.equal(fetches, 0);
    const enriched = await fixture.request({ body });
    assert.equal(fetches, 1);
    assert.equal(enriched.payload.result.clues[0].verdictContribution, 'none');
    const { clues, ...verdict } = enriched.payload.result;
    assert.deepEqual(verdict, plain.payload.result);
    assert.equal(enriched.payload.labBody, undefined);
  } finally { get.mock.restore(); }
});

test('public SSH comparison requires authentication and accepts only two bounded account selectors', async () => {
  const https = require('node:https');
  const field = value => {
    const bytes = Buffer.from(value), length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const publicKey = `ssh-ed25519 ${Buffer.concat([field('ssh-ed25519'), field(Buffer.alloc(32, 7))]).toString('base64')}`;
  let fetches = 0;
  const get = test.mock.method(https, 'get', (_url, _options, callback) => {
    fetches++;
    const req = new EventEmitter();
    req.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = true;
      res.destroy = () => {};
      callback(res);
      res.emit('data', Buffer.from(publicKey));
      res.emit('end');
    });
    return req;
  });
  try {
    const fixture = setup();
    const body = JSON.stringify({ sshMatch: {
      left: { provider: 'GitHub', username: 'fixture1' },
      right: { provider: 'GitLab', username: 'fixture2' },
    } });
    assert.equal((await fixture.request({ body, authorization: '' })).status, 401);
    assert.equal(fetches, 0);
    const response = await fixture.request({ body });
    assert.equal(response.status, 200);
    assert.equal(fetches, 2);
    assert.equal(fixture.calls(), 0);
    assert.equal(response.payload.sshMatch.clues[0].verdictContribution, 'none');
    assert.match(response.payload.sshMatch.note, /not proof of control or person identity/);
    assert.equal(JSON.stringify(response.payload).includes(publicKey), false);
    assert.equal((await fixture.request({ body: body.replace('"fixture1"', '"../admin"') })).status, 400);
    assert.equal(fetches, 2);
  } finally { get.mock.restore(); }
});

test('captured Keybase claims stay separate from the unchanged verdict without a follow-up fetch', async () => {
  const site = require('../sites.json').find(item => item.name === 'Keybase');
  const fetchedUrl = 'https://keybase.io/_/api/1.0/user/lookup.json?usernames=alice&fields=basics,proofs_summary';
  const result = { status: 'found', confidence: 0.9, reasonCodes: ['fixture'], evidence: { bodyHash: 'fixture' },
    enrichment: { source: { fetchedUrl } } };
  const body = { them: [{ basics: { username: 'alice' }, proofs_summary: { all: [{
    proof_type: 'twitter', nametag: 'fixture', service_url: 'https://x.com/fixture',
  }] } }] };
  const fixture = setup({ sites: [site], probeWithDeadline: (_site, _username, _deadline, options) => ({
    promise: Promise.resolve(result), cancel() {},
    ...(options?.captureLabBody ? { labBody: Promise.resolve({
      body: Buffer.from(JSON.stringify(body)), complete: true, truncated: false,
    }) } : {}),
  }) });
  const response = await fixture.request({ body: '{"site":"Keybase","username":"alice","captureRichClues":true}' });
  assert.equal(response.status, 200);
  const { clues, captureEmptyReason, archiveTrace, ...verdict } = response.payload.result;
  assert.deepEqual(verdict, result);
  assert.equal(captureEmptyReason.code, 'not_attempted');
  assert.deepEqual(archiveTrace, { items: [], checks: [], message: 'archive traces not checked' });
  assert.equal(clues[0].provenance.extractionMethod, 'keybase_proofs_summary');
  assert.equal(clues[0].payload.assertion, 'self_asserted');
});

test('body retention cleanup is authenticated and remains separate from paid execution', async () => {
  let calls = 0;
  const fixture = setup({ bodyRetention: async () => { calls++; return { deleted: 2 }; } });
  const route = '/api/staging-body-retention';
  assert.equal((await fixture.request({ route, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, method: 'GET' })).status, 405);
  assert.equal((await fixture.request({ route })).payload.retention.deleted, 2);
  assert.equal((await fixture.request({ route })).status, 429);
  assert.equal(calls, 1);
  assert.equal(fixture.calls(), 0);
  assert.equal((await setup().request({ route })).status, 404);
});

test('body retention reports cleanup failures without exposing their details', async () => {
  const fixture = setup({ bodyRetention: async () => { throw new Error('private database detail'); } });
  const response = await fixture.request({ route: '/api/staging-body-retention' });
  assert.equal(response.status, 503);
  assert.equal(response.payload.error, 'Lab body retention cleanup failed.');
  assert.equal(JSON.stringify(response.payload).includes('private database detail'), false);
});

test('unauthenticated, wrong-key, and wrong-method requests do not probe', async () => {
  const fixture = setup();
  for (const authorization of ['', `Bearer ${'b'.repeat(64)}`, secret]) {
    assert.equal((await fixture.request({ authorization })).status, 401);
  }
  assert.equal((await fixture.request({ method: 'GET' })).status, 405);
  assert.equal(fixture.calls(), 0);
});

test('health exposes fingerprints and commit only after authentication', async () => {
  const fixture = setup();
  const response = await fixture.request({ method: 'GET', route: '/api/staging-health' });
  assert.equal(response.status, 200);
  assert.equal(response.payload.deployment.commit, 'fixture');
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(fixture.calls(), 0);
});

test('billing health requires authentication, is bounded and reports failures explicitly', async () => {
  let checks = 0;
  const fixture = setup({ billingHealth: async () => { checks++; return { tls: true, readOnly: true }; } });
  const route = '/api/staging-billing-health';
  assert.equal((await fixture.request({ route, method: 'GET', authorization: '' })).status, 401);
  assert.equal(checks, 0);
  assert.equal((await fixture.request({ route })).status, 405);
  const result = await fixture.request({ route, method: 'GET' });
  assert.equal(result.status, 200);
  assert.equal(result.payload.database.readOnly, true);
  assert.equal((await fixture.request({ route, method: 'GET' })).status, 429);
  assert.equal(checks, 1);
  const failed = setup({ billingHealth: async () => { throw new Error('private connection details'); } });
  const failure = await failed.request({ route, method: 'GET' });
  assert.equal(failure.status, 503);
  assert.equal(JSON.stringify(failure.payload).includes('private connection details'), false);
  assert.equal((await setup().request({ route, method: 'GET' })).status, 404);
});

test('invalid JSON, arbitrary URLs, manual sources and invalid usernames are rejected', async () => {
  const fixture = setup();
  for (const body of ['null', '{', '{"site":"https://example.com","username":"alice"}', '{"site":"Manual","username":"alice"}', '{"site":"Example","username":"a/b"}']) {
    assert.equal((await fixture.request({ body })).status, 400);
  }
  assert.equal(fixture.calls(), 0);
});

test('recovery migration/check is authenticated, bounded, separately confirmed and does not invoke accounting or providers', async () => {
  let checks = 0;
  const fixture = setup({ billingRecovery: async () => {
    checks++;
    return { migrations: 2, checks: ['fixture'], fixturesRemoved: true, providerRequests: 0, paymentRequests: 0 };
  }, billingAccounting: async () => assert.fail('Original accounting must not run.') });
  const route = '/api/staging-billing-recovery';
  const body = '{"confirmation":"migrate-and-uuid-owned-recovery-fixtures-v1"}';
  assert.equal((await fixture.request({ route, body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, method: 'GET' })).status, 405);
  for (const invalid of ['{}','{"confirmation":"uuid-owned-accounting-fixtures-v1"}',
    '{"confirmation":"migrate-and-uuid-owned-recovery-fixtures-v1","extra":true}']) {
    assert.equal((await fixture.request({ route, body: invalid })).status, 400);
  }
  const result = await fixture.request({ route, body });
  assert.equal(result.status, 200);
  assert.equal(result.payload.recovery.fixturesRemoved, true);
  assert.equal(result.payload.recovery.paymentRequests, 0);
  assert.equal(checks, 1);
  assert.equal((await fixture.request({ route, body })).status, 429);
  assert.equal((await setup().request({ route, body })).status, 404);
  assert.equal(fixture.calls(), 0);
});
test('hosted sandbox recovery action requires its own exact bounded confirmation', async () => {
  let calls = 0;
  const fixture = setup({ stripeSetup: async input => { calls++; return { action: input.action, supplierRequests: 0 }; } });
  const route = '/api/staging-billing-stripe-setup';
  const body = '{"action":"recovery-start","guestId":"7604ef47-7cb3-4d65-8d48-0ca2f879becd","confirmation":"stripe-test-recovery-one-checkout-v1"}';
  assert.equal((await fixture.request({ route, body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, body: body.replace('stripe-test-recovery-one-checkout-v1','stripe-test-setup-only-v1') })).status, 400);
  assert.equal((await fixture.request({ route, body: body.replace('recovery-start','pay') })).status, 400);
  assert.equal((await fixture.request({ route, body: body.replace('}', ',"amount":100}') })).status, 400);
  const result = await fixture.request({ route, body });
  assert.equal(result.status, 200);
  assert.equal(result.payload.setup.action, 'recovery-start');
  assert.equal(calls, 1);
});
test('sandbox replacement uses separate confirmation and rejects payment/extra fields', async () => {
  let calls = 0;
  const fixture = setup({ stripeSetup: async input => { calls++; return { action: input.action }; } });
  const route = '/api/staging-billing-stripe-setup';
  const body = '{"action":"replacement-start","guestId":"7604ef47-7cb3-4d65-8d48-0ca2f879becd","confirmation":"stripe-test-replacement-one-setup-v1"}';
  assert.equal((await fixture.request({ route, body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, body: body.replace('replacement-start','pay') })).status, 400);
  assert.equal((await fixture.request({ route, body: body.replace('}', ',"amount":100}') })).status, 400);
  assert.equal((await fixture.request({ route, body })).status, 200);
  assert.equal(calls, 1);
});

test('accounting writes require authentication, POST, explicit confirmation and a bounded body', async () => {
  let checks = 0;
  const fixture = setup({ billingAccounting: async () => { checks++; return { fixtureWrites: true, fixturesRemoved: true }; } });
  const route = '/api/staging-billing-accounting';
  const body = '{"confirmation":"uuid-owned-accounting-fixtures-v1"}';
  assert.equal((await fixture.request({ route, body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, body, method: 'GET' })).status, 405);
  for (const invalid of ['null', '{', '[]', '{}', '{"confirmation":"other"}',
    '{"confirmation":"uuid-owned-accounting-fixtures-v1","url":"https://example.com"}']) {
    assert.equal((await fixture.request({ route, body: invalid })).status, 400);
  }
  assert.equal(checks, 0);
  assert.equal((await fixture.request({ route, body })).status, 200);
  assert.equal((await fixture.request({ route, body })).status, 429);
  assert.equal(checks, 1);
  assert.equal((await setup().request({ route, body })).status, 404);
  const large = setup({ billingAccounting: async () => { checks++; },
    readBody: async () => { throw Object.assign(new Error('large'), { code: 'BODY_TOO_LARGE' }); } });
  assert.equal((await large.request({ route, body })).status, 413);
  assert.equal(checks, 1);
});

test('accounting checks exclude concurrent invocations and report cleanup failures without secrets', async () => {
  let finish;
  const route = '/api/staging-billing-accounting';
  const body = '{"confirmation":"uuid-owned-accounting-fixtures-v1"}';
  const fixture = setup({ billingAccounting: () => new Promise(resolve => { finish = resolve; }) });
  const first = fixture.request({ route, body });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await fixture.request({ route, body })).status, 429);
  finish({ fixturesRemoved: true });
  assert.equal((await first).status, 200);
  const failed = setup({ billingAccounting: async () => { throw new Error('private connection details'); } });
  const result = await failed.request({ route, body });
  assert.equal(result.status, 503);
  assert.equal(JSON.stringify(result.payload).includes('private connection details'), false);
});

test('Stripe readiness requires authentication and shares the bounded database readiness budget', async () => {
  let checks = 0;
  const fixture = setup({ stripeHealth: async () => { checks++; return { mode: 'test', paymentRequests: 0 }; },
    billingHealth: async () => { throw new Error('Shared budget should prevent this call.'); } });
  const route = '/api/staging-billing-stripe-health';
  assert.equal((await fixture.request({ route, method: 'GET', authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route })).status, 405);
  assert.equal(checks, 0);
  const response = await fixture.request({ route, method: 'GET' });
  assert.equal(response.status, 200);
  assert.equal(response.payload.stripe.mode, 'test');
  assert.equal((await fixture.request({ route: '/api/staging-billing-health', method: 'GET' })).status, 429);
  assert.equal((await fixture.request({ route, method: 'GET' })).status, 429);
  assert.equal(checks, 1);
  assert.equal((await setup().request({ route, method: 'GET' })).status, 404);
  const failed = setup({ stripeHealth: async () => { throw new Error('private account details'); } });
  const failure = await failed.request({ route, method: 'GET' });
  assert.equal(failure.status, 503);
  assert.equal(JSON.stringify(failure.payload).includes('private account details'), false);
});

test('sandbox setup requires authenticated explicit bounded confirmation and excludes concurrent calls', async () => {
  const route = '/api/staging-billing-stripe-setup';
  const body = JSON.stringify({ action: 'start', guestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    confirmation: 'stripe-test-setup-only-v1' });
  let calls = 0;
  let finish;
  const fixture = setup({ stripeSetup: async input => {
    calls++;
    assert.equal(input.action, 'start');
    return new Promise(resolve => { finish = resolve; });
  } });
  assert.equal((await fixture.request({ route, body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, body, method: 'GET' })).status, 405);
  for (const invalid of ['null', '{}', '[1]', '{', body.replace('start', 'collect'),
    body.replace('aaaaaaaa-aaaa', 'invalid')]) {
    assert.equal((await fixture.request({ route, body: invalid })).status, 400);
  }
  assert.equal(calls, 0);
  const first = fixture.request({ route, body });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await fixture.request({ route, body })).status, 429);
  finish({ sandbox: true });
  assert.equal((await first).status, 200);
  assert.equal((await fixture.request({ route, body })).status, 429);
  assert.equal(calls, 1);
  assert.equal((await setup().request({ route, body })).status, 404);
});

test('test-payment action requires its own exact confirmation and fixed scenario', async () => {
  let calls = 0;
  const fixture = setup({ stripeSetup: async input => { calls++; return { scenario: input.scenario }; } });
  const route = '/api/staging-billing-stripe-setup';
  const input = { action: 'pay', guestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    scenario: 'success', confirmation: 'stripe-test-payments-v1' };
  for (const changes of [{ confirmation: 'stripe-test-setup-only-v1' }, { scenario: 'custom' },
    { amount: 100000 }, { action: 'refund' }]) {
    assert.equal((await fixture.request({ route, body: JSON.stringify({ ...input, ...changes }) })).status, 400);
  }
  assert.equal(calls, 0);
  assert.equal((await fixture.request({ route, body: JSON.stringify(input) })).status, 200);
  assert.equal(calls, 1);
});

test('supplier trial is authenticated, bounded and never accepts caller controls or retries', async () => {
  let calls = 0;
  const fixture = setup({ supplierTrial: async () => { calls++; return { maximumRequests: 4 }; } });
  const route = '/api/staging-billing-supplier-trial';
  const input = { action: 'start', confirmation: 'four-http-requests-no-retries-v1' };
  const body = JSON.stringify(input);
  assert.equal((await fixture.request({ route, body, authorization: '' })).status, 401);
  assert.equal((await fixture.request({ route, body, method: 'GET' })).status, 405);
  for (const invalid of ['null', '{', JSON.stringify({ ...input, mode: 'browser' }),
    JSON.stringify({ ...input, action: 'retry' })]) {
    assert.equal((await fixture.request({ route, body: invalid })).status, 400);
  }
  assert.equal(calls, 0);
  assert.equal((await fixture.request({ route, body })).status, 200);
  assert.equal(calls, 1);
  assert.equal((await setup().request({ route, body })).status, 404);
});

test('oversized bodies are rejected explicitly', async () => {
  const fixture = setup({ readBody: async () => { throw Object.assign(new Error('large'), { code: 'BODY_TOO_LARGE' }); } });
  assert.equal((await fixture.request()).status, 413);
  assert.equal(fixture.calls(), 0);
});

test('valid input uses the supplied production probe without promoting unknown', async () => {
  const fixture = setup();
  const response = await fixture.request();
  assert.equal(response.status, 200);
  assert.equal(response.payload.result.status, 'unknown');
  assert.equal(fixture.calls(), 1);
});

test('two in-flight probes exhaust capacity and release it after completion', async () => {
  const pending = [];
  const fixture = setup({ probeWithDeadline: () => ({ promise: new Promise(resolve => pending.push(resolve)), cancel() {} }) });
  const first = fixture.request();
  const second = fixture.request();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await fixture.request()).status, 429);
  pending.splice(0).forEach(resolve => resolve({ status: 'unknown' }));
  await Promise.all([first, second]);
  const next = fixture.request();
  await new Promise(resolve => setImmediate(resolve));
  pending[0]({ status: 'unknown' });
  assert.equal((await next).status, 200);
});

test('hourly request budget is global and bounded', async () => {
  const fixture = setup();
  for (let i = 0; i < 120; i++) assert.equal((await fixture.request()).status, 200);
  const limited = await fixture.request();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['Retry-After']) > 0);
  assert.equal(fixture.calls(), 120);
});

test('probe failures are HTTP errors rather than unknown success results', async () => {
  const fixture = setup({ probeWithDeadline: () => ({ promise: Promise.reject(new Error('fixture failure')), cancel() {} }) });
  const response = await fixture.request();
  assert.equal(response.status, 500);
  assert.equal(response.payload.ok, false);
  assert.equal(response.payload.result, undefined);
});

function censusSetup() {
  const seen = [];
  const fixture = setup({
    sites: [{ name: 'Example', url: 'https://www.example.com/{}', apiUrl: 'https://api.example.co.uk/u/{}' }, { name: 'Gone', url: 'https://defunct.test/{}', defunct: true }],
    observe: async request => { seen.push(request); return { status: 200, bytes: 10 }; },
  });
  const census = value => fixture.request({ body: JSON.stringify({ census: value }) });
  return { fixture, census, seen };
}

test('census reaches only HTTPS hosts on active catalog domains', async () => {
  const { fixture, census, seen } = censusSetup();
  for (const url of ['https://example.com/a', 'https://old.example.com/a', 'https://api.example.co.uk/u/x']) {
    assert.equal((await census({ url, username: 'alice' })).status, 200, url);
  }
  for (const url of ['http://www.example.com/a', 'https://defunct.test/a', 'https://example.org/a', 'https://evil.co.uk/a',
    'https://www.example.com:8443/a', 'https://user:pw@www.example.com/a', 'https://127.0.0.1/a', 'not a url']) {
    assert.equal((await census({ url, username: 'alice' })).status, 400, url);
  }
  assert.equal(seen.length, 3);
  assert.equal(fixture.calls(), 0);
});

test('census validates method, body, content type, variant and username', async () => {
  const { census, seen } = censusSetup();
  const url = 'https://www.example.com/x';
  for (const value of [null, [], { url }, { url, username: 'a/b' }, { url, username: 'alice', method: 'DELETE' },
    { url, username: 'alice', body: '{}' }, { url, username: 'alice', method: 'POST', body: 'x'.repeat(1501) },
    { url, username: 'alice', method: 'POST', body: '{}', contentType: 'text/xml' }, { url, username: 'alice', variant: 'googlebot' }]) {
    assert.equal((await census(value)).status, 400, JSON.stringify(value));
  }
  const ok = await census({ url, username: 'alice', method: 'POST', body: '{"q":1}', contentType: 'application/json', variant: 'browserlike' });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.census.observation.status, 200);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['body', 'contentType', 'method', 'timeoutMs', 'url', 'username', 'variant']);
});

test('census shares the hourly budget with catalog probes', async () => {
  const { fixture, census } = censusSetup();
  for (let i = 0; i < 60; i++) assert.equal((await census({ url: 'https://www.example.com/x', username: 'alice' })).status, 200);
  for (let i = 0; i < 60; i++) assert.equal((await fixture.request()).status, 200);
  assert.equal((await census({ url: 'https://www.example.com/x', username: 'alice' })).status, 429);
});
