'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLedger, initializeLedger, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { refreshTargets } = require('../scripts/engine-robots-refresh');
const {
  MAX_ROBOTS_BYTES,
  fetchRobotsPolicy,
  refreshRobotsCache,
} = require('../lib/engine-robots-fetch');

const instance = { id: 'forum-one', engineId: 'discourse-json', baseUrl: 'https://forum.example.test' };
const timestamp = Date.parse('2026-12-06T12:00:00.000Z');

test('robots refresh targets enabled bulk instances', () => {
  const targets = refreshTargets();
  assert.equal(targets.length, 2659);
  assert.ok(targets.every(target => target.engineId === 'discourse-json'));
});

function setup(t, id = 'forum-one') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-robots-fetch-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  let time = timestamp;
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    ledger: createLedger(ledgerPath, {
      maxPerInstance: 100,
      minSpacingMs: 1000,
      attemptCap: 100,
      maxTotalPerDay: 100,
      now: () => time,
    }),
    events: () => readLedger(ledgerPath),
    now: () => time,
    wait: async delay => { time += delay; },
  };
}

function response(statusCode, body = '', headers = {}) {
  return { statusCode, body, headers };
}

test('robots refresh records before each request and maps a missing policy to allow-all', async t => {
  const state = setup(t);
  const calls = [];
  const policy = await fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-missing',
    now: state.now,
    wait: state.wait,
    requestImpl: async url => {
      calls.push(url);
      assert.equal(state.events().filter(event => event.eventType === 'attempt').length, calls.length);
      return response(404, 'not found');
    },
  });
  assert.deepEqual(calls, ['https://forum.example.test/robots.txt']);
  assert.deepEqual(policy.rules, []);
  assert.equal(policy.redirected, false);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('operator pause stops robots redirect processing before the next request', async t => {
  const state = setup(t);
  let paused = false;
  await assert.rejects(() => fetchRobotsPolicy(instance, {
    ledger: state.ledger, runId: 'robots-paused', now: state.now, wait: state.wait,
    isPaused: () => paused,
    requestImpl: async () => {
      paused = true;
      return response(302, '', { location: 'https://other.example.test/rules.txt' });
    },
  }), /paused by operator/);
  assert.equal(reconcileLedger(state.events()).attempts, 1);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('robots refresh refuses an HTTPS-to-HTTP redirect', async t => {
  const state = setup(t);
  let requests = 0;
  await assert.rejects(() => fetchRobotsPolicy(instance, {
    ledger: state.ledger, runId: 'robots-downgrade', now: state.now, wait: state.wait,
    requestImpl: async () => {
      requests++;
      return response(302, '', { location: 'http://forum.example.test/robots.txt' });
    },
  }), /not an allowed public HTTPS target/);
  assert.equal(requests, 1);
});

test('manifest origin restriction prevents redirects to non-sample hosts', async t => {
  const state = setup(t);
  let requests = 0;
  await assert.rejects(() => fetchRobotsPolicy(instance, {
    ledger: state.ledger, runId: 'robots-allowlist', now: state.now, wait: state.wait,
    allowedOrigins: [instance.baseUrl],
    requestImpl: async () => {
      requests++;
      return response(302, '', { location: 'https://other.example.test/robots.txt' });
    },
  }), /leaves the permitted manifest/);
  assert.equal(requests, 1);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('robots retries respect the requested spacing', async t => {
  const state = setup(t);
  let requests = 0;
  await fetchRobotsPolicy(instance, {
    ledger: state.ledger, runId: 'robots-spacing', now: state.now, wait: state.wait,
    minSpacingMs: 1050, fixedControlSlot: true,
    requestImpl: async () => {
      if (++requests === 1) throw Object.assign(new Error('fixture'), { code: 'ECONNRESET' });
      return response(404);
    },
  });
  assert.equal(requests, 2);
  assert.ok(state.now() - timestamp >= 1050);
  assert.deepEqual(state.events().filter(event => event.eventType === 'attempt').map(event => event.controlSlot), [0, 0]);
});

test('robots diagnostics accept only an explicitly allowed reason', async t => {
  const state = setup(t);
  let requests = 0;
  await assert.rejects(() => fetchRobotsPolicy(instance, {
    ledger: state.ledger, runId: 'robots-diagnostic', diagnosticReason: 'proxy_rotation',
    requestImpl: async () => { requests++; return response(404); },
  }), /requires an instance/);
  assert.equal(requests, 0);
  await fetchRobotsPolicy(instance, {
    ledger: state.ledger, runId: 'robots-diagnostic', diagnosticReason: 'robots_refresh',
    now: state.now, wait: state.wait,
    requestImpl: async () => response(404, ''),
  });
  assert.equal(state.events()[0].operation, 'diagnostic');
});

test('robots redirect fetches and applies the destination policy before following the target', async t => {
  const state = setup(t);
  const calls = [];
  const policy = await fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-redirect',
    now: state.now,
    wait: state.wait,
    allowedOrigins: [instance.baseUrl, 'https://cdn.example.test'],
    requestImpl: async url => {
      calls.push(url);
      if (url === 'https://forum.example.test/robots.txt') {
        return response(302, '', { location: 'https://cdn.example.test/rules.txt' });
      }
      if (url === 'https://cdn.example.test/robots.txt') {
        return response(200, 'User-agent: PROBE\nDisallow: /members/private');
      }
      if (url === 'https://cdn.example.test/rules.txt') {
        return response(200, 'User-agent: PROBE\nDisallow: /blocked');
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  assert.deepEqual(calls, [
    'https://forum.example.test/robots.txt',
    'https://cdn.example.test/robots.txt',
    'https://cdn.example.test/rules.txt',
  ]);
  assert.equal(policy.redirected, true);
  assert.equal(policy.redirectChain[0].destinationRobotsRedirected, false);
  assert.equal(policy.redirectChain[0].destinationRules[0].path, '/members/private');
  assert.ok(state.now() - timestamp >= 1000);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('robots refresh rechecks every origin in a redirect chain', async t => {
  const state = setup(t);
  const calls = [];
  const policy = await fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-redirect-chain',
    now: state.now,
    wait: state.wait,
    requestImpl: async url => {
      calls.push(url);
      if (url === 'https://forum.example.test/robots.txt') {
        return response(302, '', { location: 'https://cdn-one.example.test/rules.txt' });
      }
      if (url === 'https://cdn-one.example.test/robots.txt') {
        return response(200, 'User-agent: PROBE\nAllow: /');
      }
      if (url === 'https://cdn-one.example.test/rules.txt') {
        return response(302, '', { location: 'https://cdn-two.example.test/robots-rules.txt' });
      }
      if (url === 'https://cdn-two.example.test/robots.txt') {
        return response(200, 'User-agent: PROBE\nAllow: /');
      }
      if (url === 'https://cdn-two.example.test/robots-rules.txt') {
        return response(200, 'User-agent: PROBE\nDisallow: /blocked');
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  assert.equal(policy.redirectChain.length, 2);
  assert.equal(policy.redirectChain[0].url, 'https://cdn-one.example.test/rules.txt');
  assert.equal(policy.redirectChain[1].url, 'https://cdn-two.example.test/robots-rules.txt');
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('robots redirect is held when destination rules disallow its target', async t => {
  const state = setup(t);
  const calls = [];
  await assert.rejects(fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-disallowed-redirect',
    now: state.now,
    wait: state.wait,
    requestImpl: async url => {
      calls.push(url);
      if (url === 'https://forum.example.test/robots.txt') {
        return response(302, '', { location: 'https://cdn.example.test/private/rules.txt' });
      }
      return response(200, 'User-agent: PROBE\nDisallow: /private/');
    },
  }), /destination policy/);
  assert.equal(calls.length, 2);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('robots redirect holds private-address destinations and destination policy redirects', async t => {
  const state = setup(t);
  let calls = 0;
  await assert.rejects(fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-private-redirect',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => {
      calls++;
      return response(302, '', { location: 'https://127.0.0.1/robots.txt' });
    },
  }), /not an allowed public HTTPS target/);
  assert.equal(calls, 1);
  await state.wait(1000);

  await assert.rejects(fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-destination-redirect',
    now: state.now,
    wait: state.wait,
    requestImpl: async url => url === 'https://forum.example.test/robots.txt'
      ? response(302, '', { location: 'https://cdn.example.test/rules.txt' })
      : response(301, '', { location: 'https://other.example.test/robots.txt' }),
  }), /Destination robots policy redirects/);
});

test('robots refresh retries a network failure once but fails closed on oversized or unavailable policy', async t => {
  const state = setup(t);
  let attempt = 0;
  const policy = await fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-retry',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => {
      attempt++;
      if (attempt === 1) throw Object.assign(new Error('temporary network failure'), { code: 'ECONNRESET' });
      return response(200, 'User-agent: PROBE\nDisallow: /private/');
    },
  });
  assert.equal(attempt, 2);
  assert.deepEqual(policy.rules, [{ allow: false, path: '/private/' }]);

  await state.wait(1000);
  await assert.rejects(fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-oversize',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => response(200, 'x'.repeat(MAX_ROBOTS_BYTES + 1)),
  }), /size limit/);
  await state.wait(1000);
  await assert.rejects(fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-403',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => response(403),
  }), /HTTP 403/);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
});

