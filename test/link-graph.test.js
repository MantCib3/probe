'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const test = require('node:test');
const { fetchLink, extractLinks, resolveLinks, safeUrl, sameProfile } = require('../lib/link-graph');
const { setLookupOverride } = require('../lib/net-guard');
process.env.NODE_ENV = 'test';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';
process.env.PROBE_STAGING = '1';
delete process.env.TURNSTILE_SECRET;
const { handleLinkGraph } = require('../lib/routes/intel');

function upstream(t, pages) {
  const requests = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    requests.push(url);
    assert.equal(options.agent, false);
    const request = new EventEmitter();
    request.destroy = () => {};
    options.lookup(new URL(url).hostname, {}, error => {
      if (error) return process.nextTick(() => request.emit('error', error));
      const page = pages[url];
      if (!page) return process.nextTick(() => request.emit('error', new Error('unexpected request')));
      const response = new EventEmitter();
      response.statusCode = page.status || 200;
      response.headers = page.headers || { 'content-type': 'text/html' };
      response.resume = () => {};
      response.destroy = () => {};
      process.nextTick(() => {
        callback(response);
        if (page.body) response.emit('data', Buffer.from(page.body));
        response.emit('end');
      });
    });
    return request;
  });
  setLookupOverride(async host => [{ address: host === 'private.example' ? '127.0.0.1' : '8.8.8.8', family: 4 }]);
  t.after(() => setLookupOverride(null));
  return requests;
}

test('verifies rel=me in both directions and extracts JSON-LD sameAs', async t => {
  const requests = upstream(t, {
    'https://target.example/user': { body: '<a rel="me" href="https://source.example/alice">back</a><script type="application/ld+json">{"sameAs":["https://other.example/bob"]}</script>' },
    'https://source.example/alice': { body: '<a rel="me" href="https://target.example/user">forward</a>' },
  });
  const result = await fetchLink('https://target.example/user', 'https://source.example/alice');
  assert.equal(result.reciprocal, true);
  assert.deepEqual(result.relMe, ['https://source.example/alice']);
  assert.deepEqual(result.sameAs, ['https://other.example/bob']);
  assert.equal(requests.length, 2);
  assert.deepEqual(extractLinks('<a rel="me" href="javascript:bad">x</a>', 'https://target.example'), { relMe: [], sameAs: [] });
});

test('refuses non-default HTTPS ports in URLs, links and redirects', async t => {
  const requests = upstream(t, {
    'https://target.example/redirect': { status: 302, headers: { location: 'https://other.example:8443/path' } },
  });
  assert.equal(safeUrl('https://target.example:443/user'), 'https://target.example/user');
  assert.equal(safeUrl('https://target.example:8443/user'), null);
  assert.deepEqual(extractLinks('<a rel="me" href="https://other.example:8443/path">x</a>', 'https://target.example/'),
    { relMe: [], sameAs: [] });
  await assert.rejects(fetchLink('https://target.example/redirect', 'https://source.example/alice'));
  await assert.rejects(resolveLinks([{ url: 'https://target.example:8443/user', sourceUrl: 'https://source.example/alice' }]));
  assert.deepEqual(requests, ['https://target.example/redirect']);
});

test('verification requires the same HTTPS authority, path and query', () => {
  const source = 'https://example.com/alice?account=1';
  const withUserInfo = new URL(source);
  withUserInfo.username = 'fixture';
  assert.equal(sameProfile(source, 'https://example.com:443/alice/?account=1'), true);
  for (const other of ['https://www.example.com/alice?account=1', 'http://example.com/alice?account=1',
    withUserInfo.href, 'https://example.com:8443/alice?account=1',
    'https://example.com/bob?account=1', 'https://example.com/alice?account=2']) {
    assert.equal(sameProfile(source, other), false);
    assert.equal(sameProfile(other, source), false);
  }
});

test('private redirects, private DNS and loops are refused', async t => {
  const requests = upstream(t, {
    'https://target.example/private': { status: 302, headers: { location: 'https://127.0.0.1/secret' } },
    'https://target.example/loop': { status: 302, headers: { location: '/loop' } },
  });
  for (const url of ['https://target.example/private', 'https://target.example/loop', 'https://private.example/']) {
    await assert.rejects(fetchLink(url, 'https://source.example/alice'));
  }
  assert.equal(requests.includes('https://127.0.0.1/secret'), false);
});

