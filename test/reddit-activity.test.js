'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  MAX_ITEMS, createRedditActivityFetcher, exactProfileSite, profileIdentity,
  authoredItem, requestPublic,
} = require('../lib/reddit-activity');

const site = {
  name: 'Reddit',
  url: 'https://www.reddit.com/user/{}',
  apiUrl: 'https://www.reddit.com/user/{}/about.json',
};
const input = {
  sourceId: 'Reddit',
  username: 'Alice_1',
  profileUrl: 'https://www.reddit.com/user/Alice_1',
};
const robots = {
  statusCode: 200, contentType: 'text/plain', body: 'User-agent: *\nAllow: /\n',
};
const accountResponse = {
  statusCode: 200, contentType: 'application/json',
  body: JSON.stringify({ kind: 't2', data: { id: 'abc123', name: 'Alice_1' } }),
};
function entry(kind = 't3', overrides = {}) {
  return { kind, data: {
    author: 'Alice_1', author_fullname: 't2_abc123', created_utc: 1798110000,
    permalink: '/r/example/comments/xyz123/public_post/',
    title: 'A public title', selftext: 'Public post text', body: 'Public comment',
    subreddit: 'example', ...overrides,
  } };
}
function listingResponse(children) {
  return { statusCode: 200, contentType: 'application/json',
    body: JSON.stringify({ kind: 'Listing', data: { children } }) };
}
function fixture({ children = [entry()], suppression = () => false,
  robotsResponse = robots, now = () => Date.parse('2026-12-25T00:00:00Z') } = {}) {
  const requests = [];
  const fetch = createRedditActivityFetcher({
    sites: [site], suppression, now,
    request: async (url, options) => {
      const parsed = new URL(url);
      requests.push({ url: parsed, options });
      if (parsed.pathname === '/robots.txt') return robotsResponse;
      if (parsed.pathname.endsWith('/about.json')) return accountResponse;
      if (parsed.pathname.endsWith('/overview.json')) return listingResponse(children);
      throw new Error('Unexpected request');
    },
  });
  return { fetch, requests };
}

test('only the exact catalogued HTTPS Reddit profile authority is accepted', async () => {
  assert.ok(exactProfileSite(input, [site]));
  for (const profileUrl of [
    'https://evil.example/user/Alice_1',
    'http://www.reddit.com/user/Alice_1',
    'https://www.reddit.com:444/user/Alice_1',
    'https://www.reddit.com/user/Alice_1?x=1',
    'https://www.reddit.com/user/Alice_1/',
    'https://www.reddit.com.evil.example/user/Alice_1',
  ]) assert.equal(exactProfileSite({ ...input, profileUrl }, [site]), null);
  assert.equal(exactProfileSite({ ...input, sourceId: 'other' }, [site]), null);
  const alternateHost = { ...site, url: 'https://old.reddit.com/user/{}',
    apiUrl: 'https://old.reddit.com/user/{}/about.json' };
  assert.equal(exactProfileSite({ ...input, profileUrl: 'https://old.reddit.com/user/Alice_1' },
    [alternateHost]), null);
  await assert.rejects(requestPublic('https://127.0.0.1/user/Alice_1/about.json'));
});

test('profile identity and activity require exact username plus verified Reddit account fullname', () => {
  const identity = profileIdentity({ data: { id: 'abc123', name: 'Alice_1' } }, 'alice_1');
  assert.deepEqual(identity, { id: 'abc123', username: 'Alice_1', fullname: 't2_abc123' });
  assert.equal(profileIdentity({ data: { id: 'abc123', name: 'Mallory' } }, 'Alice_1'), null);
  assert.equal(authoredItem(entry('t1', { author_fullname: 't2_other' }), identity), null);
  assert.equal(authoredItem(entry('t1', { author: 'Mallory' }), identity), null);
});

