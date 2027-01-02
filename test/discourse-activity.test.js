'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const {
  HOST_REQUESTS_PER_HOUR, createDiscourseActivityFetcher, exactProfileSite,
  profileIdentity, authoredAction, requestPublic,
} = require('../lib/discourse-activity');
const { handleDiscourseActivity } = require('../lib/routes/discourse-activity');
const { classify } = require('../lib/classifier');
const root = path.join(__dirname, '..');
const analystCore = fs.readFileSync(path.join(root, 'client', 'analyst-core.js'), 'utf8');
const captureHonesty = fs.readFileSync(path.join(root, 'lib', 'capture-honesty.js'), 'utf8');
const tracePresentation = fs.readFileSync(path.join(root, 'lib', 'trace-presentation.js'), 'utf8');

function functionSlice(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const open = source.indexOf('{', match.index);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = open; index < source.length; index++) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') quote = character;
    else if (character === '{') depth++;
    else if (character === '}') {
      depth--;
      if (!depth) return source.slice(match.index, index + 1);
    }
  }
  assert.fail(`unterminated function ${name}`);
}

const site = {
  name: 'Discourse Example',
  url: 'https://forum.example.test/u/{}',
  apiUrl: 'https://forum.example.test/u/{}.json',
};
const input = { sourceId: site.name, username: 'Alice', profileUrl: 'https://forum.example.test/u/Alice' };
const allowedRobots = { statusCode: 200, contentType: 'text/plain', body: 'User-agent: *\nAllow: /' };
const profileResponse = user => ({ statusCode: 200, contentType: 'application/json',
  body: JSON.stringify({ user }) });
const actionResponse = actions => ({ statusCode: 200, contentType: 'application/json',
  body: JSON.stringify({ user_actions: actions }) });
const authored = (overrides = {}) => ({
  action_type: 4, acting_user_id: 17, acting_username: 'Alice', user_id: 17, username: 'Alice',
  slug: 'public-topic', topic_id: 31, post_number: 2, created_at: '2026-12-24T11:00:00Z',
  topic_title: 'Public topic', excerpt: 'A public excerpt', ...overrides,
});
function fetcher({ responseFor, suppression = () => false, now = () => Date.parse('2026-12-25T00:00:00Z') }) {
  const requests = [];
  const rawRun = createDiscourseActivityFetcher({
    sites: [site], suppression, now,
    request: async url => {
      requests.push(new URL(url));
      return responseFor(new URL(url));
    },
  });
  const run = async input => {
    try { return await rawRun(input); }
    catch (error) {
      if (error.code !== 'ROBOTS_READY') throw error;
      return rawRun(input);
    }
  };
  return { run, rawRun, requests };
}
function fixture({ actions = [authored()], owner = { id: 17, username: 'Alice' },
  suppression, now, responseFor: customResponse } = {}) {
  if (customResponse) return fetcher({ suppression, now, responseFor: customResponse });
  return fetcher({ suppression, now, responseFor: url => {
    if (url.pathname === '/robots.txt') return allowedRobots;
    if (url.pathname === '/user_actions.json') return actionResponse(actions);
    if (/^\/u\/[^/]+\.json$/.test(url.pathname)) return profileResponse(owner);
    throw new Error('Unexpected request');
  } });
}

test('only exact catalogued HTTPS Discourse profile URLs are accepted', () => {
  assert.ok(exactProfileSite(input, [site]));
  for (const profileUrl of [
    'https://evil.example/u/Alice', 'http://forum.example.test/u/Alice',
    'https://forum.example.test:444/u/Alice', 'https://forum.example.test/u/Alice?x=1',
    'https://forum.example.test/u/Alice#fragment', 'https://127.0.0.1/u/Alice',
  ]) assert.equal(exactProfileSite({ ...input, profileUrl }, [site]), null);
  return assert.rejects(requestPublic('https://127.0.0.1/u/Alice.json'));
});

