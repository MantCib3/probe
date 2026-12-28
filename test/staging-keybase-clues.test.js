'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { keybaseClues } = require('../lib/staging-keybase-clues');
const { verdictProjection } = require('../lib/evidence-envelope');

const site = require('../sites.json').find(item => item.name === 'Keybase');
const username = 'fixture123';
const fetchedUrl = `https://keybase.io/_/api/1.0/user/lookup.json?usernames=${username}&fields=basics,proofs_summary`;
const result = { status: 'found', confidence: 0.9, reasonCodes: ['fixture'], evidence: { bodyHash: 'fixture' },
  enrichment: { source: { fetchedUrl } } };
const proof = { proof_type: 'twitter', nametag: 'fixturelead', service_url: 'https://x.com/fixturelead',
  proof_url: 'https://example.test/ignored', signature: 'discarded' };
const capture = value => ({ body: Buffer.from(JSON.stringify(value)), complete: true, truncated: false });
const body = proofs => ({ them: [{ basics: { username }, proofs_summary: { all: proofs } }] });

test('captured Keybase public claims are bounded, self-asserted and verdict-neutral', () => {
  const clues = keybaseClues({ result, site, username, capture: capture(body([proof, proof])) });
  assert.equal(clues.length, 1);
  assert.equal(clues[0].payload.linkedHandle, 'fixturelead');
  assert.equal(clues[0].payload.assertion, 'self_asserted');
  assert.equal(clues[0].verdictContribution, 'none');
  assert.equal(clues[0].provenance.sourceUrl, fetchedUrl);
  assert.equal(JSON.stringify(clues).includes('discarded'), false);
  assert.deepEqual(verdictProjection({ ...result, clues }), verdictProjection(result));
});

test('wrong accounts, absent, malformed and unsafe proof fields produce no clues', () => {
  for (const data of [
    { them: [{ basics: { username: 'other' }, proofs_summary: { all: [proof] } }] },
    { them: [null] }, { them: [] }, body(null), body([]),
    body([{ ...proof, service_url: 'http://x.com/fixturelead' }]),
    body([{ ...proof, service_url: 'https://127.0.0.1/' }]),
    body([{ ...proof, service_url: 'https://forum.breastcancernow.org/lead' }]),
    body([{ ...proof, nametag: 'a/b' }]),
  ]) assert.deepEqual(keybaseClues({ result, site, username, capture: capture(data) }), []);
  assert.deepEqual(keybaseClues({ result: { ...result, status: 'not_found' }, site, username,
    capture: capture(body([proof])) }), []);
});
