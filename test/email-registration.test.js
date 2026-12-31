'use strict';

process.env.NODE_ENV = 'test';
delete process.env.PROBE_STAGING;

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { registry } = require('../lib/email-registration');

let dispatch;
const createServer = http.createServer;
http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
try { require('../server'); } finally { http.createServer = createServer; }

function request(url, method = 'GET') {
  const req = new EventEmitter();
  Object.assign(req, { method, url, headers: {}, socket: {} });
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.body = '';
  res.write = chunk => { res.body += chunk; };
  res.end = chunk => { res.body += chunk || ''; res.writableEnded = true; res.emit('finish'); };
  dispatch(req, res);
  return res;
}

test('registry is available only on an identified staging deployment', () => {
  assert.equal(request('/api/email-registration').statusCode, 404);
  process.env.PROBE_STAGING = '1';
  process.env.PROBE_SERVICE_NAME = 'production';
  assert.equal(request('/api/email-registration').statusCode, 404);
  delete process.env.PROBE_SERVICE_NAME;
  assert.equal(request('/api/email-registration?email=fixture%40example.test').statusCode, 400);
  assert.equal(request('/api/email-registration', 'POST').statusCode, 400);
  delete process.env.PROBE_STAGING;
});

test('registry streams honest coverage without accepting an identifier', () => {
  process.env.PROBE_STAGING = '1';
  const res = request('/api/email-registration');
  delete process.env.PROBE_STAGING;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const events = res.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events[0], { type: 'coverage', registered: 33, enabled: 0, verified: 0,
    attempted: 0, completed: 0, blocked: 0, notWired: 33 });
  assert.equal(new Set(registry.map(item => item.service)).size, 33);
  assert.equal(events.filter(item => item.type === 'module' && item.status === 'not_wired').length, 33);
  assert.equal(events.at(-1).type, 'done');
  assert.ok(registry.every(item => item.validation === 'not verified' && item.noise === 'unverified'));
});