test('wrong-account profile or action envelope cannot yield authored clues', async () => {
  const wrongProfile = fixture({ owner: { id: 18, username: 'Mallory' } });
  await assert.rejects(wrongProfile.run(input));
  assert.equal(wrongProfile.requests.some(url => url.pathname === '/user_actions.json'), false);

  const wrongActions = fixture({ responseFor: url => {
    if (url.pathname === '/robots.txt') return allowedRobots;
    if (/^\/u\/[^/]+\.json$/.test(url.pathname)) return profileResponse({ id: 17, username: 'Alice' });
    return { statusCode: 200, contentType: 'application/json',
      body: JSON.stringify({ user_actions: [authored({ user_id: 18, username: 'Mallory' })] }) };
  } });
  const result = await wrongActions.run(input);
  assert.equal(result.items.length, 0);
});

test('only explicitly attributed authored actions survive; clues are bounded and non-verdict', async () => {
  const actions = [
    authored(),
    authored({ acting_username: 'Mallory' }),
    authored({ user_id: 18 }),
    authored({ action_type: 7 }),
    authored({ post: { user_id: 17, username: 'Alice', hidden: true } }),
    ...Array.from({ length: 14 }, (_, index) => authored({ topic_id: index + 100, post_number: 1 })),
  ];
  const { run, requests } = fixture({ actions });
  const result = await run(input);
  assert.equal(requests.filter(url => url.pathname === '/user_actions.json').length, 1);
  assert.equal(requests.find(url => url.pathname === '/user_actions.json').searchParams.get('filter'), '4,5');
  assert.equal(result.items.length, 10);
  assert.equal(result.coverage.label, 'Public/indexed only, never all');
  assert.equal(result.coverage.total, null);
  assert.equal(result.coverage.denominator, 'unknown');
  assert.ok(result.items.every(item => item.tier === 'B' &&
    item.clue.kind === 'activity_trace' && item.clue.verdictContribution === 'none'));
  assert.ok(result.items.every(item => item.acquisitionClass === 'first-party' &&
    item.provenance.acquisitionClass === 'first-party'));
  assert.ok(result.items.every(item => item.excerpt.length <= 280 && item.context.length <= 160));
  assert.match(result.items[0].permalink, /^https:\/\/forum\.example\.test\/t\/public-topic\/31\/2$/);
});

test('missing totals are reported honestly, and hidden/deleted/archive and malformed records are omitted', async () => {
  const { run } = fetcher({ responseFor: url => {
    if (url.pathname === '/robots.txt') return allowedRobots;
    if (url.pathname.endsWith('.json')) return profileResponse({ id: 17, username: 'Alice' });
    const body = { user_actions: [
      authored({ archived: true }), authored({ topic: { archived: true } }),
      authored({ topic_id: 0 }), authored({ created_at: 'bad-date' }),
    ] };
    return { statusCode: 200, contentType: 'application/json', body: JSON.stringify(body) };
  } });
  const result = await run(input);
  assert.equal(result.items.length, 0);
  assert.equal(result.coverage.total, null);
  assert.equal(result.coverage.denominator, 'unknown');
});

test('sensitive and suppressed profiles stop before any upstream request', async () => {
  const deniedSite = { ...site, url: 'https://forum.breastcancernow.org/u/{}',
    apiUrl: 'https://forum.breastcancernow.org/u/{}.json' };
  const deniedInput = { ...input, sourceId: deniedSite.name,
    profileUrl: 'https://forum.breastcancernow.org/u/Alice' };
  const denied = createDiscourseActivityFetcher({ sites: [deniedSite], request: async () => {
    throw new Error('must not fetch');
  } });
  await assert.rejects(denied(deniedInput));

  const suppressed = fixture({ suppression: () => true });
  await assert.rejects(suppressed.run(input));
  assert.equal(suppressed.requests.length, 0);
});

test('robots refusal and the per-host hourly cap prevent further fetches', async () => {
  const deniedRobots = fixture({ responseFor: url => url.pathname === '/robots.txt'
    ? { statusCode: 200, contentType: 'text/plain', body: 'User-agent: *\nDisallow: /user_actions.json' }
    : profileResponse({ id: 17, username: 'Alice' }) });
  await assert.rejects(deniedRobots.run(input));
  assert.equal(deniedRobots.requests.length, 1);

  const capped = fixture();
  let rejected = false;
  for (let count = 0; count < HOST_REQUESTS_PER_HOUR; count++) {
    try { await capped.run(input); } catch (_) { rejected = true; break; }
  }
  assert.equal(rejected, true);
  assert.ok(capped.requests.length <= HOST_REQUESTS_PER_HOUR);
});

