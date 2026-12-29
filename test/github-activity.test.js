'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {
  MAX_EVENTS, MAX_ITEMS, HOST_REQUESTS_PER_HOUR, createGithubActivityFetcher, exactProfileSite,
  profileIdentity, exactActor, authoredEvent, requestPublic,
} = require('../lib/github-activity');

const site = {
  name: 'GitHub',
  url: 'https://github.com/{}',
  apiUrl: 'https://api.github.com/users/{}',
};
const input = {
  sourceId: 'GitHub',
  username: 'Alice',
  profileUrl: 'https://github.com/Alice',
};
const identity = { id: 17, login: 'Alice' };
const robots = {
  statusCode: 200, contentType: 'text/plain', body: 'User-agent: *\nAllow: /\n',
};
const profileResponse = {
  statusCode: 200, contentType: 'application/json',
  body: JSON.stringify({ id: 17, login: 'Alice', type: 'User' }),
};

function event(type = 'IssuesEvent', overrides = {}) {
  const issue = { user: { id: 17, login: 'Alice' },
    html_url: 'https://github.com/alice/project/issues/12', title: 'Public issue', body: 'Public text' };
  return {
    public: true, type, actor: { id: 17, login: 'Alice' },
    created_at: '2026-12-24T11:00:00Z',
    payload: { action: 'opened', issue }, ...overrides,
  };
}

function jsonResponse(body) {
  return { statusCode: 200, contentType: 'application/json', body: JSON.stringify(body) };
}

function fixture({ events = [event()], suppression = () => false,
  robotsResponse = robots, now = () => Date.parse('2026-12-25T00:00:00Z') } = {}) {
  const requests = [];
  const fetch = createGithubActivityFetcher({
    sites: [site], suppression, now,
    request: async (url, options) => {
      const parsed = new URL(url);
      requests.push({ url: parsed, options });
      if (parsed.pathname === '/robots.txt') return robotsResponse;
      if (parsed.pathname === '/users/Alice') return profileResponse;
      if (parsed.pathname === '/users/Alice/events/public') return jsonResponse(events);
      throw new Error('Unexpected request');
    },
  });
  return { fetch, requests };
}

test('only the exact catalogued HTTPS GitHub profile and API identity are accepted', async () => {
  assert.ok(exactProfileSite(input, [site]));
  for (const profileUrl of [
    'https://evil.example/Alice', 'http://github.com/Alice',
    'https://github.com:444/Alice', 'https://github.com/Alice?x=1',
    'https://github.com/Alice/', 'https://github.com.evil.example/Alice',
  ]) assert.equal(exactProfileSite({ ...input, profileUrl }, [site]), null);
  assert.equal(exactProfileSite({ ...input, sourceId: 'other' }, [site]), null);
  assert.equal(exactProfileSite({ ...input }, [{ ...site, apiUrl: 'https://attacker.example/users/{}' }]), null);
  assert.equal(exactProfileSite({ ...input }, [{ ...site, url: 'https://old.github.com/{}' }]), null);
  await assert.rejects(requestPublic('https://127.0.0.1/users/Alice'));
});

test('denied profile or API host prevents any requests', async () => {
  const filename = path.resolve(__dirname, '../lib/github-activity.js');
  const source = fs.readFileSync(filename, 'utf8');
  const moduleRequire = createRequire(filename);
  for (const deniedHost of ['github.com', 'api.github.com']) {
    const module = { exports: {} };
    const localRequire = name => name === './privacy-hosts'
      ? { isProfileCaptureDeniedHost: host => host === deniedHost }
      : moduleRequire(name);
    vm.runInThisContext(`(function (require, module, exports) { ${source}\n})`, { filename })(
      localRequire, module, module.exports);
    let requests = 0;
    const fetch = module.exports.createGithubActivityFetcher({ sites: [site], request: async () => {
      requests++;
      throw new Error('must not fetch');
    } });
    await assert.rejects(fetch(input), { code: 'denied_host' });
    assert.equal(requests, 0);
  }
});

