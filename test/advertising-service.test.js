'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { lookupAdvertising } = require('../lib/advertising/service');

test('lookup preserves unresolved sellers and artefacts without refetching', async () => {
  const calls = [];
  const artifact = (url, body, state = 'ok') => ({ state, body, provenance: {
    url, fetchedAt: '2026-01-01T00:00:00.000Z', status: state === 'checked-empty' ? 404 : 200,
    bytes: Buffer.byteLength(body || ''), sha256: 'fixture', parserVersion: 'advertising-evidence-1',
  } });
  const collector = {
    async fetchArtifact(url) {
      calls.push(url);
      if (url.endsWith('/ads.txt')) return artifact(url, 'ssp.example, 123, DIRECT\nssp.example, 456, RESELLER');
      return artifact(url, '', 'checked-empty');
    },
    async fetchSellers(domains) {
      assert.deepEqual(domains, ['ssp.example']);
      return [{ domain: 'ssp.example', ...artifact('https://ssp.example/sellers.json',
        '{"sellers":[{"seller_id":"123","seller_type":"PUBLISHER","name":"Example"}]}') }];
    },
  };
  const result = await lookupAdvertising('site.example', null, { collector });
  assert.equal(calls.length, 3);
  assert.equal(result.denominators.listed, 2);
  assert.equal(result.denominators.resolved, 1);
  assert.equal(result.denominators.unresolvedOrConfidential, 1);
  assert.equal(result.resolutions[1].state, 'not-found');
  assert.equal(result.artifacts.find(item => item.kind === 'app-ads.txt').state, 'checked-empty');
  assert.equal(result.libraries.length, 4);
});

test('a 404 response body is not parsed as an advertising file', async () => {
  const collector = {
    async fetchArtifact(url) {
      return { state: 'checked-empty', body: '<html>Not found</html>', provenance: {
        url, fetchedAt: '2026-01-01T00:00:00.000Z', status: 404, bytes: 22, sha256: 'fixture',
      } };
    },
    async fetchSellers() { return []; },
  };
  const result = await lookupAdvertising('site.example', null, { collector });
  assert.equal(result.denominators.listed, 0);
  assert.ok(result.graph.artifacts.every(item => item.state === 'checked-empty'));
});

test('unavailable collection keeps the reason and the queried domain', async () => {
  const collector = {
    async fetchArtifact(url) {
      return { state: 'unavailable', reason: 'timeout', provenance: { url, fetchedAt: '2026-01-01T00:00:00Z' } };
    },
    async fetchSellers() { return []; },
  };
  const result = await lookupAdvertising('site.example', null, { collector });
  assert.ok(result.artifacts.every(item => item.state === 'unavailable' && item.reason === 'timeout'));
  assert.equal(result.graph.denominators.totalDomains, 1);
  assert.equal(result.graph.denominators.checkedDomains['ads.txt'], 0);
});

test('checked-empty seller files count as checked but do not resolve accounts', async () => {
  const collector = {
    async fetchArtifact(url) {
      return { state: 'ok', body: url.endsWith('/ads.txt') ? 'ssp.example, 1, DIRECT' : '',
        provenance: { url, fetchedAt: '2026-01-01T00:00:00Z' } };
    },
    async fetchSellers() {
      return [{ domain: 'ssp.example', state: 'checked-empty', body: '', provenance: {
        url: 'https://ssp.example/sellers.json', fetchedAt: '2026-01-01T00:00:00Z', status: 404,
      } }];
    },
  };
  const result = await lookupAdvertising('site.example', null, { collector });
  assert.equal(result.graph.denominators.checkedDomains['sellers.json'], 1);
  assert.equal(result.denominators.resolved, 0);
});
