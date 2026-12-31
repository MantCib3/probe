'use strict';

process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';
process.env.TURNSTILE_SECRET = 'fixture-secret';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';

const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { lookupPublicData, publicDomain } = require('../lib/intel-probes');
const { handlePublicIntel } = require('../lib/routes/intel');
const { reservePublicAux } = require('../lib/scan-scheduler');
const { clearFixedSourceCache, refreshFixedSource } = require('../lib/public-data-runtime');

async function seedRdapBootstrap() {
  clearFixedSourceCache();
  const fixture = Buffer.from(JSON.stringify({
    services: [[['com', 'net', 'au'], ['https://rdap.verisign.com/v1/']]],
  }));
  await refreshFixedSource('iana-rdap', {
    fetcher: async () => fixture,
    now: Date.now(),
  });
}

function stubDns(t, answers = {}) {
  for (const method of ['resolve4', 'resolve6', 'resolveMx', 'resolveNs', 'resolveTxt']) {
    t.mock.method(dns, method, async name => {
      const answer = answers[`${method}:${name}`] ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }
}

function stubHttp(t, handler) {
  const calls = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    calls.push(url.href);
    assert.equal(typeof options.lookup, 'function');
    assert.equal(options.agent, false);
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = () => {};
    queueMicrotask(() => {
      const fixture = handler(url);
      const response = new EventEmitter();
      response.statusCode = fixture.status || 200;
      response.headers = fixture.headers || {};
      response.complete = true;
      response.setEncoding = () => {};
      response.resume = () => {};
      response.destroy = () => {};
      callback(response);
      if (fixture.body !== undefined) response.emit('data', JSON.stringify(fixture.body));
      response.emit('end');
    });
    return request;
  });
  return calls;
}

function stubTurnstile(t, valid = true) {
  t.mock.method(https, 'request', (_options, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.write = () => {};
    request.destroy = () => {};
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', JSON.stringify({ success: valid, action: 'aux', hostname: 'fixture.example' }));
      response.emit('end');
    });
    return request;
  });
}

async function request(path, body, ip = 'route-fixture') {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: 'POST', url: path, headers: {}, socket: { remoteAddress: ip } });
  const res = new EventEmitter();
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = text => { res.body = JSON.parse(text); res.writableEnded = true; res.emit('finish'); };
  await handlePublicIntel(req, res, path.split('?')[0]);
  return res;
}

test('domain lookup uses only fixed sources, preserves partial failures, and never follows redirects', async t => {
  await seedRdapBootstrap();
  const failure = Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
  stubDns(t, { 'resolve4:example.com': ['8.8.8.8'], 'resolve6:example.com': failure });
  const calls = stubHttp(t, url => {
    if (url.hostname === 'crt.sh') return { status: 302, headers: { location: 'https://example.com/alert' } };
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [{ eventAction: 'registration', eventDate: '2000-01-01T00:00:00Z' }], status: ['active'] } };
    if (url.hostname === 'web.archive.org') return { body: [['timestamp', 'statuscode'], ['20200101000000', '200']] };
    throw new Error('unexpected source');
  });
  const results = await lookupPublicData('domain', 'example.com');
  assert.deepEqual(results.map(item => item.status), ['unknown', 'unknown', 'found', 'found']);
  assert.deepEqual(results[0].data.a, ['8.8.8.8']);
  assert.equal(results[0].data.aaaa, null);
  assert.equal(results[0].sourceUrl, null);
  assert.equal(results[2].data.events[0].action, 'registration');
  assert.deepEqual(results[3].data.earliestSnapshots, ['20200101000000']);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => !url.startsWith('https://example.com/')));
  for (const domain of ['localhost', 'foo.local', 'foo.internal', 'http://example.com', 'example.com@evil.com', 'example.com:443']) {
    assert.equal(publicDomain(domain), null);
    await assert.rejects(lookupPublicData('domain', domain));
  }
});

