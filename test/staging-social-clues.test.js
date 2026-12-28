'use strict';

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { githubSocialClues, accountClues, fetchSocialAccounts } = require('../lib/staging-social-clues');
const { createClue, assessCluePromotion } = require('../lib/clues');

const site = require('../sites.json').find(item => item.name === 'GitHub');
const username = 'fixture123';
const fetchedUrl = `https://api.github.com/users/${username}`;
const result = { status: 'found', confidence: 0.9, reasonCodes: ['fixture'],
  evidence: { bodyHash: 'fixture' }, enrichment: { source: { fetchedUrl } } };
const capture = { body: Buffer.from(JSON.stringify({ login: username })), complete: true, truncated: false };
const accounts = [{ provider: 'twitter', url: 'https://x.com/fixturelead' }];

test('social account clues have provenance, self-assertion and no verdict contribution', async () => {
  const before = JSON.stringify(result);
  const clues = await githubSocialClues({ result, site, username, capture, fetch: async url => {
    assert.equal(url, `${fetchedUrl}/social_accounts?per_page=100`);
    return accounts;
  } });
  assert.equal(JSON.stringify(result), before);
  assert.equal(clues.length, 1);
  assert.equal(clues[0].payload.linkedHandle, 'fixturelead');
  assert.equal(clues[0].payload.assertion, 'self_asserted');
  assert.equal(clues[0].verdictContribution, 'none');
  assert.equal(clues[0].provenance.sourceUrl, `${fetchedUrl}/social_accounts?per_page=100`);
  assert.equal(clues[0].provenance.extractionMethod, 'github_social_accounts');
  assert.deepEqual(createClue(clues[0]), clues[0]);
  assert.deepEqual(assessCluePromotion(clues[0]).reasons, ['human_vetting_required']);
});

test('wrong accounts, unsafe origins, failed captures and non-found verdicts never fetch', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return accounts; };
  for (const overrides of [
    { capture: { ...capture, body: Buffer.from('{"login":"someoneelse"}') } },
    { capture: { ...capture, complete: false } },
    { capture: { ...capture, truncated: true } },
    { result: { ...result, status: 'unknown' } },
    { result: { ...result, enrichment: { source: { fetchedUrl: 'https://example.com/' } } } },
    { site: { ...site, apiUrl: 'https://example.com/{}' } },
    { capture: { ...capture, body: Buffer.from('{}') } },
  ]) {
    assert.deepEqual(await githubSocialClues({ result, site, username, capture, fetch, ...overrides }), []);
  }
  assert.equal(calls, 0);
});

test('invalid links, duplicate links and malformed data are dropped; no URLs are invented', () => {
  const input = [
    ...accounts, ...accounts, { provider: 'twitter', url: 'http://x.com/lead' },
    { provider: 'twitter', url: 'https://user@x.com/lead' },
    { provider: 'twitter', url: 'https://127.0.0.1/lead' },
    { provider: 'generic', url: 'https://forum.breastcancernow.org/lead' },
    { provider: 'twitter', url: 'https://example.org/lead' },
    ...Array.from({ length: 20 }, (_, i) => ({ provider: 'generic', url: `https://example.org/${i}` })),
  ];
  const clues = accountClues({ accounts: input, username, sourceId: 'GitHub',
    sourceUrl: `${fetchedUrl}/social_accounts`, observedAt: '2024-01-01T00:00:00Z' });
  assert.equal(clues.length, 12);
  assert.equal(clues[1].payload.linkedHandle, undefined);
  assert.ok(clues.every(clue => input.some(item => item.url === clue.payload.linkUrl)));
  assert.deepEqual(accountClues({ accounts: null }), []);
});

test('guarded request rejects redirects, oversized and invalid responses', async () => {
  for (const scenario of ['redirect', 'oversized', 'invalid', 'ok']) {
    const get = mock.method(https, 'get', (_url, options, callback) => {
      assert.equal(options.agent, false);
      assert.equal(typeof options.lookup, 'function');
      const req = new EventEmitter();
      req.destroy = () => {};
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = scenario === 'redirect' ? 302 : 200;
        res.complete = true;
        res.destroy = () => {};
        callback(res);
        if (scenario !== 'redirect') {
          res.emit('data', Buffer.from(scenario === 'oversized' ? 'x'.repeat(65537) :
            scenario === 'invalid' ? '{' : JSON.stringify(accounts)));
          res.emit('end');
        }
      });
      return req;
    });
    const response = await fetchSocialAccounts(`${fetchedUrl}/social_accounts?per_page=100`);
    assert.deepEqual(response, scenario === 'ok' ? accounts : null);
    get.mock.restore();
  }
});

test('social fetch rejects noncanonical authorities before transport', async () => {
  const get = mock.method(https, 'get', () => assert.fail('transport must not run'));
  try {
    for (const url of ['https://api.github.com.evil.test/users/a/social_accounts?per_page=100',
      'https://api.github.com:444/users/a/social_accounts?per_page=100',
      'https://api.github.com/users/a/social_accounts?per_page=100&extra=1']) {
      assert.equal(await fetchSocialAccounts(url), null);
    }
  } finally { get.mock.restore(); }
});