test('stable account id and login must both match on every event actor and content author', () => {
  assert.deepEqual(profileIdentity({ id: 17, login: 'Alice', type: 'User' }, 'alice'), identity);
  for (const wrong of [
    { id: 17, login: 'Mallory', type: 'User' },
    { id: 17, login: 'Alice', type: 'Organization' },
  ]) assert.equal(profileIdentity(wrong, 'Alice'), null);
  assert.equal(exactActor({ id: 18, login: 'Alice' }, identity), false);
  assert.equal(exactActor({ id: 17, login: 'Mallory' }, identity), false);
  assert.equal(authoredEvent(event('IssuesEvent', { actor: { id: 18, login: 'Alice' } }), identity), null);
  assert.equal(authoredEvent(event('IssuesEvent', {
    payload: { action: 'opened', issue: { user: { id: 18, login: 'Alice' },
      html_url: 'https://github.com/alice/project/issues/12' } },
  }), identity), null);
});

test('only supported, explicitly public authored events produce bounded first-party unscored items', async () => {
  const comment = event('IssueCommentEvent', {
    payload: { action: 'created',
      issue: { title: 'Discussion' },
      comment: { user: { id: 17, login: 'Alice' }, html_url:
        'https://github.com/alice/project/issues/12#issuecomment-34', body: 'A public comment' } },
  });
  const events = [
    event(),
    comment,
    event('PushEvent'),
    event('IssuesEvent', { public: false }),
    event('IssuesEvent', { payload: { action: 'closed',
      issue: { user: { id: 17, login: 'Alice' }, html_url: 'https://github.com/a/b/issues/1' } } }),
    event('IssuesEvent', { payload: { action: 'opened',
      issue: { user: { id: 17, login: 'Alice' }, html_url: 'https://evil.example/a/b/issues/1' } } }),
  ];
  const { fetch, requests } = fixture({ events });
  await assert.rejects(fetch(input), error => error.code === 'ROBOTS_READY');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/robots.txt');
  const start = requests.length;
  const result = await fetch(input);
  const actionRequests = requests.slice(start);
  assert.equal(actionRequests.length, 2);
  assert.match(actionRequests[0].url.pathname, /^\/users\/Alice$/);
  assert.equal(actionRequests[1].url.searchParams.get('per_page'), String(MAX_EVENTS));
  assert.equal(result.coverage.label, 'Public/indexed only, never all');
  assert.equal(result.coverage.returned, 2);
  assert.equal(result.coverage.total, null);
  assert.equal(result.coverage.denominator, 'unknown');
  assert.deepEqual(result.items.map(item => item.type), ['issue', 'issue_comment']);
  assert.equal(result.items[0].permalink, 'https://github.com/alice/project/issues/12');
  assert.equal(result.items[1].permalink, 'https://github.com/alice/project/issues/12#issuecomment-34');
  assert.ok(result.items.every(item => item.tier === 'B' && item.source === site.name &&
    item.acquisitionClass === 'first-party' && item.provenance.tier === 'B' &&
    item.clue.verdictContribution === 'none' && item.provenance.coverage.returned === 2));
  assert.ok(result.items.every(item => item.clue.provenance.sourceUrl === actionRequests[1].url.href));
  assert.equal('score' in result.items[0], false);
});

test('caps results and fails closed on robots refusal, malformed feed, suppression, or wrong identity', async () => {
  const { fetch, requests } = fixture({ events: Array.from({ length: 60 }, (_, index) =>
    event('IssuesEvent', { payload: { action: 'opened', issue: { user: { ...identity },
      html_url: `https://github.com/a/b/issues/${index + 1}` } } })) });
  await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
  const result = await fetch(input);
  assert.equal(requests.at(-1).url.searchParams.get('per_page'), '100');
  assert.equal(result.coverage.returned, 25);
  assert.equal(result.items.length, MAX_ITEMS);
  assert.ok(result.items.every(item => item.provenance.coverage.returned === 25));

  const denied = fixture({ robotsResponse: {
    statusCode: 200, contentType: 'text/plain',
    body: 'User-agent: *\nDisallow: /users/Alice/events/public',
  } });
  await assert.rejects(denied.fetch(input), { code: 'robots_disallowed' });
  assert.equal(denied.requests.length, 1);

  const suppressed = fixture({ suppression: () => true });
  await assert.rejects(suppressed.fetch(input), { code: 'suppressed' });
  assert.equal(suppressed.requests.length, 0);

  const malformed = createGithubActivityFetcher({ sites: [site], request: async url =>
    new URL(url).pathname === '/robots.txt' ? robots : { ...profileResponse, body: '{' } });
  await assert.rejects(malformed(input), { code: 'ROBOTS_READY' });
  await assert.rejects(malformed(input), { code: 'malformed_body' });
});

