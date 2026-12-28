'use strict';

const previousNodeEnv = process.env.NODE_ENV;
const previousStaging = process.env.PROBE_STAGING;
process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';

const assert = require('node:assert/strict');
const test = require('node:test');
test.after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousStaging === undefined) delete process.env.PROBE_STAGING;
  else process.env.PROBE_STAGING = previousStaging;
});
const { classify } = require('../lib/classifier');
const { cleanKeybaseProofs } = require('../lib/enrichment');
const { withProfile } = require('../lib/probe-engine');
const sites = require('../sites.json');

const site = sites.find(entry => entry.name === 'Keybase');
const username = 'fixture_probe';
const url = site.apiUrl.replace('{}', username);
const basics = { username, ctime: 1700000000 };
const proof = {
  proof_type: 'fixture-service',
  nametag: 'fixture_claim',
  service_url: 'https://proofs.example.test/fixture_claim',
};

function response(extra = {}) {
  return JSON.stringify({ them: [{ basics, ...extra }] });
}

function classified(body, statusCode = 200) {
  return classify(site, username, url, statusCode, {}, body, 'http', false, 0);
}

function verdictWithoutBodyHash(result) {
  const evidence = { ...result.evidence };
  delete evidence.bodyHash;
  return {
    status: result.status,
    confidence: result.confidence,
    reasonCodes: result.reasonCodes,
    evidence,
  };
}

test('Keybase proof variants leave verdict and non-hash evidence unchanged', () => {
  assert.match(site.apiUrl, /fields=basics,proofs_summary$/);
  assert.deepEqual(site.requestAdapter.response.json, {
    positive: { path: '/them/0/basics/username', op: 'exists' },
    negative: { path: '/them/0', op: 'equals', value: null },
  });
  const bodies = [
    response(),
    response({ proofs_summary: { all: [proof] } }),
    response({ proofs_summary: { all: [] } }),
    response({ proofs_summary: { all: 'authentication required' } }),
    response({ proofs_summary: 'malformed' }),
  ];
  const results = bodies.map(body => classified(body));
  const baseline = verdictWithoutBodyHash(results[0]);
  for (const result of results.slice(1)) {
    result.evidence.checkedAt = results[0].evidence.checkedAt;
    assert.deepEqual(verdictWithoutBodyHash(result), baseline);
  }
  assert.equal(new Set(results.map(result => result.evidence.bodyHash)).size, bodies.length);
});

test('Keybase captures only bounded, deduplicated safe public proof claims', () => {
  const accepted = Array.from({ length: 15 }, (_, index) => ({
    proof_type: `fixture-${index}`,
    nametag: `fixture_claim_${index}`,
    service_url: `https://proofs.example.test/claim/${index}`,
    sig_id: `discarded-signature-${index}`,
    key: `discarded-key-${index}`,
  }));
  const captured = withProfile(classified(response({
    proofs_summary: { all: [proof, proof, ...accepted] },
  })), site, username, response({ proofs_summary: { all: [proof, proof, ...accepted] } }),
  'application/json', url);

  assert.equal(captured.status, 'found');
  assert.equal(captured.profile.keybaseProofs.length, 12);
  assert.deepEqual(captured.profile.keybaseProofs[0], {
    service: 'fixture-service', nametag: 'fixture_claim', url: proof.service_url,
  });
  assert.equal(JSON.stringify(captured.profile.keybaseProofs).includes('signature'), false);
  assert.equal(JSON.stringify(captured.profile.keybaseProofs).includes('"key"'), false);
  assert.deepEqual(captured.enrichment.fields.keybaseProofs.value, captured.profile.keybaseProofs);
  assert.deepEqual(captured.enrichment.fields.keybaseProofs.provenance, {
    epistemicState: 'observed',
    schema: 'account_json',
    source: { sourceId: null, name: 'Keybase', host: 'keybase.io' },
    observedAt: captured.enrichment.observedAt,
    fetchedAt: captured.enrichment.fetchedAt,
    endpoint: 'account_json',
  });
});

test('Keybase proof validation rejects unsafe URLs and drops controls from public labels', () => {
  const candidates = [
    { service: 'Fixture', nametag: 'plain', url: 'http://proofs.example.test/a' },
    { service: 'Fixture', nametag: 'plain', url: 'https://127.0.0.1/a' },
    { service: 'Fixture', nametag: 'plain', url: 'https://[::1]/a' },
    { service: 'Fixture', nametag: 'plain', url: 'https://localhost/a' },
    { service: 'Fixture', nametag: 'plain', url: ['https:', String.fromCharCode(47, 47), 'user:pass@proofs.example.test/a'].join('') },
    { service: 'Fixture', nametag: 'plain', url: 'https://proofs.example.test/\u0000a' },
    { service: 'Fixture\u0000Service', nametag: 'fixture\u202eclaim', url: 'https://proofs.example.test/a' },
  ];
  assert.deepEqual(cleanKeybaseProofs(candidates), [{
    service: 'FixtureService', nametag: 'fixtureclaim', url: 'https://proofs.example.test/a',
  }]);
  assert.equal(cleanKeybaseProofs({ all: [] }), null);
});

test('missing, malformed, and not-found Keybase proofs do not add a clue', () => {
  for (const body of [
    response(),
    response({ proofs_summary: null }),
    response({ proofs_summary: { all: {} } }),
    JSON.stringify({ them: [null] }),
  ]) {
    const result = classified(body);
    const captured = withProfile(result, site, username, body, 'application/json', url);
    assert.equal(captured.status, result.status);
    assert.equal(captured.profile?.keybaseProofs, undefined);
  }

  const notFound = classified(JSON.stringify({ them: [null] }));
  assert.equal(notFound.status, 'not_found');
});

test('proof clues do not attach to blocked or unknown Keybase results', () => {
  const body = response({ proofs_summary: { all: [proof] } });
  for (const statusCode of [403, 500]) {
    const result = classified(body, statusCode);
    const captured = withProfile(result, site, username, body, 'application/json', url);
    assert.equal(captured, result);
  }
});
