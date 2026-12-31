'use strict';

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const zlib = require('node:zlib');
const test = require('node:test');
const adapter = require('../lib/stackoverflow-activity');
const { createStackOverflowActivityFetcher, exactProfileSite, requestPublic } = adapter;

const site = { name: 'Stack Overflow', url: 'https://stackoverflow.com/users/{}' };
const input = { sourceId: 'Stack Overflow', username: 'Alice',
  profileUrl: 'https://stackoverflow.com/users/Alice' };
const response = body => ({ statusCode: 200, contentType: 'application/json', body: JSON.stringify(body) });
const envelope = (items, extra = {}) => response({ items, has_more: false, quota_remaining: 299,
  ...extra });
const user = { user_id: 123, display_name: 'Alice' };
const post = { post_id: 456, post_type: 'question', owner: { user_id: 123 },
  creation_date: 1798110000, title: 'A &amp; B', body: '<p>Invented text</p>', score: 7 };
const comment = { comment_id: 789, post_id: 456, owner: { user_id: 123 },
  creation_date: 1798110100, body: '<p>Invented comment</p>', score: 2,
  link: 'https://stackoverflow.com/questions/456/example#comment789_456' };

function fixture({ identity = envelope([user]), posts = envelope([post]),
  comments = envelope([comment]),
  robots = { statusCode: 200, contentType: 'text/plain', body: 'User-agent: *\nAllow: /' },
  suppression = () => false, clock = () => Date.parse('2026-12-25T00:00:00Z') } = {}) {
  const requests = [];
  const fetch = createStackOverflowActivityFetcher({ sites: [site], suppression, now: clock,
    request: async (url, options) => {
      const parsed = new URL(url);
      requests.push({ url: parsed, options });
      if (parsed.pathname === '/robots.txt') return robots;
      if (parsed.pathname.endsWith('/posts')) return posts;
      if (parsed.pathname.endsWith('/comments')) return comments;
      return identity;
    } });
  return { fetch, requests };
}

test('accepts only exact catalogue URL or captured numeric profile and never arbitrary hosts', async () => {
  assert.ok(exactProfileSite(input, [site]));
  assert.equal(exactProfileSite({ ...input, profileUrl: 'https://stackoverflow.com/users/123/a-slug' }, [site]).id, 123);
  for (const profileUrl of ['http://stackoverflow.com/users/Alice',
    'https://stackoverflow.com.evil.example/users/Alice', 'https://user@stackoverflow.com/users/Alice',
    'https://stackoverflow.com:444/users/Alice', 'https://stackoverflow.com/users/Alice?q=1',
    'https://stackoverflow.com/users/Bob', 'https://stackoverflow.com/users/123/slug/other',
    'https://stackoverflow.com/users/999999999999999999999']) {
    assert.equal(exactProfileSite({ ...input, profileUrl }, [site]), null);
  }
  assert.equal(exactProfileSite(input, [{ ...site, url: 'https://evil.example/users/{}' }]), null);
  const searchSite = { name: 'StackOverflow', url: 'https://api.stackexchange.com/2.3/users?order=desc&sort=name&inname={}&site=stackoverflow' };
  const searchInput = { ...input, sourceId: 'StackOverflow',
    profileUrl: searchSite.url.replace('{}', 'Alice') };
  assert.ok(exactProfileSite(searchInput, [searchSite]));
  assert.ok(exactProfileSite({ ...searchInput, profileUrl: 'https://stackoverflow.com/users/123/a' }, [searchSite]));
  assert.equal(exactProfileSite({ ...searchInput, profileUrl: `${searchInput.profileUrl}&key=bad` }, [searchSite]), null);
  await assert.rejects(requestPublic('https://127.0.0.1/'));
});

