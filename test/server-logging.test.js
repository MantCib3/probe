'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter, once } = require('node:events');
const { Readable } = require('node:stream');
const test = require('node:test');

process.env.TURNSTILE_SECRET = 'test-secret';
process.env.TURNSTILE_HOSTNAMES = 'example.test';
let dispatch;
const createServer = http.createServer;
const ledger = require('../lib/engine-ledger');
const createLedger = ledger.createLedger;
let ledgerFixture;
http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
ledger.createLedger = (...args) => ledgerFixture || createLedger(...args);
let probe;
try { ({ probe } = require('../server')); }
finally { http.createServer = createServer; ledger.createLedger = createLedger; }
const adapter = require('../source-request-adapter');
const { verifyTurnstile } = require('../lib/scan-scheduler');
const secret = 'private-user-source-https://example.test/profile/private-user';

test('HTTP error logging does not echo path, query, method or caller-controlled headers', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  const req = Readable.from([]);
  Object.assign(req, { url: `/api/${secret}?x=${secret}`, method: secret,
    headers: { 'cf-ray': secret }, socket: { remoteAddress: '127.0.0.1' } });
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.writeHead = status => { res.statusCode = status; };
  res.end = () => res.emit('finish');
  const finished = once(res, 'finish');
  dispatch(req, res);
  await finished;
  assert.deepEqual(logs, ['[http] OTHER 405']);
});

test('probe configuration and ledger failures withhold identifiers and raw errors', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const base = { name: secret, category: 'test', url: 'https://example.test/u/{}' };
  const build = t.mock.method(adapter, 'buildRequest', () => { throw new Error(secret); });
  const config = await probe(base, 'private-user');
  assert.deepEqual(config.reasonCodes, ['invalid_source_request']);
  build.mock.restore();

  const site = { ...base, engineId: secret, engineInstanceId: secret, engineAttemptCap: 10,
    engineRobotsPolicy: { instanceId: secret, origin: 'https://example.test', redirected: false,
      checkedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), rules: [] } };
  ledgerFixture = { startAttempt() { throw new Error(secret); } };
  assert.deepEqual((await probe(site, 'private-user')).reasonCodes, ['engine_egress_paused']);

  ledgerFixture = { startAttempt() { return 'attempt'; }, finishAttempt() { throw new Error(secret); } };
  t.mock.method(https, 'request', (_options, callback) => {
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 404;
      res.headers = {};
      res.resume = () => {};
      callback(res);
    });
    req.setTimeout = () => {};
    return req;
  });
  t.after(() => { ledgerFixture = null; });
  assert.deepEqual((await probe(site, 'private-user')).reasonCodes, ['engine_ledger_write_failed']);
  assert.equal(logs.length, 3);
  assert.doesNotMatch(logs.join('\n'), /private-user|private-user-source|https:\/\//);
});

test('Turnstile failures do not log untrusted response bodies or network errors', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const responses = [
    JSON.stringify({ success: false, 'error-codes': [secret] }),
    JSON.stringify({ success: true, action: secret, hostname: 'example.test' }),
    JSON.stringify({ success: true, action: 'scan', hostname: secret }),
    secret, null,
  ];
  t.mock.method(https, 'request', (_options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = () => {};
    req.end = () => queueMicrotask(() => {
      const body = responses.shift();
      if (body === null) return req.emit('error', new Error(secret));
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit('data', body);
      res.emit('end');
    });
    return req;
  });
  for (let i = 0; i < 5; i++) assert.equal(await verifyTurnstile('token', '127.0.0.1', 'scan'), false);
  assert.equal(logs.length, 5);
  assert.doesNotMatch(logs.join('\n'), /private-user|https:\/\//);
});

test('scheduled scrub withholds identifier-shaped database error fields and retries', async t => {
  const logs = [];
  const timers = [];
  const error = Object.assign(new Error(secret), {
    code: 'PRIVATEUSER', table: 'private_user', constraint: 'private_source', routine: 'private_profile',
  });
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  t.mock.method(global, 'setTimeout', (callback, delay) => {
    timers.push({ callback, delay });
    return { unref() {} };
  });
  t.mock.method(require('../scripts/billing-check'), 'connectionOptions', () => { throw error; });
  require('../scripts/billing-scrub').startScheduledScrub({
    NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    DATABASE_URL: '******example.test/db',
  });
  assert.equal(timers[0].delay, 5 * 60 * 1000);
  await timers[0].callback();
  assert.deepEqual(logs, ['[billing:scrub] scheduled pass failed; details withheld.']);
  assert.equal(timers[1].delay, 24 * 60 * 60 * 1000);
});
