'use strict';

const previousNodeEnv = process.env.NODE_ENV;
const previousStaging = process.env.PROBE_STAGING;
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const test = require('node:test');
test.after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousStaging === undefined) delete process.env.PROBE_STAGING;
  else process.env.PROBE_STAGING = previousStaging;
});
const vm = require('node:vm');

const hash = '84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee';
const { lookupGravatar } = require('../lib/gravatar');
const { buildEmailPivots } = require('../lib/intel-probes');
process.env.PROBE_STAGING = '1';
process.env.STAGING_PROBE_KEY = 'a'.repeat(64);
let dispatch;
const original = http.createServer;
http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
try { require('../server'); } finally { http.createServer = original; }

function request(body, url = '/api/gravatar/profile', ip = 'gravatar-fixture') {
  const req = Readable.from([Buffer.from(body)]);
  Object.assign(req, { method: 'POST', url, headers: {}, socket: { remoteAddress: ip } });
  const res = new EventEmitter();
  res.headers = {};
  res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  };
  res.end = data => { res.body = data; res.writableEnded = true; res.emit('finish'); };
  const finished = once(res, 'finish');
  dispatch(req, res);
  return finished.then(() => res);
}

function mockUpstream(t, fixtures) {
  const calls = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    calls.push(url.href);
    assert.equal(options.agent, false);
    assert.equal(typeof options.lookup, 'function');
    const req = new EventEmitter();
    req.destroy = () => {};
    const fixture = fixtures.shift();
    assert.ok(fixture, 'unexpected upstream request');
    queueMicrotask(() => {
      if (fixture.error) return req.emit('error', new Error(fixture.error));
      const res = new EventEmitter();
      res.statusCode = fixture.status;
      res.headers = { 'content-type': fixture.type || 'application/json', location: fixture.location };
      res.resume = () => {};
      res.destroy = () => {};
      callback(res);
      if (fixture.body !== undefined) res.emit('data', Buffer.from(fixture.body));
      res.emit('end');
    });
    return req;
  });
  return calls;
}

function client(secure = true, response = { state: 'no_public_result', provenance: {} }) {
  const elements = {};
  for (const id of ['gravatarForm', 'gravatarEmail', 'gravatarSubmit', 'gravatarClear', 'gravatarResult']) {
    elements[id] = {
      value: '', textContent: '', disabled: false, children: [], events: {},
      addEventListener(name, fn) { this.events[name] = fn; },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; this.textContent = ''; },
    };
  }
  const document = {
    getElementById: id => elements[id],
    createElement: () => ({ textContent: '' }),
    addEventListener: (_name, fn) => fn(),
  };
  const calls = [];
  const source = fs.readFileSync(require.resolve('../script.js'), 'utf8');
  const panel = source.slice(source.indexOf("document.addEventListener('DOMContentLoaded', () => {"),
    source.indexOf("document.addEventListener('DOMContentLoaded', async () => {"));
  const context = {
    document, window: { isSecureContext: secure, crypto: secure ? webcrypto : undefined },
    URL, TextEncoder, Uint8Array, AbortController,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => response };
    },
  };
  vm.runInNewContext(panel, context);
  return { elements, calls, context };
}

test('browser normalizes and hashes locally, clears the input, and supports Clear', async () => {
  const { elements, calls } = client();
  elements.gravatarEmail.value = 'MyEmailAddress@example.com ';
  await elements.gravatarForm.events.submit({ preventDefault() {} });
  assert.equal(elements.gravatarEmail.value, '');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/gravatar/profile');
  assert.deepEqual(JSON.parse(calls[0].options.body), { hash });
  assert.ok(!JSON.stringify(calls).includes('MyEmailAddress'));
  elements.gravatarClear.events.click();
  assert.equal(elements.gravatarEmail.value, '');
  assert.equal(elements.gravatarResult.children.length, 0);
});

test('browser refuses invalid input and disables without WebCrypto', async () => {
  for (const value of ['invalid', 'a@@example.com', 'a b@example.com', `${'a'.repeat(250)}@example.com`]) {
    const { elements, calls } = client();
    elements.gravatarEmail.value = value;
    await elements.gravatarForm.events.submit({ preventDefault() {} });
    assert.equal(calls.length, 0);
  }
  const { elements, calls } = client(false);
  assert.equal(elements.gravatarSubmit.disabled, true);
  await elements.gravatarForm.events.submit({ preventDefault() {} });
  assert.equal(calls.length, 0);
});

