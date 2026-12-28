'use strict';

process.env.NODE_ENV = 'test';
delete process.env.PROBE_STAGING;
delete process.env.STAGING_PROBE_KEY;

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { Readable } = require('node:stream');
const test = require('node:test');

let dispatch;
const createServer = http.createServer;
http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
try { require('../server'); } finally { http.createServer = createServer; }

test('authored-activity API remains unavailable outside staging', async () => {
  const req = Readable.from([]);
  Object.assign(req, { method: 'POST', url: '/api/discourse-activity',
    headers: {}, socket: { remoteAddress: 'authored-gate-fixture' } });
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.writeHead = status => { res.statusCode = status; };
  res.end = body => { res.body = body; res.writableEnded = true; res.emit('finish'); };
  const finished = new Promise(resolve => res.once('finish', resolve));
  dispatch(req, res);
  await finished;
  assert.equal(res.statusCode, 404);
  assert.deepEqual(JSON.parse(res.body), { error: 'Not found.' });
});
