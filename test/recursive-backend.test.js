'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parseLimits, linkedHandle, runExpansion } = require('../lib/recursive-expansion');
const { recursiveExpansionEnabled } = require('../lib/routes/recursive-expansion');

const sites = [
  { name: 'One', sourceId: 'one', category: 'test', url: 'https://one.example/user/{}' },
  { name: 'Two', sourceId: 'two', category: 'test', url: 'https://two.example/{}' },
];
const limits = overrides => parseLimits({ maxDepth: 2, maxNodes: 10, maxBreadth: 5, requests: 10, perHost: 5, ...overrides });
const found = { name: 'One', category: 'test', url: 'https://one.example/user/seed',
  status: 'found', statusCode: 200, confidence: 1, reasonCodes: [] };
async function run(options = {}) {
  const events = [];
  const result = await runExpansion({ username: 'original', seeds: [{ value: 'seed', confirmed: true }],
    limits: limits(), sites, send: event => events.push(event), signal: new AbortController().signal,
    suppressed: () => false, ...options });
  return { events, result };
}

test('staging gate fails closed including production staging identity', () => {
  assert.equal(recursiveExpansionEnabled({ NODE_ENV: 'production', PROBE_STAGING: '1' }), false);
  assert.equal(recursiveExpansionEnabled({ NODE_ENV: 'production', PROBE_DEV: '1', PROBE_STAGING: '1' }), false);
  assert.equal(recursiveExpansionEnabled({ NODE_ENV: 'production', PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' }), true);
  assert.equal(recursiveExpansionEnabled({ NODE_ENV: 'development', PROBE_STAGING: '1' }), true);
  assert.equal(recursiveExpansionEnabled({ NODE_ENV: 'development' }), false);
  assert.throws(() => parseLimits({ requests: 2401 }));
});

test('catalogue matching requires exact HTTPS authority and profile path', () => {
  assert.equal(linkedHandle(sites[0], 'https://one.example/user/alice'), 'alice');
  for (const link of ['https://evil.example/user/alice', 'https://one.example:444/user/alice',
    'https://one.example/user/alice?x=1', 'https://one.example/user/alice/extra',
    'https://one.example.evil.test/user/alice']) assert.equal(linkedHandle(sites[0], link), null);
});

test('guard refusals never become verdicts and stop the expansion', async () => {
  for (const code of ['redirect_authority_refused', 'budget_exhausted', 'host_budget_exhausted', 'cancelled']) {
    let calls = 0;
    const { events, result } = await run({ startProbe() {
      calls++;
      return { promise: Promise.resolve({ ...found, status: 'unknown', reasonCodes: [code] }), cancel() {} };
    } });
    assert.equal(calls, 1);
    assert.equal(events.filter(event => event.type === 'result').length, 0);
    assert.equal(result.stopDepth, 1);
    assert.equal(result.counts.unprobedSources, 2);
    assert.equal(result.counts.incompleteNodes, 1);
    assert.deepEqual(result.reasons, [code]);
  }
});

test('shared budget includes retries and PLC; a PLC refusal retains the actual verdict', async () => {
  let probes = 0;
  const { events, result } = await run({ limits: limits({ requests: 1 }), startProbe(site, name, deadline, options) {
    probes++;
    const promise = (async () => {
      options.requestGuard({ url: 'https://one.example/a' })();
      await options.plcFetch('https://plc.directory/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/log/audit');
      return found;
    })();
    return { promise, cancel() {} };
  } });
  assert.equal(probes, 1);
  assert.equal(events.filter(event => event.type === 'result')[0].result.status, 'found');
  assert.equal(result.budget.used, 1);
  assert.deepEqual(result.reasons, ['budget_exhausted']);
  assert.equal(result.counts.unprobedSources, 1);
});

test('retry and redirect attempts consume the same per-host budget', async () => {
  const { events, result } = await run({ limits: limits({ perHost: 2 }), startProbe(site, name, deadline, options) {
    const promise = (async () => {
      try {
        options.requestGuard({ url: 'https://one.example/start' })();
        options.requestGuard({ url: 'https://one.example/start' })();
        options.requestGuard({ url: 'https://one.example/redirect' })();
        assert.fail('third request must be refused');
      } catch (error) {
        return { ...found, status: 'unknown', reasonCodes: [error.code] };
      }
    })();
    return { promise, cancel() {} };
  } });
  assert.equal(result.budget.used, 2);
  assert.deepEqual(result.reasons, ['host_budget_exhausted']);
  assert.equal(events.some(event => event.type === 'result'), false);
});

test('node limits, rate limit, suppression and cancellation never invent verdicts', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const pending = run({ signal: controller.signal, startProbe() {
    return { promise: new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(found))),
      cancel() { cancelled = true; } };
  } });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const stopped = await pending;
  assert.equal(cancelled, true);
  assert.equal(stopped.events.some(event => event.type === 'result'), false);
  assert.equal(stopped.result.partial, true);
  const limited = await run({ reserveNode: () => false, startProbe: () => assert.fail() });
  assert.deepEqual(limited.result.reasons, ['scan_rate_limit']);
  const suppressed = await run({ suppressed: () => true, startProbe: () => assert.fail() });
  assert.deepEqual(suppressed.result.reasons, ['suppressed_by_request']);
});