test('combined Gravatar lookup sends only the hash and reports association outcomes', async () => {
  for (const [response, expected, completed] of [
    [{ state: 'profile_found', profile: { display_name: 'Synthetic', location: 'Example' }, provenance: {} }, 'found', true],
    [{ state: 'avatar_only', provenance: {} }, 'found', true],
    [{ state: 'no_public_result', provenance: {} }, 'unknown', true],
    [{ state: 'unavailable', provenance: { profileStatus: 429 } }, 'blocked', false],
    [{ state: 'malformed', provenance: {} }, 'unknown', false],
  ]) {
    const { elements, calls, context } = client(true, response);
    const outcomes = [];
    await context.startEmailGravatarLookup('MyEmailAddress@example.com ', (...args) => outcomes.push(args));
    assert.deepEqual(outcomes, [[expected, completed]]);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].options.body), { hash });
    assert.doesNotMatch(JSON.stringify(calls), /MyEmailAddress/);
    assert.equal(elements.gravatarEmail.value, '');
    assert.match(elements.gravatarResult.children[0].textContent,
      expected === 'found' ? /public Gravatar (profile|avatar) was found/
        : expected === 'unknown' && completed ? /does not prove there is no account/ : /unavailable|inconclusive|blocked|rate limited/);
  }
});

test('route rejects non-hash input, extra fields, duplicate keys and queries without upstream traffic', async t => {
  const calls = mockUpstream(t, []);
  for (const body of [
    '{"email":"person@example.com"}', JSON.stringify({ hash, email: 'person@example.com' }),
    JSON.stringify({ hash: hash.toUpperCase() }), '{"hash":"abc"}',
    JSON.stringify({ hash: 'z'.repeat(64) }), `{"hash":"person@example.com","hash":"${hash}"}`,
  ]) {
    const res = await request(body);
    assert.equal(res.statusCode, 400);
    assert.equal(res.headers['cache-control'], 'no-store');
  }
  assert.equal((await request(JSON.stringify({ hash }), '/api/gravatar/profile?hash=ignored')).statusCode, 400);
  assert.equal(calls.length, 0);
  assert.ok(buildEmailPivots('person@example.com').every(item => item.name !== 'Gravatar'));
  assert.doesNotMatch(fs.readFileSync(require.resolve('../lib/intel-probes'), 'utf8'), /probeGravatar/);
});

test('profile allowlist strips hidden, sensitive, invalid, duplicated and authenticated fields', async t => {
  const profile = {
    hash, display_name: `\u0000${'x'.repeat(150)}`, description: 'd'.repeat(600),
    profile_url: 'https://gravatar.com/person', contact_info: ['person@example.com'], payments: ['ignored'],
    verified_accounts: [
      { service_label: 'Public', url: 'https://example.com/profile' },
      { service_label: 'Duplicate', url: 'https://example.com/profile' },
      { is_hidden: true, url: 'https://example.com/hidden' },
      { url: 'https://forum.breastcancernow.org/person' },
      { url: 'https://www.sextfun.com/person' },
      { url: 'http://example.com/insecure' }, { url: 'https://127.0.0.1/' },
      { url: '******example.com/' },
    ],
  };
  const calls = mockUpstream(t, [
    { status: 200, body: JSON.stringify(profile) }, { status: 200, type: 'image/png', body: 'image-fixture' },
  ]);
  const res = await request(JSON.stringify({ hash }), '/api/gravatar/profile', 'profile-fixture');
  const result = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(result.state, 'profile_found');
  assert.equal(result.verdictContribution, 'none');
  assert.equal(result.profile.display_name.length, 120);
  assert.equal(result.profile.description.length, 500);
  assert.deepEqual(result.profile.verified_accounts, [{ service_label: 'Public', url: 'https://example.com/profile' }]);
  assert.ok(result.avatar.startsWith('data:image/png;base64,'));
  assert.ok(!res.body.includes(hash));
  assert.ok(!res.body.includes('person@example.com'));
  assert.ok(!('payments' in result.profile));
  assert.ok(!('score' in result) && !('confidence' in result));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith('https://api.gravatar.com/'));
  assert.ok(calls[1].startsWith('https://gravatar.com/'));
});

