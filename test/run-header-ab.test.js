'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fetchHealth } = require('../tools/run-header-ab');

const url = new URL('https://staging.example/api/staging-health');
const headers = { Authorization: '******' };

function fixture(responses, now = 0) {
  const calls = [];
  const waits = [];
  return {
    calls, waits,
    options: {
      now: () => now,
      wait: async ms => { waits.push(ms); },
      fetchImpl: async (target, options) => {
        calls.push({ target, options });
        return responses[calls.length - 1];
      },
    },
  };
}

test('health retries rate limits, gateway errors and non-JSON responses before succeeding', async () => {
  const expected = { ok: true, deployment: { commit: 'abc' } };
  const f = fixture([
    new Response('<html>', { status: 429, headers: { 'Retry-After': '3' } }),
    new Response('{}', { status: 503 }),
    new Response('<html>', { status: 200 }),
    Response.json(expected),
  ]);
  assert.deepEqual(await fetchHealth(url, headers, f.options), expected);
  assert.deepEqual(f.waits, [3000, 2000, 4000]);
  assert.equal(f.calls.length, 4);
  for (const call of f.calls) {
    assert.equal(call.target, url);
    assert.equal(call.options.headers, headers);
    assert.ok(call.options.signal instanceof AbortSignal);
  }
});

test('health honors HTTP-date Retry-After and caps the delay', async () => {
  const f = fixture([
    new Response('', { status: 502, headers: { 'Retry-After': new Date(120000).toUTCString() } }),
    Response.json({ ok: true }),
  ]);
  assert.deepEqual(await fetchHealth(url, headers, f.options), { ok: true });
  assert.deepEqual(f.waits, [60000]);
});

test('health stops after five retries with the final HTTP status', async () => {
  for (const response of [
    () => new Response('<html>', { status: 429, headers: { 'Retry-After': 'invalid' } }),
    () => new Response('<html>', { status: 200 }),
  ]) {
    const f = fixture(Array.from({ length: 6 }, response));
    await assert.rejects(fetchHealth(url, headers, f.options), /HTTP (429|200 \(invalid JSON\)) after 5 retries/);
    assert.equal(f.calls.length, 6);
    assert.deepEqual(f.waits, [1000, 2000, 4000, 8000, 16000]);
  }
});

test('health fails immediately for other JSON HTTP errors', async () => {
  const f = fixture([Response.json({ error: 'unauthorized' }, { status: 401 })]);
  await assert.rejects(fetchHealth(url, headers, f.options), /HTTP 401/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.waits, []);
});
