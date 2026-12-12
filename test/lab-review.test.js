'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { readBody } = require('../lib/request');
const { createLabViewHandler } = require('../lib/routes/lab-view');
const { createPgReviewStore, queue, unjudgedFields, validateCandidate } = require('../lib/routes/lab-review-store');

const SECRET = 's'.repeat(40);
const PASSWORD = 'private review password';
const candidate = (overrides = {}) => ({
  id: 'Example:alice', site: 'Example', username: 'alice', proposedLabel: 'found',
  origins: ['campaign'], evidence: [], latest: { checkedAt: '2026-11-15T00:00:00Z', status: 'found',
    reasons: [], network: 'local', profile: { name: 'Alice' } }, review: null,
  ...overrides,
});
const basic = password => `Basic ${Buffer.from(`reviewer:${password}`).toString('base64')}`;

async function withServer(options, fn) {
  const handler = createLabViewHandler({
    readBody, getClientIp: () => '203.0.113.12', uploadSecret: SECRET,
    password: PASSWORD, enabled: true, ...options,
  });
  const server = http.createServer((req, res) => handler(new URL(req.url, 'http://x').pathname, req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('hosted review decisions persist in Postgres and stale sync cannot overwrite them', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = {
    query: (...args) => db.query(...args),
    connect: async () => ({ query: (...args) => db.query(...args), release() {} }),
  };
  const store = createPgReviewStore(() => pool);
  assert.equal(await store.upsert([candidate()]), 1);
  const reviewed = await store.review('Example:alice', { label: 'found', fields: { name: 'ok' }, note: 'Verified' });
  assert.equal(reviewed.review.reviewer, 'human');
  assert.equal(reviewed.review.fields.name, 'ok');
  assert.equal(reviewed.review.fieldValueHashes.name.length, 64);
  await store.upsert([candidate()]);
  const saved = (await store.all())[0];
  assert.equal(saved.review.note, 'Verified');
  assert.equal(saved.review.label, 'found');
  assert.deepEqual(await store.exportPage('', 10).then(rows => rows.map(row => row.id)), ['Example:alice']);
  assert.deepEqual(unjudgedFields(saved), []);
  await store.savePlan({ createdAt: '2026-11-15T00:00:00Z', items: [{ id: 'Example:alice', tier: 0, reason: 'Disagreement' }] });
  assert.equal((await store.loadPlan()).items[0].reason, 'Disagreement');
});

test('hosted review suite uses the password gate, exposes the queue and saves a decision', async () => {
  let items = [candidate()];
  const store = {
    all: async () => items,
    review: async (_id, decision) => {
      items = [{ ...items[0], review: { label: decision.label, note: decision.note } }];
      return items[0];
    },
    upsert: async batch => { items = [...items, ...batch]; return batch.length; },
    exportPage: async () => items.map(item => ({ id: item.id, candidate: item })),
  };
  await withServer({ reviewStore: store }, async base => {
    assert.equal((await fetch(`${base}/lab/review`)).status, 401);
    const headers = { authorization: basic(PASSWORD) };
    const page = await fetch(`${base}/lab/review`, { headers });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Manual review/);
    assert.match(await (await fetch(`${base}/lab/review.js`, { headers })).text(), /\/lab\/api\/review/);
    const list = await fetch(`${base}/lab/api/review?status=pending`, { headers });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).items[0].username, 'alice');
    const saved = await fetch(`${base}/lab/api/review/Example%3Aalice`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'not_found', fields: { name: 'wrong' }, note: 'Gone' }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).candidate.review.label, 'not_found');
  });
});

test('review sync and export require the staging bearer key and persistent storage', async () => {
  await withServer({ reviewStore: null }, async base => {
    assert.equal((await fetch(`${base}/lab/api/review`, { headers: { authorization: basic(PASSWORD) } })).status, 503);
    const upload = await fetch(`${base}/api/staging-lab-review-sync`, {
      method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ candidates: [candidate()] }),
    });
    assert.equal(upload.status, 503);
  });
  const calls = [];
  const store = {
    upsert: async rows => { calls.push(['upsert', rows.length]); return rows.length; },
    exportPage: async (after, limit) => { calls.push(['export', after, limit]); return []; },
    loadPlan: async () => null,
  };
  await withServer({ reviewStore: store }, async base => {
    assert.equal((await fetch(`${base}/api/staging-lab-review-sync`, { method: 'POST',
      headers: { authorization: basic(PASSWORD), 'content-type': 'application/json' },
      body: JSON.stringify({ candidates: [] }) })).status, 401);
    const upload = await fetch(`${base}/api/staging-lab-review-sync`, { method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ candidates: [candidate()] }) });
    assert.equal(upload.status, 200);
    const exportResponse = await fetch(`${base}/api/staging-lab-review-export?limit=100`,
      { headers: { authorization: `Bearer ${SECRET}` } });
    assert.equal(exportResponse.status, 200);
  });
  assert.deepEqual(calls, [['upsert', 1], ['export', '', 101]]);
});

test('review queue prioritizes disagreements and filters newly unjudged fields', () => {
  const disagree = candidate({ latest: { status: 'not_found' } });
  const unknown = candidate({ id: 'Example:bob', username: 'bob', proposedLabel: 'found',
    latest: { status: 'unknown', profile: { name: 'Bob' } } });
  assert.equal(validateCandidate(disagree), null);
  assert.equal(queue([unknown, disagree], 'pending', null)[0].id, disagree.id);
  assert.deepEqual(unjudgedFields(unknown), []);
  const reviewed = candidate({ review: { label: 'found', fields: {}, fieldValueHashes: {} } });
  assert.deepEqual(unjudgedFields(reviewed), ['name']);
  assert.equal(queue([reviewed], 'fields', null).length, 1);
});
