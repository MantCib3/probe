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
const fs = require('node:fs');
const vm = require('node:vm');
const openpgp = require('openpgp');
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
  const ipFixture = Buffer.from(JSON.stringify({
    services: [[['0.0.0.0/0'], ['https://rdap.verisign.com/v1/']]],
  }));
  await refreshFixedSource('iana-ipv4', { fetcher: async () => ipFixture, now: Date.now() });
  const ipv6Fixture = Buffer.from(JSON.stringify({
    services: [[['::/0'], ['https://rdap.verisign.com/v1/']]],
  }));
  await refreshFixedSource('iana-ipv6', { fetcher: async () => ipv6Fixture, now: Date.now() });
}

function stubDns(t, answers = {}) {
  for (const method of ['resolve4', 'resolve6', 'resolveCname', 'resolveMx', 'resolveNs',
    'resolveSoa', 'resolveCaa', 'resolveSrv', 'resolveTxt']) {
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
      if (fixture.raw !== undefined) response.emit('data', fixture.raw);
      else if (fixture.body !== undefined) response.emit('data', JSON.stringify(fixture.body));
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
    if (url.hostname === 'dns.google') return { body: { Status: 0, Answer: [] } };
    if (url.hostname === 'crt.sh') return { status: 302, headers: { location: 'https://example.com/alert' } };
    if (url.hostname === 'rdap.verisign.com' && url.pathname.includes('/ip/')) return { body: { objectClassName: 'ip network', name: 'TEST-NET' } };
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [{ eventAction: 'registration', eventDate: '2000-01-01T00:00:00Z' }], status: ['active'] } };
    if (url.hostname === 'web.archive.org') return { body: [['timestamp', 'statuscode'], ['20200101000000', '200']] };
    if (url.hostname === 'index.commoncrawl.org' && url.pathname === '/collinfo.json') {
      return { body: [{ id: 'fixture-index', 'cdx-api': 'https://index.commoncrawl.org/CC-MAIN-fixture-index' }] };
    }
    if (url.hostname === 'index.commoncrawl.org') {
      return { raw: `${JSON.stringify({ timestamp: '20210101000000', url: 'example.com/' })}\n` };
    }
    if (url.hostname === 'urlscan.io') {
      return { body: { total: 1, results: [{ _id: 'fixture-scan', task: { time: '2022-01-01T00:00:00Z' } }] } };
    }
    throw new Error('unexpected source');
  });
  const results = await lookupPublicData('domain', 'example.com');
  assert.deepEqual(results.map(item => item.status), ['unknown', 'unknown', 'unknown', 'found', 'found', 'found', 'found', 'found']);
  assert.deepEqual(results[0].data.a, ['8.8.8.8']);
  assert.equal(results[0].data.aaaa, null);
  assert.equal(results[0].sourceUrl, null);
  assert.equal(results[4].data.events[0].action, 'registration');
  assert.equal(results[4].data.tldCoverage.wired, 1);
  assert.equal(results[4].data.tldCoverage.attempted, 1);
  assert.equal(results[4].data.tldCoverage.directoryTlds, 3);
  assert.match(results[4].data.tldCoverage.fetchedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(results[4].provenance.name, 'IANA RDAP bootstrap');
  assert.equal(results[4].provenance.rowCount, 3);
  assert.match(results[4].provenance.sha256, /^[a-f0-9]{64}$/);
  assert.equal(results[3].provenance.datasets.length, 1);
  assert.match(results[3].provenance.datasets[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(results[5].data.earliestCapture, '20200101000000');
  assert.equal(results[6].data.captures.returned, 1);
  assert.equal(results[7].data.records.total, 1);
  assert.equal(calls.length, 13);
  assert.ok(calls.every(url => !url.startsWith('https://example.com/')));
  for (const domain of ['localhost', 'foo.local', 'foo.internal', 'http://example.com', 'example.com@evil.com', 'example.com:443']) {
    assert.equal(publicDomain(domain), null);
    await assert.rejects(lookupPublicData('domain', domain));
  }
});

test('email search verifies exact public profile emails and never treats omissions as absence', async t => {
  await seedRdapBootstrap();
  stubDns(t, {
    'resolveMx:example.com': [{ exchange: 'mail.example.com', priority: 10 }],
    'resolveTxt:example.com': [['v=spf1 ', '-all']],
    'resolveTxt:_dmarc.example.com': [['v=DMARC1; p=reject']],
  });
  let match = true;
  const calls = stubHttp(t, url => {
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [], status: ['active'] } };
    assert.equal(url.hostname, 'api.github.com');
    if (url.pathname === '/search/users') return { body: { incomplete_results: false, total_count: 1, items: [{ login: 'sample' }] } };
    if (url.pathname === '/search/commits') return { body: { incomplete_results: false, total_count: 0, items: [] } };
    if (url.pathname === '/users/sample') return { body: { login: 'sample', email: match ? 'PERSON@example.com' : null } };
    throw new Error('unexpected GitHub source');
  });
  const results = await lookupPublicData('email', 'person@example.com');
  assert.equal(results[0].data.mx[0].exchange, 'mail.example.com');
  assert.equal(results[1].data.provider, 'Self-hosted or unknown');
  assert.equal(results[1].data.spf.record, 'v=spf1 -all');
  assert.equal(results[1].data.dmarc.policy, 'reject');
  assert.equal(results[4].status, 'found');
  assert.deepEqual(results[4].data.profiles, [{ login: 'sample', url: 'https://github.com/sample' }]);
  assert.equal(results[5].status, 'unknown');
  assert.equal(results[9].data.plusAddressed, false);
  assert.equal(results[6].status, 'not_wired');
  const profileSearch = calls.find(url => new URL(url).pathname === '/search/users');
  assert.equal(new URL(profileSearch).searchParams.get('q'), '"person@example.com" in:email');
  match = false;
  assert.equal((await lookupPublicData('email', 'person@example.com'))[4].status, 'unknown');
  await assert.rejects(lookupPublicData('email', 'x"@example.com'));
});

