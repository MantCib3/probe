'use strict';

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { MAX_BODY } = require('../lib/config');
const { auditUrl, parseAuditLog, fetchAudit, formerHandleClues } = require('../lib/bluesky-plc');
const { withProfile, withBlueskyPlcClues } = require('../lib/probe-engine');
const { classify } = require('../lib/classifier');
const sites = require('../sites.json');

const did = `did:plc:${'a'.repeat(24)}`;
const username = 'fixture209';
const site = sites.find(source => source.name === 'Bluesky');
const url = site.checkUrl.replace('{}', username);
const day = n => `2024-01-0${n}T00:00:00.000Z`;
const op = (n, handles, cid = `cid${n}`) => ({
  did, createdAt: day(n), cid, nullified: false,
  operation: { alsoKnownAs: handles.map(handle => `at://${handle}`) },
});
const verdict = result => JSON.stringify({
  status: result.status, confidence: result.confidence, reasonCodes: result.reasonCodes, evidence: result.evidence,
});
function capture(body = JSON.stringify({ did, handle: `${username}.bsky.social`, displayName: 'Fixture' }), source = site, fetched = url) {
  const result = classify(source, username, fetched, 200, {}, body, 'http', false, 0);
  return { result, captured: withProfile(result, source, username, body, 'application/json', fetched) };
}

test('genesis and rotations preserve current handle without former entries', () => {
  const genesis = op(1, ['current.example']);
  assert.deepEqual(parseAuditLog([genesis], did), { current: ['current.example'], former: [] });
  assert.deepEqual(parseAuditLog([op(2, ['current.example']), genesis], did), { current: ['current.example'], former: [] });
});

test('change records operation dates and CIDs, not intervening rotations', () => {
  const history = parseAuditLog([op(3, ['new.example']), op(1, ['old.example']), op(2, ['old.example'])], did);
  assert.deepEqual(history, { current: ['new.example'], former: [{
    handle: 'old.example', firstSeen: day(1), superseded: day(3), did,
    auditUrl: auditUrl(did), firstCid: 'cid1', supersededCid: 'cid3',
  }] });
});

test('reappearing handles have distinct intervals; current handles are excluded', () => {
  const history = parseAuditLog([
    op(1, ['old.example', 'second.example']), op(2, ['second.example']),
    op(3, ['second.example', 'old.example']), op(4, ['current.example']),
  ], did);
  assert.deepEqual(history.current, ['current.example']);
  assert.deepEqual(history.former.filter(item => item.handle === 'old.example').map(item => [item.firstSeen, item.superseded]),
    [[day(1), day(2)], [day(3), day(4)]]);
  assert.deepEqual(history.former.filter(item => item.handle === 'second.example').map(item => [item.firstSeen, item.superseded]),
    [[day(1), day(4)]]);
  assert.equal(parseAuditLog([op(1, ['old.example']), op(2, []), op(3, ['old.example'])], did).former.length, 0);
});

test('malformed, nullified and unrelated operations are ignored safely', () => {
  const invalid = [
    null, {}, { ...op(2, []), createdAt: null },
    { ...op(2, []), operation: { alsoKnownAs: ['https://not-a-handle.example'] } },
    { ...op(2, []), nullified: true }, { ...op(2, []), did: `did:plc:${'b'.repeat(24)}` },
  ];
  assert.equal(parseAuditLog({}, did), null);
  assert.equal(parseAuditLog(invalid, did), null);
  assert.deepEqual(parseAuditLog([op(1, ['old.example']), ...invalid, op(3, ['new.example'])], did).former[0].superseded, day(3));
});

test('invalid and non-PLC DIDs never reach the injected fetch', async () => {
  let calls = 0;
  for (const invalid of ['did:web:example.com', `did:plc:${'A'.repeat(24)}`, `${did}/../x`, 'did:plc:short', null]) {
    assert.equal(auditUrl(invalid), null);
    assert.deepEqual(await formerHandleClues({ did: invalid, username, sourceId: 'bluesky', fetch: () => { calls++; } }), []);
  }
  assert.equal(calls, 0);
});

