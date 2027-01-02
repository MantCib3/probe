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

async function post(body) {
  const req = Readable.from([Buffer.from(body)]);
  Object.assign(req, { method: 'POST', url: '/api/capture/free',
    headers: {}, socket: { remoteAddress: 'free-capture-route-fixture' } });
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = chunk => { res.body = chunk; res.writableEnded = true; res.emit('finish'); };
  const finished = new Promise(resolve => res.once('finish', resolve));
  dispatch(req, res);
  await finished;
  return res;
}

test('POST /api/capture/free reaches the handler through server dispatch', async t => {
  const previous = process.env.PROBE_STAGING;
  t.after(() => {
    if (previous === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = previous;
  });

  delete process.env.PROBE_STAGING;
  const gated = await post('{"name":"GitHub","username":"codinghorror"}');
  assert.equal(gated.statusCode, 404);
  assert.deepEqual(JSON.parse(gated.body), { error: 'Unavailable.' });

  // Invalid input stops in the handler before any outbound fetch.
  process.env.PROBE_STAGING = '1';
  const rejected = await post('{"name":"No such source","username":"codinghorror"}');
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(rejected.body), {
    ok: false, error: 'free_capture_automatic_sources_only',
    captureEmptyReason: require('../lib/capture-honesty').sanitizeCaptureEmptyReason({ code: 'request_rejected' }),
    archiveTrace: { items: [], checks: [], message: 'archive traces not checked' },
  });
});