test('unique exact display-name lookup produces attributable first-party clues with bounded coverage', async () => {
  const { fetch, requests } = fixture({ posts: envelope([post, { ...post, post_id: 457, post_type: 'answer' },
    { ...post, post_id: 458, owner: { user_id: 99 } }]) });
  await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
  const result = await fetch(input);
  assert.equal(requests.length, 4);
  assert.equal(requests[1].url.searchParams.get('inname'), 'Alice');
  assert.equal(requests[1].url.searchParams.get('pagesize'), '100');
  assert.equal(requests[2].url.pathname, '/2.3/users/123/posts');
  assert.equal(requests[2].url.searchParams.get('pagesize'), '25');
  assert.ok(requests.every(({ url }) => url.origin === 'https://api.stackexchange.com' &&
    !url.searchParams.has('key') && !url.searchParams.has('access_token')));
  assert.deepEqual(result.coverage, { label: 'Public/indexed only, never all', returned: 3,
    total: null, denominator: 'unknown', usersAttempted: 1, usersMatched: 1,
    scanned: 4, shown: 3, truncated: false });
  assert.equal(result.status, 'ok');
  assert.equal(result.quota.state, 'available');
  assert.equal(result.items[0].permalink, comment.link);
  assert.equal(result.items[0].type, 'comment');
  assert.equal(result.items[0].clue.provenance.extractionMethod, 'stack_exchange_user_comments');
  assert.equal(result.items[1].permalink, 'https://stackoverflow.com/questions/456');
  assert.equal(result.items[2].permalink, 'https://stackoverflow.com/a/457');
  assert.equal(result.items[1].excerpt, 'Invented text');
  assert.equal(result.items[1].score, 7);
  assert.equal(result.items[0].score, 2);
  assert.equal(result.items[0].clue.payload.authorMarker, 'Alice');
  assert.equal(result.items[0].clue.verdictContribution, 'none');
  assert.equal(result.items[1].clue.provenance.sourceUrl, requests[2].url.href);
  assert.equal(result.items[1].clue.provenance.extractionMethod, 'stack_exchange_user_posts');
  assert.equal(result.items[0].acquisitionClass, 'first-party');
});

test('real StackOverflow source keeps its source ID on returned clues', async () => {
  const searchSite = { name: 'StackOverflow', url: 'https://api.stackexchange.com/2.3/users?order=desc&sort=name&inname={}&site=stackoverflow' };
  const searchInput = { ...input, sourceId: 'StackOverflow',
    profileUrl: searchSite.url.replace('{}', 'Alice') };
  const fetch = createStackOverflowActivityFetcher({ sites: [searchSite], suppression: () => false,
    request: async url => new URL(url).pathname === '/robots.txt'
      ? { statusCode: 404, contentType: '', body: '' }
      : new URL(url).pathname.endsWith('/posts') ? envelope([post])
        : new URL(url).pathname.endsWith('/comments') ? envelope([comment]) : envelope([user]) });
  await assert.rejects(fetch(searchInput), { code: 'ROBOTS_READY' });
  const result = await fetch(searchInput);
  assert.equal(result.sourceId, 'StackOverflow');
  assert.ok(result.items.every(item => item.clue.target.sourceId === 'StackOverflow'));
});