test('an empty public events page is a successful lookup with zero returned', async () => {
  const { fetch } = fixture({ events: [] });
  await assert.rejects(fetch(input), { code: 'ROBOTS_READY' });
  const result = await fetch(input);
  assert.deepEqual(result.items, []);
  assert.equal(result.coverage.returned, 0);
  assert.equal(result.coverage.inspected, 0);
  assert.equal(result.coverage.total, null);
});

test('invalid pins, identity mismatches, and upstream errors remain unavailable', async () => {
  const { fetch } = fixture();
  await assert.rejects(fetch({ ...input, username: '' }), { code: 'missing_identity' });
  await assert.rejects(fetch({ ...input, profileUrl: 'https://other.example/Alice' }), { code: 'denied_host' });

  const wrongAccount = createGithubActivityFetcher({ sites: [site], request: async url =>
    new URL(url).pathname === '/robots.txt' ? robots : jsonResponse({ id: 18, login: 'Mallory', type: 'User' }) });
  await assert.rejects(wrongAccount(input), { code: 'ROBOTS_READY' });
  await assert.rejects(wrongAccount(input), { code: 'missing_identity' });

  const upstream = createGithubActivityFetcher({ sites: [site],
    request: async () => { throw new Error('network'); } });
  await assert.rejects(upstream(input), { code: 'upstream_unavailable' });
});

test('the per-host hourly request cap includes robots and every API request', async () => {
  const { fetch, requests } = fixture({ events: [] });
  let exhausted = false;
  for (let count = 0; count <= HOST_REQUESTS_PER_HOUR; count++) {
    try { await fetch(input); }
    catch (error) {
      if (error.code === 'ROBOTS_READY') continue;
      exhausted = error.code === 'budget_exhausted';
      break;
    }
  }
  assert.equal(exhausted, true);
  assert.ok(requests.length <= HOST_REQUESTS_PER_HOUR);
});

test('authored event parser rejects malformed, private, mismatched and off-site activity links', () => {
  for (const value of [
    event('IssuesEvent', { public: false }),
    event('IssuesEvent', { created_at: 'not a date' }),
    event('IssuesEvent', { payload: { action: 'opened',
      issue: { user: { ...identity }, html_url: 'https://github.com.evil.example/a/b/issues/1' } } }),
    event('IssuesEvent', { payload: { action: 'opened',
      issue: { user: { ...identity }, html_url: 'https://github.com/a/b/issues/1?private=1' } } }),
  ]) assert.equal(authoredEvent(value, identity), null);
});