test('email DNS summary reflects synthetic DNS records and provider fingerprints', async t => {
  await seedRdapBootstrap();
  const failure = Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
  const answers = {
    'resolveMx:example.com': Array.from({ length: 5 }, (_, i) => ({ exchange: `mx${i}.googlemail.com`, priority: i })),
    'resolveTxt:example.com': [['v=spf1 redirect=_spf.google.com']],
    'resolveTxt:_dmarc.example.com': [['v=DMARC1; p=none; sp=quarantine']],
  };
  stubDns(t, answers);
  stubHttp(t, url => {
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [], status: [] } };
    if (url.hostname === 'api.github.com') return { body: { incomplete_results: false, total_count: 0, items: [] } };
    throw new Error('unexpected source');
  });
  const script = fs.readFileSync(require.resolve('../script.js'), 'utf8');
  const summary = vm.runInNewContext(`(${script.slice(script.indexOf('function publicDataReadableSummary('), script.indexOf('\nfunction renderPublicDataFields('))})`);
  const lookup = async () => {
    const results = await lookupPublicData('email', 'fixture@example.com');
    return { dns: results[0].data, posture: results[1].data, text: summary('email', results[0].source, results[0].data) };
  };
  let result = await lookup();
  assert.equal(result.dns.provider, 'Google Workspace');
  assert.equal(result.posture.provider, 'Google Workspace');
  assert.equal(result.posture.spf.redirect, '_spf.google.com');
  assert.match(result.text, /Google Workspace \(5 mail servers listed\)/);
  assert.match(result.text, /Sender rules \(SPF\) are detected.*authorised/);
  assert.match(result.text, /anti-spoofing policy \(DMARC\) is detected.*none.*quarantine.*monitor rather than reject/i);
  assert.match(result.text, /does not prove a specific mailbox exists/);

  answers['resolveMx:example.com'] = [];
  result = await lookup();
  assert.equal(result.dns.provider, 'Google Workspace');
  assert.equal(result.posture.provider, 'Google Workspace');

  answers['resolveTxt:example.com'] = [['v=spf1 include:spf.protection.outlook.com -all']];
  result = await lookup();
  assert.equal(result.dns.provider, 'Microsoft 365');
  assert.equal(result.posture.provider, 'Microsoft 365');
  assert.match(result.text, /Microsoft 365/);

  answers['resolveTxt:example.com'] = [];
  answers['resolveTxt:_dmarc.example.com'] = [];
  result = await lookup();
  assert.match(result.text, /provider is unknown/);
  assert.match(result.text, /Sender rules \(SPF\) were not detected/);
  assert.match(result.text, /anti-spoofing policy \(DMARC\) was not detected/i);
  assert.doesNotMatch(result.text, /unavailable/);

  answers['resolveTxt:example.com'] = failure;
  answers['resolveTxt:_dmarc.example.com'] = failure;
  result = await lookup();
  assert.match(result.text, /Sender rules \(SPF\) are unavailable/);
  assert.match(result.text, /anti-spoofing policy \(DMARC\) is unavailable/i);
  assert.doesNotMatch(result.text, /not detected/);
});