test('activity failures retain distinct internal codes without changing generic messages', async () => {
  const check = (promise, code) => assert.rejects(promise,
    error => error.code === code && error.message === 'Unavailable');
  await check(fixture({ suppression: () => true }).run(input), 'suppressed');
  await check(fixture().run({ ...input, profileUrl: 'https://other.example/u/Alice' }), 'denied_host');
  await check(fixture().run({ ...input, username: '' }), 'missing_identity');
  await check(fixture({ owner: { id: 17, username: 'other' } }).run(input), 'missing_identity');
  await check(fixture({ responseFor: url => url.pathname === '/robots.txt'
    ? { ...allowedRobots, body: 'User-agent: *\nDisallow: /' } : allowedRobots }).run(input), 'robots_disallowed');
  await check(fixture({ responseFor: url => url.pathname === '/robots.txt' ? allowedRobots
    : { statusCode: 200, contentType: 'application/json', body: '{' } }).run(input), 'malformed_body');
  await check(fixture({ responseFor: () => { throw new Error('network'); } }).run(input), 'upstream_unavailable');
  const capped = fixture();
  await assert.rejects(async () => {
    for (let count = 0; count <= HOST_REQUESTS_PER_HOUR; count++) await capped.run(input);
  }, { code: 'budget_exhausted', message: 'Unavailable' });
});

test('activity failures share one helpful body so suppression cannot be inferred', async () => {
  let expected;
  for (const code of ['suppressed', 'denied_host', 'robots_disallowed', 'missing_identity',
    'malformed_body', 'budget_exhausted', 'upstream_unavailable']) {
    const req = Readable.from([Buffer.from(JSON.stringify({ ...input, cfToken: 'token' }))]);
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = {
      destroyed: false, writableEnded: false,
      once() {}, writeHead(status) { this.statusCode = status; },
      end(body) { this.body = body; this.writableEnded = true; },
    };
    await handleDiscourseActivity(req, res, {
      reserve: () => ({ ok: true, release() {}, refund() {} }),
      verify: async () => true,
      fetchActivity: async () => { const error = new Error('Unavailable'); error.code = code; throw error; },
    });
    assert.equal(res.statusCode, 503);
    expected ||= res.body;
    assert.equal(res.body, expected);
    assert.match(JSON.parse(res.body).error, /does not mean the account has no posts/);
    assert.doesNotMatch(res.body, /suppressed|denied_host|robots_disallowed|missing_identity|malformed_body|budget_exhausted|upstream_unavailable|Alice|forum\.example\.test/);
  }
});

test('cold policy check and subsequent fetch each obey the two-request per-action cap', async () => {
  const { rawRun, requests } = fixture();
  await assert.rejects(rawRun(input), { code: 'ROBOTS_READY' });
  assert.equal(requests.length, 1);
  const previous = requests.length;
  assert.equal((await rawRun(input)).items.length, 1);
  assert.equal(requests.length - previous, 2);
});