test('404 combinations distinguish avatar-only and no public result', async t => {
  const calls = mockUpstream(t, [
    { status: 404 }, { status: 200, type: 'image/png', body: 'avatar' },
    { status: 404 }, { status: 404 },
  ]);
  const first = await lookupGravatar(hash, new AbortController().signal);
  const second = await lookupGravatar(hash, new AbortController().signal);
  assert.equal(first.state, 'avatar_only');
  assert.equal(second.state, 'no_public_result');
  assert.equal(calls.length, 4);
});

test('upstream failures remain unavailable and successful profiles survive avatar failure', async t => {
  const calls = mockUpstream(t, [
    { status: 429 }, { status: 500 }, { error: 'timeout' },
    { status: 302, location: 'https://evil.example/redirect' },
    { status: 200, type: 'text/html', body: '{}' },
    { status: 200, body: 'x'.repeat(256 * 1024 + 1) },
    { status: 404 }, { status: 500 },
    { status: 200, body: '{"profile_url":"https://gravatar.com/synthetic"}' }, { status: 500 },
  ]);
  for (let i = 0; i < 7; i++) {
    const result = await lookupGravatar(hash, new AbortController().signal);
    assert.equal(result.state, 'unavailable');
  }
  const profile = await lookupGravatar(hash, new AbortController().signal);
  assert.equal(profile.state, 'profile_found');
  assert.equal(profile.avatarState, 'unavailable');
  assert.equal(calls.length, 10);
});

test('malformed public profile bodies cannot become positive associations', async t => {
  const calls = mockUpstream(t, [
    { status: 200, body: '{}' },
    { status: 200, body: '{"hash":"wrong","profile_url":"https://gravatar.com/synthetic"}' },
    { status: 200, body: '{"display_name":"Synthetic"}' },
    { status: 200, body: '{invalid' },
  ]);
  for (let i = 0; i < 4; i++) {
    const result = await lookupGravatar(hash, new AbortController().signal);
    assert.equal(result.state, 'unavailable');
    assert.equal(result.verdictContribution, 'none');
  }
  assert.equal(calls.length, 4);
});

test('avatar failures and guarded redirects never produce a false no-result', async t => {
  const calls = mockUpstream(t, [
    { status: 404 }, { status: 200, type: 'text/html', body: 'bad' },
    { status: 404 }, { status: 200, type: 'image/png', body: 'x'.repeat(512 * 1024 + 1) },
    { status: 302, location: 'https://api.gravatar.com/redirected' }, { status: 404 },
  ]);
  for (let i = 0; i < 3; i++) {
    const result = await lookupGravatar(hash, new AbortController().signal);
    assert.equal(result.state, 'unavailable');
  }
  assert.equal(calls.length, 6);
});

test('application error logging and panel persistence exclude the address and hash', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  mockUpstream(t, [{ status: 500 }]);
  const res = await request(JSON.stringify({ hash }), '/api/gravatar/profile', 'logging-fixture');
  assert.equal(JSON.parse(res.body).state, 'unavailable');
  await request(JSON.stringify({ hash, email: 'person@example.com' }), '/api/gravatar/profile', 'logging-fixture');
  assert.ok(logs.length);
  assert.ok(!logs.join('\n').includes(hash));
  assert.ok(!logs.join('\n').includes('person@example.com'));
  const source = fs.readFileSync(require.resolve('../script.js'), 'utf8');
  const panel = source.slice(source.indexOf("document.addEventListener('DOMContentLoaded', () => {"),
    source.indexOf("document.addEventListener('DOMContentLoaded', async () => {"));
  assert.doesNotMatch(panel, /localStorage|sessionStorage|indexedDB|document\.cookie|pin|export/i);
  const backend = fs.readFileSync(require.resolve('../lib/gravatar'), 'utf8');
  assert.doesNotMatch(backend, /writeFile|appendFile|console\.|\.query\(/);
});