test('expansion deadline cancels a stuck probe and finishes without a fabricated verdict', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0, cancels = 0, resolveLate;
  const pending = run({ deadlineMs: 25, startProbe() {
    calls++;
    if (calls === 1) return { promise: Promise.resolve(found), cancel() {} };
    return { promise: new Promise(resolve => { resolveLate = resolve; }), cancel() { cancels++; } };
  } });
  while (calls < 2) await Promise.resolve();
  t.mock.timers.tick(25);
  const { events, result } = await pending;
  assert.equal(cancels, 1);
  assert.equal(result.partial, true);
  assert.deepEqual(result.reasons, ['deadline_exceeded']);
  assert.equal(result.stopDepth, 1);
  assert.equal(result.counts.completedSources, 1);
  assert.equal(result.counts.unprobedSources, 1);
  assert.equal(result.counts.incompleteNodes, 1);
  assert.equal(events.at(-1).type, 'finish');
  assert.equal(events.filter(event => event.type === 'result').length, 1);
  resolveLate(found);
  await Promise.resolve();
  assert.equal(events.filter(event => event.type === 'result').length, 1);
});

test('links and former names remain unvetted leads with source provenance and bounded paths', async () => {
  let calls = 0;
  const { events, result } = await run({ limits: limits({ maxDepth: 1 }),
    startProbe() {
      calls++;
      return { promise: Promise.resolve({ ...found, clues: [{ kind: 'former_username',
        payload: { formerHandle: 'old' }, provenance: { sourceUrl: 'https://one.example/' } }] }), cancel() {} };
    } });
  assert.equal(calls, 2);
  assert.equal(result.counts.omittedNodes, 2);
  assert.ok(result.reasons.includes('max_depth'));
  assert.equal(events.find(event => event.type === 'node').node.verdictContribution, 'none');
});

test('discovered links preserve source provenance and suppression prevents sensitive discovery', async () => {
  const linkField = { value: ['https://two.example/bob'], provenance: {
    source: { sourceId: 'one' }, observedAt: '2026-01-01T00:00:00.000Z',
    schema: 'open_graph', epistemicState: 'extracted',
  } };
  const options = { limits: limits({ maxDepth: 2, maxNodes: 3 }), sites: [sites[0]],
    startProbe(site, name) {
      return { promise: Promise.resolve({ ...found, name: site.name,
        enrichment: { source: { fetchedUrl: 'https://one.example/user/seed' },
          fields: { links: linkField } },
        clues: name === 'seed' ? [{ kind: 'former_username', payload: { formerHandle: 'old' },
          provenance: { sourceUrl: 'https://one.example/' } }] : [] }), cancel() {} };
    } };
  const expanded = await run({ ...options, sites });
  const old = expanded.events.find(event => event.type === 'node' && event.node.value === 'old').node;
  assert.deepEqual(old.path, ['original', 'seed', 'old']);
  assert.equal(old.vetting, 'unvetted');
  assert.match(old.warning, /different person/);
  const bob = expanded.events.find(event => event.type === 'node' && event.node.value === 'bob').node;
  assert.deepEqual(bob.path, ['original', 'seed', 'bob']);
  assert.equal(bob.provenance.sourceId, 'one');
  assert.equal(bob.provenance.linkedSourceId, 'two');
  assert.equal(bob.provenance.observedAt, '2026-01-01T00:00:00.000Z');
  const hidden = await run({ ...options, sites, suppressed: (value, source) =>
    value === 'bob' && source === 'two' });
  assert.equal(hidden.events.some(event => event.node?.value === 'bob'), false);
  assert.ok(hidden.result.reasons.includes('suppressed_by_request'));
});

test('every admitted node independently requires a scan rate reservation', async () => {
  let reservations = 0;
  const { events, result } = await run({
    sites: [sites[0]],
    seeds: [{ value: 'seed', confirmed: true }, { value: 'approved', confirmed: true }],
    reserveNode: () => ++reservations === 1,
    startProbe() {
      return { promise: Promise.resolve({ ...found, clues: [{ kind: 'former_username',
        payload: { formerHandle: 'old' }, provenance: { sourceUrl: 'https://one.example/' } }] }), cancel() {} };
    },
  });
  assert.equal(reservations, 2);
  assert.equal(result.stopDepth, 1);
  assert.equal(result.counts.unprobedNodes, 2);
  assert.ok(result.reasons.includes('scan_rate_limit'));
  assert.equal(events.filter(event => event.type === 'result').length, 1);
});

test('discovered leads require a fresh decision before any source is probed', async () => {
  const calls = [];
  const { events, result } = await run({
    sites: [sites[0]],
    startProbe(site, name) {
      calls.push(name);
      return { promise: Promise.resolve({ ...found, clues: [{ kind: 'former_username',
        payload: { formerHandle: 'old' }, provenance: { sourceUrl: 'https://one.example/' } }] }), cancel() {} };
    },
  });
  assert.deepEqual(calls, ['seed']);
  assert.equal(events.find(event => event.type === 'node' && event.node.value === 'old').node.depth, 2);
  assert.ok(result.reasons.includes('confirmation_required'));
  assert.equal(result.counts.unprobedNodes, 1);
});
