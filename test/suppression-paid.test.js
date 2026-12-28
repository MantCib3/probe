'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { suppressionDigest } = require('../lib/suppression');

const key = 'fixture-key-not-for-production-123456789';
const username = 'suppressed-fixture-3';
process.env.SUPPRESSION_HMAC_KEY = key;
process.env.SUPPRESSION_HASHES = suppressionDigest(key, username, 'fixture');
delete process.env.SUPPRESSION_FILE;
const { createBillingHandler, COOKIE, csrfFor, hash } = require('../lib/routes/billing');
const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const TEST_PREPAID_SWITCHES = {
  admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
};

test('paid catalogue capture rejects suppression and legacy enqueue is disabled before reserving', async t => {
  const token = 'f'.repeat(43);
  let reservations = 0;
  const store = {
    async authenticate() { return { id: 'guest-fixture', currency: 'usd', recovery_code_hash: 'configured', csrf_hash: hash(csrfFor(token)) }; },
    async enqueue() { reservations++; },
    async reserveCredit() { reservations++; },
  };
  const site = { name: 'Fixture', sourceId: 'fixture', category: 'developer', url: 'https://example.com/{}',
    checkMethod: 'message', positiveMsg: 'profile-marker', errorMsg: 'user not found' };
  const config = { staging: true, identity: TEST_IDENTITY, enabled: true, origin: 'https://staging.example.test',
    prepaid: { enabled: true, identity: TEST_IDENTITY, ...TEST_PREPAID_SWITCHES,
      origin: 'https://staging.example.test' },
    rates: [{ sourceId: 'fixture', source: 'Fixture', hosts: ['example.com'], maximumMicros: 3000 }] };
  const handler = createBillingHandler({ config, sites: [site], store, stripe: {}, env: {} });
  const server = http.createServer((req, res) => void handler(new URL(req.url, 'http://localhost').pathname, req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const headers = { origin: config.origin, cookie: `${COOKIE}=${token}`, 'content-type': 'application/json',
    'x-probe-csrf': csrfFor(token) };
  for (const endpoint of ['capture', 'jobs']) {
    const body = JSON.stringify({ username, sourceId: 'fixture', requestKey: randomUUID(), action: 'metadata' });
    const result = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port,
        path: `/api/paid/${endpoint}`, method: 'POST', headers }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(result.status, endpoint === 'capture' ? 403 : 503);
    assert.equal(result.body.error, endpoint === 'capture' ? 'suppressed' : 'paid_disabled');
  }
  assert.equal(reservations, 0);
});