test('trimmed public event payloads still yield pull requests, reviews and review comments', () => {
  const pull = { id: 7, number: 42, url: 'https://api.github.com/repos/a/b/pulls/42', base: {}, head: {} };
  const opened = authoredEvent(event('PullRequestEvent', { payload: { action: 'opened', pull_request: pull } }), identity);
  assert.equal(opened.permalink, 'https://github.com/a/b/pull/42');
  assert.match(opened.context, /pull request #42 in a\/b/);
  const review = { user: { ...identity }, body: 'Looks good',
    html_url: 'https://github.com/a/b/pull/42#pullrequestreview-2' };
  const reviewed = value => authoredEvent(event('PullRequestReviewEvent',
    { payload: { action: 'created', pull_request: pull, review: { ...review, ...value } } }), identity);
  assert.match(reviewed({}).context, /Review of pull request #42 in a\/b/);
  assert.equal(reviewed({ minimized: { reason: 'spam' } }), null);
  assert.equal(reviewed({ user: { ...identity, id: 999 } }), null);
  for (const bad of [
    { ...pull, url: 'https://api.github.com.evil.example/repos/a/b/pulls/42' },
    { ...pull, url: 'https://api.github.com/repos/a/b/pulls/42?x=1' },
    { ...pull, url: undefined },
    { ...pull, user: { ...identity, id: 999 } },
    { ...pull, user: null },
  ]) assert.equal(authoredEvent(event('PullRequestEvent', { payload: { action: 'opened', pull_request: bad } }), identity), null);
});

test('explicit hidden, deleted, private, or nonpublic flags exclude events and authored records', () => {
  for (const [field, value] of [['hidden', true], ['deleted', true], ['private', true], ['public', false]]) {
    assert.equal(authoredEvent(event('IssuesEvent', { [field]: value }), identity), null);
    const item = event();
    item.payload.issue[field] = value;
    assert.equal(authoredEvent(item, identity), null);
  }
});

test('each supported event uses its first-party content permalink and verified author', () => {
  const examples = [
    ['IssuesEvent', 'opened', 'issue', 'https://github.com/a/b/issues/1'],
    ['IssueCommentEvent', 'created', 'comment', 'https://github.com/a/b/issues/1#issuecomment-2'],
    ['IssueCommentEvent', 'created', 'comment', 'https://github.com/a/b/pull/1#issuecomment-2'],
    ['PullRequestEvent', 'opened', 'pull_request', 'https://github.com/a/b/pull/1'],
    ['PullRequestReviewEvent', 'submitted', 'review', 'https://github.com/a/b/pull/1#pullrequestreview-2'],
    ['PullRequestReviewCommentEvent', 'created', 'comment', 'https://github.com/a/b/pull/1#discussion_r2'],
    ['CommitCommentEvent', 'created', 'comment', 'https://github.com/a/b/commit/abcdef012345#commitcomment-2'],
  ];
  for (const [type, action, field, permalink] of examples) {
    const record = { user: { ...identity }, html_url: permalink, body: 'public' };
    const item = event(type, { payload: { action, [field]: record } });
    assert.equal(authoredEvent(item, identity)?.permalink, permalink);
    record.user.id = 18;
    assert.equal(authoredEvent(item, identity), null);
    record.user.id = 17;
    record.html_url = permalink.replace('github.com/', 'github.com.evil.example/');
    assert.equal(authoredEvent(item, identity), null);
    record.html_url = permalink.replace('https://github.com/', 'https://user@github.com/');
    assert.equal(authoredEvent(item, identity), null);
  }
});

test('activity route dispatches GitHub pins to its adapter and continues once after caching the robots policy', async () => {
  const filename = path.resolve(__dirname, '../lib/routes/discourse-activity.js');
  const source = fs.readFileSync(filename, 'utf8');
  const moduleRequire = createRequire(filename);
  const calls = [];
  const adapters = {
    '../github-activity': { fetchGithubActivity: async (target, options) => {
      calls.push({ target, options });
      if ([2, 4, 5].includes(calls.length)) throw Object.assign(new Error('retry'), { code: 'ROBOTS_READY' });
      return { sourceId: target.sourceId };
    } },
    '../discourse-activity': { fetchDiscourseActivity: () => { throw new Error('wrong adapter'); } },
    '../reddit-activity': { fetchRedditActivity: () => { throw new Error('wrong adapter'); } },
    '../hackernews-activity': { fetchHackerNewsActivity: () => { throw new Error('wrong adapter'); } },
    '../request': { getClientIp: () => '127.0.0.1', readBody: async req => JSON.stringify(req.body) },
  };
  const localRequire = name => adapters[name] || moduleRequire(name);
  const module = { exports: {} };
  vm.runInThisContext(`(function (require, module, exports) { ${source}\n})`, { filename })(
    localRequire, module, module.exports);
  const options = {
    reserve: () => ({ ok: true, release() {}, refund() {} }),
    verify: async () => true,
  };
  // The second request caches the policy, then succeeds; the third never gets past the policy step.
  for (const [expected, totalCalls] of [[200, 1], [200, 3], [409, 5]]) {
    const req = { body: { ...input, cfToken: 'token' } };
    const res = {
      once() {},
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.body = JSON.parse(body); },
    };
    await module.exports.handleDiscourseActivity(req, res, options);
    assert.equal(res.status, expected);
    assert.equal(calls.length, totalCalls);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.deepEqual(calls.at(-1).target, input);
    assert.ok(calls.at(-1).options.signal instanceof AbortSignal);
  }
});