test('phone output is format and prefix evidence, not proof of assignment', async () => {
  const results = await lookupPublicData('phone', '+12025550123');
  assert.deepEqual(results.map(item => item.status), ['found', 'not_wired', 'not_wired']);
  assert.match(results[0].source, /Phone Number Details/);
  assert.match(results[0].reason, /parsed locally using libphonenumber-js\/max/i);
  assert.equal(results[0].data.digits, 11);
  assert.equal(results[0].data.e164, '+12025550123');
  assert.equal(results[0].provenance.name, 'libphonenumber-js/max');
  assert.ok(results[0].provenance.version);
  assert.equal(results[1].status, 'not_wired');
  assert.equal(results[2].status, 'not_wired');
  assert.equal(results[0].provenance.rowCount, require('libphonenumber-js/max').getCountries().length);
  assert.equal(results[1].provenance.enabled, false);
  assert.match(results[2].reason, /porting can change the current carrier/i);
  assert.equal(results[1].data.meaning.includes('not wired yet'), true);
  await assert.rejects(lookupPublicData('phone', '+999123456789'));
});

test('POST is staging-only, validates input and Turnstile, and rejects query identifiers', async t => {
  stubTurnstile(t, false);
  const body = { value: '+12025550123', country: 'US', cfToken: 'token' };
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
  const res = await request('/api/phone-check', { value: '+12025550123', country: 'US', cfToken: 'token' }, 'phone-success');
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
    if (url.hostname === 'dns.google') return { body: { Status: 0, Answer: [] } };
    if (url.hostname === 'crt.sh') return { body: [{ unexpected: true }] };
    if (url.hostname === 'web.archive.org') return { body: 'bad response' };
    if (url.hostname === 'index.commoncrawl.org' || url.hostname === 'urlscan.io') return { body: {} };
    throw new Error('unsupported registry must not be queried');
  });
  const results = await lookupPublicData('domain', 'example.org');
  assert.deepEqual(results.map(item => item.status), ['not_found', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  assert.equal(results[4].data.tldCoverage.wired, 0);
  assert.equal(results[4].data.tldCoverage.attempted, 1);
  assert.equal(calls.length, 10);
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
    assert.deepEqual(domain.slice(1).map(item => item.status), ['unknown', expected, 'unknown', expected, expected, expected, expected]);
    const email = await lookupPublicData('email', 'person@example.com');
    assert.equal(email[4].status, expected);
  }
});

