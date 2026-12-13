'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

process.env.TURNSTILE_SECRET = 'fixture-secret';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';
const {
  PUBLIC_AUX_POLICIES, reservePublicAux, consumeAuxRateLimit, verifyTurnstile,
} = require('../lib/scan-scheduler');

function admit(ip, path) {
  const reservation = reservePublicAux(ip, path);
  assert.equal(reservation.ok, true, `${ip} ${path}`);
  return reservation;
}

test('weighted budget and endpoint caps are independent and reset with the window', t => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const ip = 'budget-fixture';
  for (let i = 0; i < 150; i++) admit(ip, '/api/link-preview').release();
  for (let i = 0; i < 5; i++) admit(ip, '/api/dork-search').release();
  assert.equal(reservePublicAux(ip, '/api/dork-search').code, 'aux_rate_limit');
  now += 60 * 60 * 1000;
  admit(ip, '/api/dork-search').release();

  for (const [path, policy] of Object.entries(PUBLIC_AUX_POLICIES)) {
    const client = `limit-${path}`;
    for (let i = 0; i < policy.limit; i++) admit(client, path).release();
    assert.equal(reservePublicAux(client, path).code, 'aux_rate_limit', path);
    admit(client, path === '/api/link-preview' ? '/api/dork-search' : '/api/link-preview').release();
  }
});

test('concurrency caps provide per-client fairness and idempotent release', () => {
  const first = admit('fair-a', '/api/quick-check');
  assert.equal(reservePublicAux('fair-a', '/api/link-preview').code, 'aux_busy');
  const second = admit('fair-b', '/api/quick-check');
  const third = admit('fair-c', '/api/quick-check');
  assert.equal(reservePublicAux('fair-d', '/api/link-preview').code, 'aux_busy');
  first.release();
  first.release();
  admit('fair-d', '/api/quick-check').release();
  second.release();
  third.release();

  const requests = Array.from({ length: 4 }, () => admit('fair-count', '/api/link-preview'));
  assert.equal(reservePublicAux('fair-count', '/api/link-preview').code, 'aux_busy');
  admit('fair-other', '/api/link-preview').release();
  requests.forEach(item => item.release());
});

test('refunds are idempotent and do not consume the separate billing bucket', () => {
  const ip = 'refund-fixture';
  for (let i = 0; i < 20; i++) {
    const reservation = admit(ip, '/api/quick-check');
    reservation.refund();
    reservation.refund();
    reservation.release();
  }
  admit(ip, '/api/quick-check').release();
  for (let i = 0; i < 200; i++) assert.equal(consumeAuxRateLimit(ip), true);
  assert.equal(consumeAuxRateLimit(ip), false);
  admit(ip, '/api/link-preview').release();
});

test('aux Turnstile requires the exact action and hostname without changing scan action rules', async t => {
  let body = {};
  let statusCode = 200;
  t.mock.method(https, 'request', (_options, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.write = () => {};
    request.destroy = () => {};
    request.end = () => process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = statusCode;
      callback(response);
      response.emit('data', JSON.stringify(body));
      response.emit('end');
    });
    return request;
  });
  const verifyAux = token => verifyTurnstile(token, '127.0.0.1', 'aux', { requireAction: true });
  assert.equal(await verifyAux(''), false);
  assert.equal(await verifyAux('x'.repeat(2049)), false);
  body = { success: true, hostname: 'fixture.example' };
  assert.equal(await verifyAux('token'), false);
  assert.equal(await verifyTurnstile('token', '127.0.0.1', 'scan'), true);
  body = { success: true, action: 'scan', hostname: 'fixture.example' };
  assert.equal(await verifyAux('token'), false);
  body = { success: true, action: 'aux', hostname: 'other.example' };
  assert.equal(await verifyAux('token'), false);
  body = { success: true, action: 'aux', hostname: 'fixture.example' };
  statusCode = 503;
  assert.equal(await verifyAux('token'), false);
  statusCode = 200;
  assert.equal(await verifyAux('token'), true);
});

test('aux Turnstile fails closed when the hostname allowlist is missing', () => {
  const script = `
    const https = require('node:https');
    https.request = () => { throw new Error('unexpected Siteverify request'); };
    const { verifyTurnstile } = require('./lib/scan-scheduler');
    verifyTurnstile('token', '127.0.0.1', 'aux', { requireAction: true })
      .then(valid => { if (valid) process.exitCode = 1; })
      .catch(() => { process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    env: { ...process.env, TURNSTILE_SECRET: 'fixture-secret', TURNSTILE_HOSTNAMES: '' },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
});