test('aux route verifies Turnstile action and emits no-store response', async () => {
  const req = Readable.from([Buffer.from(JSON.stringify({ ...input, cfToken: 'token' }))]);
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = {
    destroyed: false, writableEnded: false, headers: {},
    once(event, callback) { this[`on_${event}`] = callback; },
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body) { this.body = body; this.writableEnded = true; },
  };
  let verifyArgs;
  await handleDiscourseActivity(req, res, {
    reserve: () => ({ ok: true, release() {}, refund() {} }),
    verify: async (...args) => { verifyArgs = args; return true; },
    fetchActivity: async target => ({ handle: target.username, items: [] }),
  });
  assert.equal(verifyArgs[2], 'aux');
  assert.deepEqual(JSON.parse(res.body), { handle: 'Alice', items: [] });
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('profile identity requires the exact username and stable public account id', () => {
  assert.deepEqual(profileIdentity({ user: { id: 17, username: 'Alice' } }, 'alice'),
    { id: 17, username: 'Alice' });
  assert.equal(profileIdentity({ user: { id: 17, username: 'Mallory' } }, 'alice'), null);
  assert.equal(authoredAction(authored({ username: 'Mallory' }), { id: 17, username: 'Alice' }), false);
});

test('browser-local authored clues survive case export sanitisation and reject mismatched pins', async () => {
  const { run } = fixture();
  const fetched = JSON.parse(JSON.stringify(await run(input)));
  const context = vm.createContext({
    URL, exportProfile: () => null, exportEvidence: () => null, exportProvenance: () => null,
  });
  vm.runInContext(captureHonesty + '\n' + tracePresentation + '\n' +
    functionSlice(analystCore, 'captureHonestyFields'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'client', 'util.js'), 'utf8'), context);
  vm.runInContext([
    functionSlice(analystCore, 'safeCaseUrl'),
    functionSlice(analystCore, 'sanitiseAuthoredActivity'),
    functionSlice(analystCore, 'sanitiseFormerUsernameClues'),
    functionSlice(analystCore, 'exportResult'),
  ].join('\n'), context);
  const exported = context.exportResult({
    name: site.name, url: input.profileUrl, sourceId: site.name, username: 'Alice',
    status: 'found', authoredActivity: fetched,
  });
  assert.equal(exported.authoredActivity.items.length, 1);
  assert.equal(exported.authoredActivity.items[0].clue.verdictContribution, 'none');
  assert.equal(exported.authoredActivity.items[0].acquisitionClass, 'first-party');
  const legacy = JSON.parse(JSON.stringify(fetched));
  delete legacy.items[0].acquisitionClass;
  delete legacy.items[0].provenance.acquisitionClass;
  assert.equal(context.sanitiseAuthoredActivity(legacy).items[0].acquisitionClass, 'first-party');
  const reddit = JSON.parse(JSON.stringify(fetched));
  reddit.sourceId = 'Reddit';
  reddit.items[0].clue.target.sourceId = 'Reddit';
  reddit.items[0].clue.provenance.extractionMethod = 'reddit_public_overview';
  assert.equal(context.sanitiseAuthoredActivity(reddit,
    { name: 'Reddit', sourceId: null, username: 'Alice' }).items[0].acquisitionClass, 'first-party');
  fetched.items[0].acquisitionClass = 'indexed';
  assert.equal(context.sanitiseAuthoredActivity(fetched).items.length, 0);
  assert.equal(context.sanitiseAuthoredActivity(fetched, {
    username: 'Mallory', sourceId: site.name,
  }), null);
});

test('authored activity panel remains explicitly user-triggered and separate from verdict UI', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const client = fs.readFileSync(path.join(root, 'script.js'), 'utf8');
  assert.match(html, /clues, not proof of identity, and never change a verdict/);
  assert.match(html, /id="npFetchDiscourseActivity"/);
  assert.match(client, /addEventListener\('click', fetchPinnedDiscourseActivity\)/);
  assert.match(client, /fetch\('\/api\/discourse-activity'/);
  assert.match(client, /Supporting clues only \(Tier B\)\. They do not affect any verdict/);
});

test('authored activity remains outside and cannot mutate replayed verdicts', async () => {
  const source = { ...site, checkMethod: 'message', errorMsg: 'not found',
    expectedStatus: 200, notFoundStatus: 404 };
  const replay = (statusCode, body) => classify(source, 'Alice',
    'https://forum.example.test/u/Alice.json', statusCode, {}, body, 'application/json', false, 200);
  for (const [statusCode, body] of [
    [200, JSON.stringify({ user: { username: 'Alice' } })],
    [404, '{"errors":["not found"]}'], [403, 'Forbidden'], [503, 'Unavailable'],
  ]) {
    const result = replay(statusCode, body);
    const before = JSON.stringify(result);
    const { run } = fixture();
    await run(input);
    assert.equal(JSON.stringify(result), before);
  }
});
