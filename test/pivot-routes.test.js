'use strict';

const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const test = require('node:test');
const { LAB_RUNTIME_FINGERPRINT } = require('../lib/config');
const { handleEmailCheck, handlePhoneCheck, handleDomainCheck } = require('../lib/routes/intel');
const { handleQuickCheck } = require('../lib/routes/scan');

function response() {
  return {
    statusCode: 0,
    body: '',
    writeHead(code) { this.statusCode = code; },
    write(value) { this.body += value; },
    end(value = '') { this.body += value; },
  };
}

test('pivot endpoints return only manual links without outbound requests', t => {
  const forbidden = () => { throw new Error('unexpected network request'); };
  for (const transport of [http, https]) {
    t.mock.method(transport, 'request', forbidden);
    t.mock.method(transport, 'get', forbidden);
  }
  for (const method of ['resolve4', 'resolve6', 'resolveMx', 'resolveTxt']) {
    t.mock.method(dns, method, forbidden);
  }
  t.mock.method(globalThis, 'fetch', forbidden);

  for (const [handler, query] of [
    [handleEmailCheck, 'q=fixture%40example.test'],
    [handlePhoneCheck, 'q=%2B12025550123'],
    [handleDomainCheck, 'q=example.test'],
  ]) {
    const res = response();
    handler(null, res, new URL(`http://localhost/?${query}`));
    assert.equal(res.statusCode, 200);
    const events = res.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
    const results = events.filter(event => event.type === 'result');
    assert.equal(events[0].total, results.length);
    assert.equal(events.at(-1).type, 'done');
    assert.ok(results.length > 0);
    assert.ok(results.every(item => item.status === 'link' && item.url.startsWith('https://')));
    for (const item of results) {
      assert.equal(item.evidence.catalogueHash, LAB_RUNTIME_FINGERPRINT.catalogueHash);
      assert.equal(item.provenance.catalogueHash, LAB_RUNTIME_FINGERPRINT.catalogueHash);
      assert.equal(item.provenance.handle, null);
      assert.equal(item.provenance.metadataHintsHash, LAB_RUNTIME_FINGERPRINT.metadataHintsSha256);
      assert.equal(item.provenance.source.sourceId, null);
      assert.match(item.provenance.evidenceHash, /^[a-f0-9]{64}$/);
    }
  }

  const quick = response();
  handleQuickCheck(quick, new URL('http://localhost/?username=fixture'));
  const payload = JSON.parse(quick.body);
  assert.equal(quick.statusCode, 200);
  assert.ok(payload.results.length > 0);
  assert.ok(payload.results.every(item => ['link', 'skipped', 'manual'].includes(item.status)));
  assert.ok(payload.results.filter(item => item.status === 'manual')
    .every(item => item.url && item.sourceStatus === null));
  assert.ok(payload.results.every(item => item.sourceStatus === null));
});

test('pivot endpoints still reject invalid inputs', () => {
  for (const [handler, query] of [
    [handleEmailCheck, 'q=bad'],
    [handlePhoneCheck, 'q=bad'],
    [handleDomainCheck, 'q=bad'],
    [handleQuickCheck, 'username=bad%2Fname'],
  ]) {
    const res = response();
    if (handler === handleQuickCheck) handler(res, new URL(`http://localhost/?${query}`));
    else handler(null, res, new URL(`http://localhost/?${query}`));
    assert.equal(res.statusCode, 400);
  }
});