test('offline replay emits dated unscored clues without changing the verdict', async () => {
  const { result, captured } = capture();
  let calls = 0;
  const enriched = await withBlueskyPlcClues(captured, site, username, null, async target => {
    calls++;
    assert.equal(target, auditUrl(did));
    return [op(1, ['old.example']), op(2, ['new.example'])];
  });
  assert.equal(calls, 1);
  assert.equal(verdict(enriched), verdict(result));
  assert.equal(enriched.clues.length, 1);
  assert.equal(enriched.clues[0].payload.formerHandle, 'old.example');
  assert.equal(enriched.clues[0].payload.did, did);
  assert.equal(enriched.clues[0].payload.firstCid, 'cid1');
  assert.equal(enriched.clues[0].payload.supersededCid, 'cid2');
  assert.match(enriched.clues[0].payload.caveat, /may now belong to someone else/);
  assert.equal(enriched.clues[0].provenance.validFrom, day(1));
  assert.equal(enriched.clues[0].provenance.validTo, day(2));
  assert.equal(enriched.clues[0].provenance.sourceUrl, auditUrl(did));
});

test('missing, unsupported or mismatched captured identity and suppressed sources do not fetch', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return []; };
  for (const body of [
    '{}', JSON.stringify({ did: 'did:web:fixture.example', handle: `${username}.bsky.social` }),
    JSON.stringify({ did, handle: 'different.bsky.social' }), 'not json',
  ]) {
    const { captured } = capture(body);
    assert.equal(await withBlueskyPlcClues(captured, site, username, null, fetch), captured);
  }
  const mismatchedTemplate = { ...site, url: 'https://bsky.app/profile/{}' };
  const { captured: mismatched } = capture(undefined, mismatchedTemplate);
  assert.equal(await withBlueskyPlcClues(mismatched, mismatchedTemplate, username, null, fetch), mismatched);
  const suppressed = sites.find(source => source.name === 'forum.breastcancernow.org forum');
  const forged = { ...site, urlMain: suppressed.urlMain };
  const { captured } = capture(undefined, forged);
  assert.equal(captured.profile, undefined);
  assert.equal(await withBlueskyPlcClues(captured, forged, username, null, fetch), captured);
  assert.equal(calls, 0);
});

test('failed or malformed lookups leave the verdict and clues unchanged', async () => {
  for (const fetch of [async () => { throw new Error('timeout'); }, async () => null, async () => ({}), async () => []]) {
    const { result, captured } = capture();
    const after = await withBlueskyPlcClues(captured, site, username, null, fetch);
    assert.equal(after, captured);
    assert.equal(after.clues, undefined);
    assert.equal(verdict(after), verdict(result));
  }
});

test('HTTP audit fetch rejects non-200, oversized, malformed and aborted responses', async () => {
  for (const scenario of ['non200', 'oversized', 'malformed', 'abort', 'ok']) {
    let destroyed = false;
    const get = mock.method(https, 'get', (_url, options, callback) => {
      assert.equal(options.agent, false);
      assert.equal(typeof options.lookup, 'function');
      const req = new EventEmitter();
      req.destroy = () => {};
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = scenario === 'non200' ? 503 : 200;
        res.complete = true;
        res.resume = () => {};
        res.destroy = () => { destroyed = true; res.complete = false; };
        callback(res);
        if (scenario === 'abort') return controller.abort();
        if (scenario === 'non200') return;
        res.emit('data', Buffer.from(scenario === 'oversized' ? 'x'.repeat(MAX_BODY + 1) : scenario === 'ok' ? '[]' : '{'));
        res.emit('end');
      });
      return req;
    });
    const controller = new AbortController();
    const value = await fetchAudit(auditUrl(did), controller.signal);
    assert.deepEqual(value, scenario === 'ok' ? [] : null);
    if (scenario === 'non200' || scenario === 'oversized') assert.equal(destroyed, true);
    assert.equal(get.mock.calls.length, 1);
    get.mock.restore();
  }
});