test('uses at most two public data requests and returns bounded first-party, unscored activity', async () => {
  const { fetch, requests } = fixture({ children: [
    entry('t3'),
    entry('t1', { permalink: '/r/example/comments/xyz123/public_post/abc456/' }),
    entry('t1', { author_fullname: 't2_wrong' }),
    entry('t3', { author: 'Mallory' }),
    entry('t3', { over_18: true }),
    entry('t3', { removed_by_category: 'moderator' }),
    entry('t3', { selftext: '[deleted]' }),
  ] });
  await assert.rejects(fetch(input), error => error.code === 'ROBOTS_READY');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/robots.txt');
  const firstRequestOfRetry = requests.length;
  const result = await fetch(input);
  const retryRequests = requests.slice(firstRequestOfRetry);
  assert.equal(retryRequests.length, 2);
  const dataRequests = retryRequests;
  assert.equal(dataRequests.length, 2);
  assert.match(dataRequests[0].url.pathname, /\/about\.json$/);
  assert.match(dataRequests[1].url.pathname, /\/overview\.json$/);
  assert.equal(dataRequests[1].url.searchParams.get('limit'), String(MAX_ITEMS));
  assert.equal(result.coverage.label, 'Public/indexed only, never all');
  assert.equal(result.coverage.total, null);
  assert.equal(result.coverage.denominator, 'unknown');
  assert.equal(result.coverage.inspected, 7);
  assert.equal(result.coverage.returned, 2);
  assert.deepEqual(result.items.map(item => item.type), ['post', 'comment']);
  assert.ok(result.items.every(item => item.tier === 'B' && item.source === site.name &&
    item.acquisitionClass === 'first-party' && item.provenance.tier === 'B'));
  assert.equal(result.items[0].provenance.acquisitionClass, 'first-party');
  assert.equal('score' in result.items[0], false);
  assert.equal(result.items[0].clue.verdictContribution, 'none');
  assert.equal(result.items[0].permalink, 'https://www.reddit.com/r/example/comments/xyz123/public_post/');
  assert.equal(result.items[1].permalink,
    'https://www.reddit.com/r/example/comments/xyz123/public_post/abc456/');
  assert.ok(result.items.every(item => item.excerpt.length <= 280 && item.context.length <= 160));
});

test('caps the returned activity at 25 items and fails closed on robots refusal', async () => {
  const { fetch } = fixture({ children: Array.from({ length: 60 }, (_, index) =>
    entry('t3', { permalink: `/r/example/comments/id${index}/post/` })) });
  await assert.rejects(fetch(input), error => error.code === 'ROBOTS_READY');
  const result = await fetch(input);
  assert.equal(result.items.length, MAX_ITEMS);
  assert.equal(result.coverage.returned, MAX_ITEMS);

  const denied = fixture({ robotsResponse: {
    statusCode: 200, contentType: 'text/plain',
    body: 'User-agent: *\nDisallow: /user/Alice_1/overview.json',
  } });
  await assert.rejects(denied.fetch(input));
  assert.equal(denied.requests.length, 1);
});

test('suppressed profiles and wrong-account responses stop before activity retrieval', async () => {
  const suppressed = fixture({ suppression: () => true });
  await assert.rejects(suppressed.fetch(input));
  assert.equal(suppressed.requests.length, 0);

  const wrongAccount = createRedditActivityFetcher({
    sites: [site],
    request: async url => new URL(url).pathname === '/robots.txt' ? robots : ({
      statusCode: 200, contentType: 'application/json',
      body: JSON.stringify({ data: { id: 'abc123', name: 'SomeoneElse' } }),
    }),
  });
  await assert.rejects(wrongAccount(input), error => error.code === 'ROBOTS_READY');
  await assert.rejects(wrongAccount(input));
});

test('Reddit activity failures retain distinct internal codes', async () => {
  await assert.rejects(fixture({ suppression: () => true }).fetch(input), { code: 'suppressed' });
  await assert.rejects(fixture().fetch({ ...input, username: '' }), { code: 'missing_identity' });
  await assert.rejects(fixture().fetch({ ...input, profileUrl: 'https://other.example/user/Alice_1' }),
    { code: 'denied_host' });
  await assert.rejects(fixture({ robotsResponse: { ...robots, body: 'User-agent: *\nDisallow: /' } }).fetch(input),
    { code: 'robots_disallowed' });
  const broken = createRedditActivityFetcher({ sites: [site], request: async url =>
    new URL(url).pathname === '/robots.txt' ? robots : { statusCode: 200, contentType: 'application/json', body: '{' } });
  await assert.rejects(broken(input), { code: 'ROBOTS_READY' });
  await assert.rejects(broken(input), { code: 'malformed_body' });
  const upstream = createRedditActivityFetcher({ sites: [site], request: async () => { throw new Error('network'); } });
  await assert.rejects(upstream(input), { code: 'upstream_unavailable' });
});

test('Reddit HTML block pages are unavailable, never empty activity', async () => {
  for (const blockedPath of ['about.json', 'overview.json']) {
    const fetch = createRedditActivityFetcher({ sites: [site], request: async url => {
      const pathname = new URL(url).pathname;
      if (pathname === '/robots.txt') return robots;
      if (pathname.endsWith(blockedPath)) {
        return { statusCode: 200, contentType: 'text/html', body: '<html>Request blocked</html>' };
      }
      return accountResponse;
    } });
    await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
    await assert.rejects(fetch(input), { code: 'malformed_body', message: 'Unavailable' });
  }
});

test('rejects off-authority, malformed, and missing public permalinks', () => {
  const identity = profileIdentity({ data: { id: 'abc123', name: 'Alice_1' } }, 'Alice_1');
  for (const permalink of [
    'https://evil.example/r/example/comments/xyz123/post/',
    '//evil.example/r/example/comments/xyz123/post/',
    '/user/Alice_1',
    '/r/example/comments/xyz123/post/?private=1',
  ]) assert.equal(authoredItem(entry('t3', { permalink }), identity), null);
});
