'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-contact-test-'));
process.env.REPORTS_DIR = directory;
process.env.RESEND_API_KEY = 'fixture';
process.env.RESEND_FROM = 'fixture@example.test';
process.env.RESEND_TO = 'fixture@example.test';
require('../lib/scan-scheduler').verifyTurnstile = async () => true;
let payload;
https.request = (_options, callback) => {
  const request = new EventEmitter();
  request.setTimeout = () => {};
  request.write = data => { payload = JSON.parse(data); };
  request.end = () => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.setEncoding = () => {};
    callback(response);
    process.nextTick(() => { response.emit('data', '{"id":"fixture"}'); response.emit('end'); });
  };
  return request;
};
const { handlePostEndpoint } = require('../lib/routes/contact');

test('contact category reaches email and stored entry; unknown defaults to general', async t => {
  t.after(() => {
    const file = path.join(directory, 'contact.jsonl');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  for (const [category, expected] of [['privacy-removal', 'privacy-removal'], ['invalid', 'general']]) {
    const req = Readable.from([JSON.stringify({ name: 'Fixture', email: 'fixture@example.test',
      message: 'Synthetic fixture', category, cfToken: 'fixture' })]);
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
    await handlePostEndpoint('/api/contact', req, res);
    assert.equal(res.status, 200);
    assert.equal(payload.subject, `[PROBE] [${expected}] New contact form submission`);
  }
  // appendFile is deliberately asynchronous in the existing contact flow.
  for (let i = 0; i < 500; i++) {
    if (fs.existsSync(path.join(directory, 'contact.jsonl')) &&
        fs.readFileSync(path.join(directory, 'contact.jsonl'), 'utf8').trim().split('\n').length === 2) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const entries = fs.readFileSync(path.join(directory, 'contact.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.map(entry => entry.category).sort(), ['general', 'privacy-removal']);
});