test('robots refresh rejects HTML challenge pages instead of treating them as empty allow-all policies', async t => {
  const state = setup(t);
  await assert.rejects(fetchRobotsPolicy(instance, {
    ledger: state.ledger,
    runId: 'robots-challenge',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => response(200, '<html>Verify you are human</html>', {
      'content-type': 'text/html',
    }),
  }), /HTML or a challenge/);
  assert.equal(reconcileLedger(state.events()).reconciled, true);
  assert.equal(state.events().find(event => event.eventType === 'outcome').statusClass, 'challenge');
});

test('robots cache refresh writes successes and reports per-host failures', async t => {
  const state = setup(t);
  const cachePath = path.join(state.directory, 'robots-cache.json');
  const result = await refreshRobotsCache([instance], cachePath, {
    ledger: state.ledger,
    runId: 'robots-cache',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => response(200, 'User-agent: PROBE\nDisallow: /private/'),
  });
  assert.deepEqual(result, { refreshed: 1, policies: 1, failed: [] });
  const document = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.policies[0].instanceId, instance.id);
  const next = await refreshRobotsCache([{
    ...instance,
    id: 'forum-two',
    baseUrl: 'https://other.example.test',
  }], cachePath, {
    ledger: state.ledger,
    runId: 'robots-cache-fail',
    now: state.now,
    wait: state.wait,
    requestImpl: async () => response(503),
  });
  assert.equal(next.refreshed, 0);
  assert.equal(next.failed[0].instanceId, 'forum-two');
  assert.match(next.failed[0].reason, /HTTP 503/);
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).policies.length, 1);
  assert.equal(fs.readdirSync(state.directory).some(name => name.endsWith('.tmp')), false);
  const mixed = await refreshRobotsCache([
    { ...instance, id: 'forum-three', baseUrl: 'https://three.example.test' },
    { ...instance, id: 'forum-four', baseUrl: 'https://four.example.test' },
  ], cachePath, {
    ledger: state.ledger, runId: 'robots-mixed', now: state.now, wait: state.wait,
    requestImpl: async url => response(url.includes('three.example.test') ? 503 : 404),
  });
  assert.equal(mixed.refreshed, 1);
  assert.equal(mixed.failed[0].instanceId, 'forum-three');
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')).policies.map(p => p.instanceId).sort(),
    ['forum-four', 'forum-one']);
});
