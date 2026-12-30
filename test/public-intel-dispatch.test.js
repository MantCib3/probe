'use strict';

process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { Readable } = require('node:stream');
const test = require('node:test');

const intel = require('../lib/routes/intel');
const originalHandler = intel.handlePublicIntel;
const calls = [];
intel.handlePublicIntel = async (req, res, pathname) => {
  calls.push(pathname);
  res.writeHead(400);
  res.end();
};
let dispatch;
let publicConfig;
const createServer = http.createServer;
http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
try { ({ publicConfig } = require('../server')); } finally {
  http.createServer = createServer;
  intel.handlePublicIntel = originalHandler;
}

test('public lookup UI is advertised only for a valid staging deployment', () => {
  assert.equal(publicConfig({ PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' }).publicDataEnabled, true);
  assert.equal(publicConfig({ PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe' }).publicDataEnabled, undefined);
  assert.equal(publicConfig({}).publicDataEnabled, undefined);
});

test('invalid Turnstile sitekey falls back without exposing it or disabling staging lookups', t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  const invalid = 'x'.repeat(35);
  const config = publicConfig({
    PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging',
    TURNSTILE_SITEKEY: invalid, TURNSTILE_SECRET: invalid,
  });
  assert.equal(config.publicDataEnabled, true);
  assert.equal(config.turnstileSitekey, publicConfig({}).turnstileSitekey);
  assert.ok(logs.length > 0);
  assert.ok(logs.every(line => !line.includes(invalid)));
});

test('public lookup POSTs dispatch without logging submitted identifiers', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  for (const pathname of ['/api/email-check', '/api/phone-check', '/api/domain-check']) {
    const req = Readable.from(['{"value":"private-identifier"}']);
    Object.assign(req, { method: 'POST', url: `${pathname}?q=private-identifier`,
      headers: {}, socket: { remoteAddress: 'fixture' } });
    const res = new EventEmitter();
    res.setHeader = () => {};
    res.writeHead = status => { res.statusCode = status; };
    res.end = () => { res.writableEnded = true; res.emit('finish'); };
    dispatch(req, res);
    assert.equal(res.statusCode, 400);
  }
  assert.deepEqual(calls, ['/api/email-check', '/api/phone-check', '/api/domain-check']);
  assert.equal(logs.length, 3);
  assert.ok(logs.every(line => !line.includes('private-identifier')));
});
