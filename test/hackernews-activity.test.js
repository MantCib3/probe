'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const {
  HOST_REQUESTS_PER_HOUR, createHackerNewsActivityFetcher, exactProfileSite,
  profileIdentity, authoredItem, requestPublic,
} = require('../lib/hackernews-activity');
const { handleDiscourseActivity } = require('../lib/routes/discourse-activity');
const { classify } = require('../lib/classifier');

const site = {
  name: 'Hacker News',
  url: 'https://news.ycombinator.com/user?id={}',
  apiUrl: 'https://hacker-news.firebaseio.com/v0/user/{}.json?orderBy=%22%24key%22&startAt=%22about%22&endAt=%22id%22',
};
const input = {
  sourceId: 'Hacker News',
  username: 'Alice_1',
  profileUrl: 'https://news.ycombinator.com/user?id=Alice_1',
};
const robots = {
  statusCode: 200, contentType: 'text/plain', body: 'User-agent: *\nAllow: /\n',
};
const accountResponse = (overrides = {}) => ({
  statusCode: 200,
  contentType: 'application/json',
  body: JSON.stringify({ id: 'Alice_1', submitted: [123], ...overrides }),
});
const itemResponse = (overrides = {}) => ({
  statusCode: 200,
  contentType: 'application/json',
  body: JSON.stringify({ id: 123, type: 'story', by: 'Alice_1', time: 1798110000,
    title: 'A public title', text: '<p>Public story text</p>', ...overrides }),
});

function fixture({ account = accountResponse(), item = itemResponse(),
  robotsResponse = robots, suppression = () => false,
  now = () => Date.parse('2026-12-25T00:00:00Z') } = {}) {
  const requests = [];
  const fetch = createHackerNewsActivityFetcher({
    sites: [site], suppression, now,
    request: async (url, options) => {
      const parsed = new URL(url);
      requests.push({ url: parsed, options });
      if (parsed.pathname === '/robots.txt') return robotsResponse;
      if (parsed.pathname === '/v0/user/Alice_1.json') return account;
      if (parsed.pathname === '/v0/item/123.json') return item;
      throw new Error('Unexpected request');
    },
  });
  return { fetch, requests };
}