test('email search verifies exact public profile emails and never treats omissions as absence', async t => {
  stubDns(t, {
    'resolveMx:example.com': [{ exchange: 'mail.example.com', priority: 10 }],
    'resolveTxt:example.com': [['v=spf1 ', '-all']],
    'resolveTxt:_dmarc.example.com': [['v=DMARC1; p=reject']],
  });
  let match = true;
  const calls = stubHttp(t, url => {
    assert.equal(url.hostname, 'api.github.com');
    if (url.pathname === '/search/users') return { body: { incomplete_results: false, total_count: 1, items: [{ login: 'sample' }] } };
    return { body: { login: 'sample', email: match ? 'PERSON@example.com' : null } };
  });
  const results = await lookupPublicData('email', 'person@example.com');
  assert.deepEqual(results[0].data, { mx: ['mail.example.com'], spf: true, dmarc: true });
  assert.equal(results[1].status, 'found');
  assert.deepEqual(results[1].data.profiles, [{ login: 'sample', url: 'https://github.com/sample' }]);
  assert.equal(new URL(calls[0]).searchParams.get('q'), '"person@example.com" in:email');
  match = false;
  assert.equal((await lookupPublicData('email', 'person@example.com'))[1].status, 'unknown');
  await assert.rejects(lookupPublicData('email', 'x"@example.com'));
});

test('phone output is format and prefix evidence, not proof of assignment', async () => {
  const results = await lookupPublicData('phone', '+12025550123');
  assert.deepEqual(results.map(item => item.status), ['found', 'not_wired', 'not_wired']);
  assert.match(results[0].source, /Phone Number Details/);
  assert.match(results[0].reason, /parsed locally using libphonenumber-js\/max/i);
  assert.equal(results[0].data.digits, 11);
  assert.equal(results[0].data.e164, '+12025550123');
  assert.equal(results[1].data.meaning.includes('not wired yet'), true);
  await assert.rejects(lookupPublicData('phone', '+999123456789'));
});

test('POST is staging-only, validates input and Turnstile, and rejects query identifiers', async t => {
  stubTurnstile(t, false);
  const body = { value: '+12025550123', cfToken: 'token' };
  process.env.PROBE_STAGING = '0';
  assert.equal((await request('/api/phone-check', body)).statusCode, 404);
  process.env.PROBE_STAGING = '1';
  assert.equal((await request('/api/phone-check?q=secret', body)).statusCode, 400);
  assert.equal((await request('/api/phone-check', { ...body, other: 'x' })).statusCode, 400);
  assert.equal((await request('/api/domain-check', { ...body, value: 'server.internal' })).statusCode, 400);
  assert.equal((await request('/api/phone-check', body)).statusCode, 403);
});

test('valid POST returns no-store public results', async t => {
  stubTurnstile(t);
  const res = await request('/api/phone-check', { value: '+12025550123', cfToken: 'token' }, 'phone-success');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.body.type, 'phone');
  assert.equal(res.body.results[0].source, 'Phone Number Details');
  assert.match(res.body.observedAt, /^\d{4}-\d\d-\d\dT/);
});

test('phone POST accepts only supported selector countries and rejects impossible lengths', async t => {
  stubTurnstile(t);
  assert.equal((await request('/api/phone-check', {
    value: '0412 345 678', country: 'AU', cfToken: 'token',
  }, 'phone-country-valid')).statusCode, 200);
  assert.equal((await request('/api/phone-check', {
    value: '0412 345 678', country: 'XX', cfToken: 'token',
  }, 'phone-country-invalid')).statusCode, 400);
  assert.equal((await request('/api/phone-check', {
    value: '123', country: 'AU', cfToken: 'token',
  }, 'phone-length-invalid')).statusCode, 400);
});