test('GitHub blocked profile verification remains blocked even with partial matches', async t => {
  await seedRdapBootstrap();
  stubDns(t);
  let status = 403;
  stubHttp(t, url => {
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [], status: [] } };
    if (url.pathname === '/search/users') {
      return { body: { incomplete_results: false, total_count: 2, items: [{ login: 'sample' }, { login: 'other' }] } };
    }
    if (url.pathname === '/users/other') return { status };
    return { body: { login: 'sample', email: 'person@example.com' } };
  });
  for (const code of [403, 429]) {
    status = code;
    const result = (await lookupPublicData('email', 'person@example.com'))[4];
    assert.equal(result.status, 'blocked');
    assert.equal(result.truncated, true);
    assert.deepEqual(result.data.profiles, [{ login: 'sample', url: 'https://github.com/sample' }]);
  }
});

test('OpenPGP lookup is opt-in and distinguishes verified keys, 404, and rate limits', async t => {
  await seedRdapBootstrap();
  stubDns(t);
  const generated = await openpgp.generateKey({
    type: 'ecc', curve: 'curve25519',
    userIDs: [{ name: 'Synthetic Fixture', email: 'key-fixture@example.test' }],
    format: 'armored',
  });
  let pgpStatus = 404;
  const calls = stubHttp(t, url => {
    if (url.hostname === 'rdap.verisign.com' && url.pathname.includes('/ip/')) return { body: { objectClassName: 'ip network', name: 'TEST-NET' } };
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [], status: [] } };
    if (url.hostname === 'api.github.com') return {
      body: url.pathname === '/search/users'
        ? { incomplete_results: false, total_count: 0, items: [] }
        : { incomplete_results: false, total_count: 0, items: [] },
    };
    if (url.hostname === 'keys.openpgp.org') {
      if (pgpStatus === 200) return { raw: generated.publicKey };
      return { status: pgpStatus, body: '' };
    }
    throw new Error('unexpected public source');
  });
  const notOptedIn = (await lookupPublicData('email', 'no-optin@example.test')).at(-1);
  assert.equal(notOptedIn.status, 'not_wired');
  assert.equal(calls.some(value => new URL(value).hostname === 'keys.openpgp.org'), false);

  const notFound = (await lookupPublicData('email', 'missing-key@example.test', { pgpOptIn: true })).at(-1);
  assert.equal(notFound.status, 'not_found');
  assert.match(notFound.reason, /No verified key/);

  pgpStatus = 429;
  const blocked = (await lookupPublicData('email', 'rate-limited@example.test', { pgpOptIn: true })).at(-1);
  assert.equal(blocked.status, 'blocked');

  pgpStatus = 200;
  const found = (await lookupPublicData('email', 'key-fixture@example.test', { pgpOptIn: true })).at(-1);
  assert.equal(found.status, 'found');
  assert.equal(found.data.keys.length, 1);
  assert.equal(found.data.keys[0].fingerprint, (await openpgp.readKeys({ armoredKeys: generated.publicKey }))[0].getFingerprint());
  assert.doesNotMatch(JSON.stringify(found), /BEGIN PGP PUBLIC KEY BLOCK|key-fixture@example\.test/);
});

test('real handler does not log or echo submitted identifiers', async t => {
  await seedRdapBootstrap();
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  }
  stubTurnstile(t);
  stubDns(t);
  stubHttp(t, url => {
    if (url.hostname === 'rdap.verisign.com') return { body: { objectClassName: 'domain', events: [], status: [] } };
    if (url.hostname === 'api.github.com') return { body: { incomplete_results: false, total_count: 0, items: [] } };
    throw new Error('unexpected source');
  });
  const identifier = 'private-fixture@example.com';
  const res = await request('/api/email-check', { value: identifier, cfToken: 'token' }, 'privacy-fixture');
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(JSON.stringify(res.body), /private-fixture/i);
  assert.doesNotMatch(logs.join('\n'), /private-fixture|example\.com/i);
});