function makeRouteRequest(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function makeRouteResponse() {
  return {
    destroyed: false, writableEnded: false,
    once() {},
    writeHead(status) { this.statusCode = status; },
    end(body) { this.body = body; this.writableEnded = true; },
  };
}

test('only the exact catalogued HTTPS Hacker News profile and Firebase API are accepted', async () => {
  assert.equal(exactProfileSite(input, [site]).profileHost, 'news.ycombinator.com');
  for (const profileUrl of [
    'https://evil.example/user?id=Alice_1',
    'http://news.ycombinator.com/user?id=Alice_1',
    'https://news.ycombinator.com:444/user?id=Alice_1',
    'https://news.ycombinator.com/user?id=Alice_1&next=other',
    'https://news.ycombinator.com/user?id=Alice_1#fragment',
    'https://news.ycombinator.com.evil.example/user?id=Alice_1',
  ]) assert.equal(exactProfileSite({ ...input, profileUrl }, [site]), null);
  assert.equal(exactProfileSite({ ...input, sourceId: 'Other' }, [site]), null);
  assert.equal(exactProfileSite({ ...input, username: 'Alice/other' }, [site]), null);
  assert.equal(exactProfileSite({ ...input, profileUrl: 'https://news.ycombinator.com/user?id=Mallory' }, [site]), null);
  assert.equal(exactProfileSite(input, [{ ...site, apiUrl: 'https://evil.example/v0/user/{}.json' }]), null);
  assert.equal(exactProfileSite(input, [{ ...site, apiUrl: site.apiUrl.replace('endAt=%22id%22', 'endAt=%22submitted%22') }]), null);
  await assert.rejects(requestPublic('https://127.0.0.1/v0/user/Alice_1.json'));
});

test('profile identity, submitted item ID and item author must all match exactly', () => {
  const identity = profileIdentity({ id: 'Alice_1', submitted: [123] }, 'Alice_1');
  assert.deepEqual(identity, { username: 'Alice_1', submitted: [123] });
  assert.equal(profileIdentity({ id: 'Mallory', submitted: [123] }, 'Alice_1'), null);
  assert.equal(profileIdentity({ id: 'Alice_1', submitted: ['123'] }, 'Alice_1'), null);
  assert.equal(profileIdentity({ id: 'Alice_1' }, 'Alice_1'), null);
  assert.equal(authoredItem({ id: 123, type: 'story', by: 'Mallory', time: 1798110000 },
    identity, 123), null);
  assert.equal(authoredItem({ id: 124, type: 'story', by: 'Alice_1', time: 1798110000 },
    identity, 123), null);
});

test('fetches one submitted item under robots and request budgets with first-party non-verdict provenance', async () => {
  const { fetch, requests } = fixture();
  await assert.rejects(fetch(input), error => error.code === 'ROBOTS_READY');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/robots.txt');

  const firstDataRequest = requests.length;
  const result = await fetch(input);
  const dataRequests = requests.slice(firstDataRequest);
  assert.equal(dataRequests.length, 2);
  assert.equal(dataRequests[0].url.origin, 'https://hacker-news.firebaseio.com');
  assert.equal(dataRequests[0].url.pathname, '/v0/user/Alice_1.json');
  assert.equal(dataRequests[1].url.pathname, '/v0/item/123.json');
  assert.equal(result.sourceId, 'Hacker News');
  assert.equal(result.coverage.label, 'Public/indexed only, never all');
  assert.equal(result.coverage.total, 1);
  assert.equal(result.coverage.denominator, 'endpoint total');
  assert.equal(result.coverage.attempted, 1);
  assert.equal(result.coverage.returned, 1);
  assert.equal(result.items.length, 1);
  const [activity] = result.items;
  assert.equal(activity.type, 'post');
  assert.equal(activity.permalink, 'https://news.ycombinator.com/item?id=123');
  assert.equal(activity.context, 'A public title');
  assert.equal(activity.excerpt, 'Public story text');
  assert.equal(activity.tier, 'B');
  assert.equal(activity.source, 'Hacker News');
  assert.equal(activity.acquisitionClass, 'first-party');
  assert.equal(activity.clue.target.sourceId, 'Hacker News');
  assert.equal(activity.clue.payload.authorMarker, 'Alice_1');
  assert.equal(activity.clue.payload.corroborationUrl, activity.permalink);
  assert.equal(activity.clue.provenance.sourceUrl,
    'https://hacker-news.firebaseio.com/v0/item/123.json');
  assert.equal(activity.clue.provenance.extractionMethod, 'hacker_news_firebase_submitted_item');
  assert.equal(activity.clue.verdictContribution, 'none');
  assert.equal(activity.provenance.acquisitionClass, 'first-party');
  assert.equal('score' in activity, false);
});

function manyItems(respond, submitted = Array.from({ length: 30 }, (_, index) => 1000 - index), robotsBody) {
  const items = [];
  const fetch = createHackerNewsActivityFetcher({
    sites: [site], suppression: () => false, now: () => Date.parse('2026-12-25T00:00:00Z'),
    request: async url => {
      const { pathname } = new URL(url);
      if (pathname === '/robots.txt') return robotsBody ? { ...robots, body: robotsBody } : robots;
      if (pathname.startsWith('/v0/user/')) return accountResponse({ submitted });
      const id = Number(pathname.match(/(\d+)\.json$/)[1]);
      items.push(id);
      return respond(id);
    },
  });
  return { fetch, items };
}

test('returns up to ten recent submissions with decoded text and no further requests', async () => {
  const { fetch, items } = manyItems(id => itemResponse({ id, type: 'comment', title: undefined,
    text: '<p>It&#x27;s &lt;b&gt; &amp; fine' }));
  await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
  const result = await fetch(input);
  assert.equal(result.items.length, 10);
  assert.equal(result.coverage.returned, 10);
  assert.equal(result.coverage.total, 30);
  assert.equal(result.coverage.attempted, 10);
  assert.equal(result.coverage.partial, false);
  assert.deepEqual(items.sort((a, b) => b - a), Array.from({ length: 10 }, (_, index) => 1000 - index));
  assert.equal(result.items[0].excerpt, "It's <b> & fine");
  assert.equal(new Set(result.items.map(item => item.clue.id)).size, 10);
});

test('a failing item stops further requests but keeps verified items; total failure is not empty', async () => {
  const partial = manyItems(id => id === 998 ? { statusCode: 503, contentType: 'text/html', body: '' } : itemResponse({ id }));
  await assert.rejects(partial.fetch(input), { code: 'ROBOTS_READY' });
  const result = await partial.fetch(input);
  assert.equal(result.items.length, 4);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.attempted, 5);
  assert.equal(result.coverage.omitted.fetchFailure, 1);
  assert.equal(result.coverage.total, 30);
  assert.equal(partial.items.length, 5);
  const failed = manyItems(() => { throw new Error('network'); });
  await assert.rejects(failed.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(failed.fetch(input), { code: 'upstream_unavailable' });
});

test('coverage counts omitted items by reason', async () => {
  const { fetch } = manyItems(id => itemResponse({
    id, ...(id === 999 ? { by: 'Other' } : id === 998 ? { deleted: true } :
      id === 997 ? { type: 'poll' } : {}),
  }), [1000, 999, 998, 997, 996]);
  await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
  const result = await fetch(input);
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.coverage.omitted, {
    mismatch: 1, deleted: 1, unsupported: 1, fetchFailure: 0, robotsDisallowed: 0,
  });
  assert.equal(result.coverage.attempted, 5);
});