test('numeric profile is verified directly; missing, ambiguous or incomplete search is unknown', async () => {
  const direct = fixture();
  await assert.rejects(direct.fetch(input), { code: 'ROBOTS_READY' });
  await direct.fetch({ ...input, profileUrl: 'https://stackoverflow.com/users/123/anything' });
  assert.equal(direct.requests[1].url.pathname, '/2.3/users/123');
  for (const identity of [envelope([]), envelope([user, { ...user, user_id: 124 }]),
    envelope([user], { has_more: true }), envelope([{ ...user, display_name: 'alice' }])]) {
    const f = fixture({ identity });
    await assert.rejects(f.fetch(input), { code: 'ROBOTS_READY' });
    await assert.rejects(f.fetch(input), { code: 'missing_identity' });
    assert.equal(f.requests.length, 2);
  }
  const mismatch = fixture({ identity: envelope([{ ...user, user_id: 124 }]) });
  await assert.rejects(mismatch.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(mismatch.fetch({ ...input, profileUrl: 'https://stackoverflow.com/users/123' }),
    { code: 'missing_identity' });
});

test('backoff and exhausted quota stop requests across actions until permitted', async () => {
  let time = Date.parse('2026-12-25T00:00:00Z');
  const f = fixture({ identity: envelope([user], { backoff: 30 }), clock: () => time });
  await assert.rejects(f.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(f.fetch(input), { code: 'budget_exhausted' });
  assert.equal(f.requests.length, 2);
  await assert.rejects(f.fetch(input), { code: 'budget_exhausted' });
  time += 30000;
  await assert.rejects(f.fetch(input), { code: 'budget_exhausted' });
  assert.equal(f.requests.length, 3);
  const q = fixture({ identity: envelope([user], { quota_remaining: 0 }), clock: () => time });
  await assert.rejects(q.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(q.fetch(input), { code: 'budget_exhausted' });
  await assert.rejects(q.fetch(input), { code: 'budget_exhausted' });
  assert.equal(q.requests.length, 2);
});

test('scans at most one page per type, sorts, caps shown items and reports truncation', async () => {
  const manyPosts = Array.from({ length: 30 }, (_, i) => ({ ...post, post_id: i + 1,
    creation_date: 1798110000 + i }));
  const manyComments = Array.from({ length: 30 }, (_, i) => ({ ...comment, comment_id: i + 1000,
    creation_date: 1798120000 + i, link: `https://stackoverflow.com/questions/456/example#comment${i + 1000}_456` }));
  const f = fixture({ posts: envelope(manyPosts, { has_more: true }),
    comments: envelope(manyComments) });
  await assert.rejects(f.fetch(input), { code: 'ROBOTS_READY' });
  const result = await f.fetch(input);
  assert.equal(result.coverage.scanned, 50);
  assert.equal(result.coverage.shown, 25);
  assert.equal(result.coverage.truncated, true);
  assert.equal(result.items.length, 25);
  assert.ok(result.items.every(item => item.type === 'comment'));
  assert.ok(result.items[0].timestamp > result.items[24].timestamp);
  assert.equal(f.requests.length, 4);
});

test('compressed API responses are decoded with a strict expanded byte limit', async t => {
  const data = Buffer.from('{"items":[]}');
  t.mock.method(https, 'get', (url, options, callback) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = Readable.from([zlib.gzipSync(data)]);
      response.complete = true;
      response.statusCode = 200;
      response.headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
      callback(response);
    };
    request.destroy = () => {};
    return request;
  });
  assert.equal((await requestPublic('https://api.stackexchange.com/2.3/users')).body, data.toString());
  await assert.rejects(requestPublic('https://api.stackexchange.com/2.3/users', { maxBytes: 8 }));
});

test('suppression, robots, malformed responses and hostile posts fail closed', async () => {
  const s = fixture({ suppression: () => true });
  await assert.rejects(s.fetch(input), { code: 'suppressed' });
  assert.equal(s.requests.length, 0);
  const denied = fixture({ robots: { statusCode: 200, contentType: 'text/plain',
    body: 'User-agent: *\nDisallow: /2.3/' } });
  await assert.rejects(denied.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(denied.fetch(input), { code: 'robots_disallowed' });
  const malformed = fixture({ identity: response({ items: [user] }) });
  await assert.rejects(malformed.fetch(input), { code: 'ROBOTS_READY' });
  await assert.rejects(malformed.fetch(input), { code: 'malformed_body' });
  const omitted = fixture({ comments: envelope([{ ...comment, link: 'https://evil.example/' }]), posts: envelope([
    { ...post, owner: { user_id: 999 } }, { ...post, post_id: -1 },
    { ...post, post_type: 'comment' }, { ...post, hidden: true },
  ]) });
  await assert.rejects(omitted.fetch(input), { code: 'ROBOTS_READY' });
  assert.deepEqual((await omitted.fetch(input)).items, []);
});

test('shared route dispatches Stack Overflow and hides unknown/backoff failures', async () => {
  const original = adapter.fetchStackOverflowActivity;
  let seen;
  adapter.fetchStackOverflowActivity = async data => { seen = data; throw Object.assign(new Error(), { code: 'budget_exhausted' }); };
  const routePath = require.resolve('../lib/routes/discourse-activity');
  delete require.cache[routePath];
  const { handleDiscourseActivity } = require(routePath);
  adapter.fetchStackOverflowActivity = original;
  delete require.cache[routePath];
  const req = Readable.from([Buffer.from(JSON.stringify({ ...input, cfToken: 'token' }))]);
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = { once() {}, writeHead(status) { this.statusCode = status; },
    end(body) { this.body = body; this.writableEnded = true; } };
  await handleDiscourseActivity(req, res, {
    reserve: () => ({ ok: true, release() {}, refund() {} }), verify: async () => true,
  });
  assert.deepEqual(seen, input);
  assert.equal(res.statusCode, 200);
  const unknown = JSON.parse(res.body);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.coverage.denominator, 'unknown');
  assert.equal(unknown.coverage.usersMatched, null);
  assert.equal(unknown.quota.state, 'unknown');
});