test('disconnect retains the reservation until bounded upstream work settles', async t => {
  await seedRdapBootstrap();
  stubTurnstile(t);
  let resolveDns;
  let started;
  const dnsStarted = new Promise(resolve => { started = resolve; });
  t.mock.method(dns, 'resolve4', () => new Promise(resolve => { resolveDns = resolve; started(); }));
  for (const method of ['resolve6', 'resolveMx', 'resolveNs']) t.mock.method(dns, method, async () => []);
  stubHttp(t, url => {
    if (url.hostname === 'crt.sh') return { body: [] };
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [] } };
    return { body: [['timestamp', 'statuscode']] };
  });
  const req = Readable.from([Buffer.from(JSON.stringify({ value: 'example.com', cfToken: 'token' }))]);
  Object.assign(req, { method: 'POST', url: '/api/domain-check', headers: {}, socket: { remoteAddress: 'hold-fixture' } });
  const res = new EventEmitter();
  res.writeHead = () => { throw new Error('must not respond after disconnect'); };
  res.end = () => {};
  const pending = handlePublicIntel(req, res, '/api/domain-check');
  await dnsStarted;
  res.destroyed = true;
  res.emit('close');
  assert.equal(reservePublicAux('hold-fixture', '/api/email-check').ok, false);
  resolveDns([]);
  await pending;
  const next = reservePublicAux('hold-fixture', '/api/email-check');
  assert.equal(next.ok, true);
  next.release();
});

test('malformed public sources and unsupported registries stay unknown', async t => {
  await seedRdapBootstrap();
  stubDns(t);
  const calls = stubHttp(t, url => {
    if (url.hostname === 'crt.sh') return { body: [{ unexpected: true }] };
    if (url.hostname === 'web.archive.org') return { body: 'bad response' };
    throw new Error('unsupported registry must not be queried');
  });
  const results = await lookupPublicData('domain', 'example.org');
  assert.deepEqual(results.map(item => item.status), ['not_found', 'unknown', 'unknown', 'unknown']);
  assert.equal(calls.length, 2);
});

test('public services distinguish explicit 403 and 429 blocks from other failures', async t => {
  await seedRdapBootstrap();
  stubDns(t);
  let status = 403;
  stubHttp(t, () => ({ status }));
  for (const code of [403, 429, 500]) {
    status = code;
    const expected = code === 500 ? 'unknown' : 'blocked';
    const domain = await lookupPublicData('domain', 'example.com');
    assert.deepEqual(domain.slice(1).map(item => item.status), [expected, expected, expected]);
    const email = await lookupPublicData('email', 'person@example.com');
    assert.equal(email[1].status, expected);
  }
});

test('GitHub blocked profile verification remains blocked even with partial matches', async t => {
  stubDns(t);
  let status = 403;
  stubHttp(t, url => {
    if (url.pathname === '/search/users') {
      return { body: { incomplete_results: false, total_count: 2, items: [{ login: 'sample' }, { login: 'other' }] } };
    }
    if (url.pathname === '/users/other') return { status };
    return { body: { login: 'sample', email: 'person@example.com' } };
  });
  for (const code of [403, 429]) {
    status = code;
    const result = (await lookupPublicData('email', 'person@example.com'))[1];
    assert.equal(result.status, 'blocked');
    assert.equal(result.truncated, true);
    assert.deepEqual(result.data.profiles, [{ login: 'sample', url: 'https://github.com/sample' }]);
  }
});

test('real handler does not log or echo submitted identifiers', async t => {
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  }
  stubTurnstile(t);
  stubDns(t);
  stubHttp(t, () => ({ body: { incomplete_results: false, total_count: 0, items: [] } }));
  const identifier = 'private-fixture@example.com';
  const res = await request('/api/email-check', { value: identifier, cfToken: 'token' }, 'privacy-fixture');
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(JSON.stringify(res.body), /private-fixture/i);
  assert.doesNotMatch(logs.join('\n'), /private-fixture|example\.com/i);
});