test('wrong-account, non-public and unsupported items are omitted without expanding the fetch', async () => {
  for (const item of [
    itemResponse({ by: 'Mallory' }),
    itemResponse({ deleted: true }),
    itemResponse({ dead: true }),
    itemResponse({ hidden: true }),
    itemResponse({ private: true }),
    itemResponse({ type: 'poll' }),
    itemResponse({ time: '1798110000' }),
  ]) {
    const { fetch, requests } = fixture({ item });
    await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
    const result = await fetch(input);
    assert.deepEqual(result.items, []);
    assert.equal(result.coverage.returned, 0);
    assert.equal(requests.filter(request => request.url.pathname.startsWith('/v0/item/')).length, 1);
  }

  const wrongAccount = fixture({ account: accountResponse({ id: 'Mallory' }) });
  await assert.rejects(wrongAccount.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(wrongAccount.fetch(input), { code: 'missing_identity' });
  assert.equal(wrongAccount.requests.some(request => request.url.pathname.startsWith('/v0/item/')), false);
});

test('robots refusal, suppression and absent submissions stop before item retrieval', async () => {
  const denied = fixture({ robotsResponse: {
    statusCode: 200, contentType: 'text/plain',
    body: 'User-agent: *\nDisallow: /v0/item/123.json',
  } });
  await assert.rejects(denied.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(denied.fetch(input), { code: 'robots_disallowed' });
  assert.equal(denied.requests.some(request => request.url.pathname.startsWith('/v0/item/')), false);

  const suppressed = fixture({ suppression: () => true });
  await assert.rejects(suppressed.fetch(input), { code: 'suppressed' });
  assert.equal(suppressed.requests.length, 0);

  const suppressedAfterProfile = fixture({ suppression: (() => {
    let checks = 0;
    return () => ++checks === 2;
  })() });
  await assert.rejects(suppressedAfterProfile.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(suppressedAfterProfile.fetch(input), { code: 'suppressed' });
  assert.equal(suppressedAfterProfile.requests.some(request => request.url.pathname.startsWith('/v0/item/')), false);

  const noSubmissions = fixture({ account: accountResponse({ submitted: [] }) });
  await assert.rejects(noSubmissions.fetch(input), { code: 'ROBOTS_READY' });
  const result = await noSubmissions.fetch(input);
  assert.deepEqual(result.items, []);
  assert.equal(noSubmissions.requests.some(request => request.url.pathname.startsWith('/v0/item/')), false);
});

test('capture denylist is checked for both profile and API hosts before network access', async () => {
  const { requests, fetch } = (() => {
    const calls = [];
    const fetch = createHackerNewsActivityFetcher({
      sites: [site],
      isCaptureDeniedHost: hostname => hostname === 'news.ycombinator.com',
      request: async url => { calls.push(url); return robots; },
    });
    return { requests: calls, fetch };
  })();
  await assert.rejects(fetch(input), { code: 'denied_host' });
  assert.deepEqual(requests, []);
});

test('the shared activity route dispatches Hacker News and cannot mutate a probe verdict', async t => {
  const originalGet = https.get;
  const requests = [];
  https.get = (url, options, callback) => {
    const parsed = new URL(url);
    requests.push(parsed);
    const bodies = {
      '/robots.txt': ['text/plain', 'User-agent: *\nAllow: /\n'],
      '/v0/user/Alice_1.json': ['application/json', JSON.stringify({ id: 'Alice_1', submitted: [123] })],
      '/v0/item/123.json': ['application/json', JSON.stringify({
        id: 123, type: 'story', by: 'Alice_1', time: 1798110000, title: 'Public',
      })],
    };
    const [contentType, body] = bodies[parsed.pathname] || [];
    assert.ok(body, `unexpected request path ${parsed.pathname}`);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { 'content-type': contentType };
      response.complete = true;
      callback(response);
      response.emit('data', Buffer.from(body));
      response.emit('end');
    });
    return req;
  };
  t.after(() => { https.get = originalGet; });

  const probe = { ...site, checkMethod: 'body', positiveMsg: '"id":',
    positiveMissingStatus: 'not_found' };
  const verdict = classify(probe, input.username, input.profileUrl, 200, {},
    JSON.stringify({ id: input.username }));
  const verdictBefore = JSON.stringify(verdict);
  const request = () => makeRouteRequest({ ...input, cfToken: 'token' });
  const response = makeRouteResponse();
  await handleDiscourseActivity(request(), response, {
    reserve: () => ({ ok: true, release() {}, refund() {} }),
    verify: async () => true,
  });
  assert.equal(response.statusCode, 200);
  const result = JSON.parse(response.body);
  assert.equal(result.sourceId, 'Hacker News');
  assert.equal(result.items[0].permalink, 'https://news.ycombinator.com/item?id=123');
  assert.deepEqual(requests.map(url => url.pathname),
    ['/robots.txt', '/v0/user/Alice_1.json', '/v0/item/123.json']);
  assert.equal(JSON.stringify(verdict), verdictBefore);
});

test('the staging HTTP gate remains closed until PROBE_STAGING is enabled', async t => {
  const env = {
    PROBE_STAGING: process.env.PROBE_STAGING,
    TURNSTILE_SECRET: process.env.TURNSTILE_SECRET,
    TURNSTILE_HOSTNAMES: process.env.TURNSTILE_HOSTNAMES,
  };
  process.env.PROBE_STAGING = '0';
  process.env.TURNSTILE_SECRET = '';
  process.env.TURNSTILE_HOSTNAMES = '';

  const serverPath = path.resolve(__dirname, '../server.js');
  const originalLoad = Module._load;
  const originalCreateServer = http.createServer;
  const originalHttpsRequest = https.request;
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    delete require.cache[require.resolve('../server')];
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Module._load = function load(request, parent, isMain) {
    if (request === './lib/routes/dork-search' && parent?.filename === serverPath) {
      return { handleDorkSearch() {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  http.createServer = (...args) => {
    server = originalCreateServer(...args);
    return server;
  };
  https.request = () => {
    const request = new EventEmitter();
    request.end = () => queueMicrotask(() => request.emit('error', new Error('test transport unavailable')));
    request.destroy = () => {};
    return request;
  };
  try {
    delete require.cache[require.resolve('../server')];
    require('../server');
  } finally {
    Module._load = originalLoad;
    http.createServer = originalCreateServer;
    https.request = originalHttpsRequest;
  }
  assert.ok(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const url = `http://127.0.0.1:${server.address().port}/api/discourse-activity`;
  const send = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, cfToken: 'token' }) });
  assert.equal((await send()).status, 404);
  process.env.PROBE_STAGING = '1';
  assert.equal((await send()).status, 403);
});

test('activity failures retain internal codes and the per-host hourly cap', async () => {
  await assert.rejects(fixture({ suppression: () => true }).fetch(input), { code: 'suppressed' });
  await assert.rejects(fixture().fetch({ ...input, username: '' }), { code: 'missing_identity' });
  await assert.rejects(fixture().fetch({ ...input, profileUrl: 'https://other.example/user?id=Alice_1' }),
    { code: 'denied_host' });
  const broken = createHackerNewsActivityFetcher({ sites: [site],
    request: async () => { throw new Error('network'); } });
  await assert.rejects(broken(input), { code: 'upstream_unavailable' });

  const capped = fixture();
  await assert.rejects(capped.fetch(input), { code: 'ROBOTS_READY' });
  let rejected = false;
  for (let count = 0; count < HOST_REQUESTS_PER_HOUR; count++) {
    try { await capped.fetch(input); } catch (error) {
      if (error.code === 'ROBOTS_READY') continue;
      if (error.code === 'budget_exhausted') rejected = true;
      else throw error;
      break;
    }
  }
  assert.equal(rejected, true);
  assert.ok(capped.requests.length <= HOST_REQUESTS_PER_HOUR);
});