test('oversized and non-HTML responses do not yield parsed links', async t => {
  upstream(t, {
    'https://target.example/large': { body: 'x'.repeat(256 * 1024 + 1) },
    'https://target.example/json': { headers: { 'content-type': 'application/json' }, body: '<a rel="me" href="https://source.example/alice">' },
    'https://target.example/oneway': { body: '<a href="https://source.example/alice">not rel me</a>' },
  });
  await assert.rejects(fetchLink('https://target.example/large', 'https://source.example/alice'));
  for (const path of ['json', 'oneway']) {
    const result = await fetchLink(`https://target.example/${path}`, 'https://source.example/alice');
    assert.equal(result.reciprocal, false);
    assert.deepEqual(result.relMe, []);
  }
  await assert.rejects(resolveLinks(Array(13).fill({ url: 'https://target.example/json', sourceUrl: 'https://source.example/alice' })));
});

test('sameAs backlink does not claim rel=me verification', async t => {
  upstream(t, { 'https://target.example/user': { body: '<script type="application/ld+json">{"sameAs":"https://source.example/alice"}</script>' } });
  const result = await fetchLink('https://target.example/user', 'https://source.example/alice');
  assert.equal(result.sameAsBacklink, true);
  assert.equal(result.reciprocal, false);
});

test('lookalike authority and userinfo cannot establish reciprocal rel=me', async t => {
  upstream(t, {
    'https://target.example/user': { body: '<a rel="me" href="https://source.example/alice">back</a>' },
    'https://source.example/alice': { body: [
      'https://target.example.evil.test/user', 'https://sub.target.example/user',
      'https://target.example@evil.test/user', 'https://target.example@target.example/user',
    ].map(url => `<a rel="me" href="${url}">forward</a>`).join('') },
  });
  const result = await fetchLink('https://target.example/user', 'https://source.example/alice');
  assert.equal(result.reciprocal, false);
});

test('route verifies only observed bidirectional rel=me, not spoofed source claims', async t => {
  upstream(t, {
    'https://www.fiverr.com/bob': { body: '<a rel="me" href="https://codepen.io/alice">back</a>' },
    'https://www.fiverr.com/carol': { body: '<a href="https://codepen.io/alice">ordinary link</a>' },
    'https://www.fiverr.com/spoof': { body: '<a rel="me" href="https://codepen.io/alice">back</a>' },
    'https://codepen.io/alice': { body: '<a rel="me" href="https://www.fiverr.com/bob">forward</a>' },
  });
  const links = ['bob', 'carol', 'spoof'].map(handle => ({ url: `https://www.fiverr.com/${handle}`,
    sourceUrl: 'https://codepen.io/alice', handle: 'alice', sourceId: 'codepen' }));
  const req = Readable.from([Buffer.from(JSON.stringify({ links, cfToken: 'fixture' }))]);
  req.socket = { remoteAddress: 'fixture-route' };
  const res = new EventEmitter();
  res.writeHead = code => { res.statusCode = code; };
  res.end = body => { res.body = body; res.writableEnded = true; res.emit('finish'); };
  await handleLinkGraph(req, res);
  assert.equal(res.statusCode, 200);
  const { results } = JSON.parse(res.body);
  assert.equal(results[0].clue.epistemicState, 'verified');
  assert.equal(results[0].clue.kind, 'profile_link');
  assert.equal(results[0].clue.verdictContribution, 'none');
  assert.equal(results[1].clue.epistemicState, 'extracted');
  assert.equal(results[2].reciprocal, false);
  assert.equal(results[2].clue.epistemicState, 'extracted');
  assert.equal(results[2].clue.verdictContribution, 'none');
});

test('inaccessible or redirected source cannot verify an attacker-controlled backlink', async t => {
  upstream(t, {
    'https://target.example/user': { body: '<a rel="me" href="https://source.example/alice">back</a>' },
    'https://target.example/missing': { body: '<a rel="me" href="https://missing.example/alice">back</a>' },
    'https://source.example/alice': { status: 302, headers: { location: 'https://attacker.example/' } },
    'https://attacker.example/': { body: '<a rel="me" href="https://target.example/user">forward</a>' },
  });
  const result = await fetchLink('https://target.example/user', 'https://source.example/alice');
  assert.equal(result.reciprocal, false);
  assert.equal((await fetchLink('https://target.example/missing', 'https://missing.example/alice')).reciprocal, false);
});
