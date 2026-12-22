'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const test = require('node:test');
const { fetchLink, extractLinks, resolveLinks } = require('../lib/link-graph');
const { setLookupOverride } = require('../lib/net-guard');
process.env.NODE_ENV = 'test';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';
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

test('extracts rel=me and JSON-LD sameAs without making additional requests', async t => {
  const requests = upstream(t, {
    'https://target.example/user': { body: '<a rel="me" href="https://source.example/alice">back</a><script type="application/ld+json">{"sameAs":["https://other.example/bob"]}</script>' },
  });
  const result = await fetchLink('https://target.example/user', 'https://source.example/alice');
  assert.equal(result.reciprocal, true);
  assert.deepEqual(result.relMe, ['https://source.example/alice']);
  assert.deepEqual(result.sameAs, ['https://other.example/bob']);
  assert.equal(requests.length, 1);
  assert.deepEqual(extractLinks('<a rel="me" href="javascript:bad">x</a>', 'https://target.example'), { relMe: [], sameAs: [] });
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

test('route emits verified clues only for a rel=me backlink to the source profile', async t => {
  upstream(t, {
    'https://www.fiverr.com/bob': { body: '<a rel="me" href="https://codepen.io/alice">back</a>' },
    'https://www.fiverr.com/carol': { body: '<a href="https://codepen.io/alice">ordinary link</a>' },
  });
  const links = ['bob', 'carol'].map(handle => ({ url: `https://www.fiverr.com/${handle}`,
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
});
