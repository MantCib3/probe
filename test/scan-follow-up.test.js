'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  createScanFollowUp, createHostLimiter, safeTarget, stagingEnabled, configuredFields, sourceKey, fieldKey,
  verificationFor, publicGravatarEmail, safeProvenanceUrl, MAX_BYTES,
} = require('../lib/scan-follow-up');
const { publicLookup, setLookupOverride } = require('../lib/net-guard');
const { verdictProjection } = require('../lib/evidence-envelope');
const catalogSites = require('../sites.json');
const metadataHints = require('../metadata-hints.json');

const dev = { name: 'Dev.to', sourceId: 'dev', url: 'https://dev.to/{}' };
const mastodon = { name: 'Mastodon', sourceId: 'mastodon', url: 'https://mastodon.social/@{}' };
const env = () => ({
  PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging',
});
const found = () => ({ status: 'found', confidence: 0.9, reasonCodes: ['found'], evidence: { evidenceHash: 'hash' } });

function transport(responses) {
  const calls = [];
  const request = (url, options, callback) => {
    calls.push({ url: url.href, options });
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const item = responses.shift();
      if (item === 'error') return req.emit('error', new Error('network'));
      if (item === 'wait') return;
      const res = new EventEmitter();
      res.statusCode = item.status || 200;
      res.headers = { 'content-type': 'application/json', ...item.headers };
      res.complete = item.complete !== false;
      res.resume = () => {};
      callback(res);
      if (res.statusCode >= 300 && res.statusCode < 400) return;
      res.emit('data', Buffer.from(item.body || ''));
      res.emit('end');
    });
    return req;
  };
  return { request, calls };
}
const json = value => ({ body: JSON.stringify(value) });
const setup = (responses, options = {}) => {
  const mock = transport(responses);
  return { ...mock, collect: createScanFollowUp({
    env: env(), isSuppressed: () => false, request: mock.request, hostLimiter: createHostLimiter(0), ...options,
  }) };
};

test('fixture-verified fields retain per-field source URL and verdict, existing fields win', async () => {
  const mock = setup([json({ username: 'alice', twitter_username: 'alice_x', github_username: 'alice-gh', email: 'a@example.com', name: 'Other' })]);
  const original = {
    ...found(), profile: { name: 'Alice', twitterUsername: 'already' },
    enrichment: { kind: 'profile_enrichment', verdictContribution: 'none',
      source: { fetchedUrl: 'https://dev.to/alice' },
      fields: { name: { value: 'Alice', provenance: { source: { host: 'dev.to' } } } } },
  };
  const result = await mock.collect(original, dev, 'alice');
  assert.deepEqual(verdictProjection(result), verdictProjection(original));
  assert.deepEqual(result.profile, { name: 'Alice', twitterUsername: 'already', githubUsername: 'alice-gh' });
  assert.equal(result.enrichment.source.fetchedUrl, 'https://dev.to/api/users/by_username?url=alice');
  assert.equal(result.enrichment.fields.githubUsername.provenance.fetchedUrl, 'https://dev.to/api/users/by_username?url=alice');
  assert.equal(result.enrichment.fields.githubUsername.provenance.tier, 'follow_up');
  assert.equal(result.enrichment.fields.githubUsername.provenance.source.host, 'dev.to');
  assert.deepEqual(result.enrichment.fields.name, original.enrichment.fields.name);
  assert.equal(mock.calls[0].options.lookup, publicLookup);
  assert.equal(mock.calls[0].options.agent, false);
  assert.deepEqual(Object.keys(mock.calls[0].options.headers).sort(), ['Accept', 'User-Agent']);
});

test('identity mismatch, suspended or remote Mastodon accounts and unknown sources contribute nothing', async () => {
  for (const [site, body] of [
    [dev, { username: 'bob', github_username: 'alice' }],
    [mastodon, { username: 'bob', fields: [{ name: 'Site', value: 'Hi' }] }],
    [mastodon, { username: 'alice', suspended: true, fields: [{ name: 'Site', value: 'Hi' }] }],
    [mastodon, { username: 'alice', acct: 'alice@remote.example', fields: [{ name: 'Site', value: 'Hi' }] }],
  ]) {
    const mock = setup([json(body)]), original = found();
    assert.strictEqual(await mock.collect(original, site, 'alice'), original);
  }
  const mock = setup([]), original = found();
  for (const site of [{ name: 'Gravatar', url: 'https://gravatar.com/{}' }, { ...dev, url: 'https://other.example/{}' }]) {
    assert.strictEqual(await mock.collect(original, site, 'alice'), original);
  }
  assert.equal(mock.calls.length, 0);
});

test('Mastodon fields remain unscored and carry explicit identity and visibility labels', async () => {
  const mock = setup([json({ username: 'alice', acct: 'alice', email: 'a@example.com', followers_count: 7,
    fields: [{ name: 'Site', value: '<a href="https://alice.example/">Alice</a>', verified_at: '2024-01-02T03:04:05Z' }] })]);
  const result = await mock.collect(found(), mastodon, 'alice');
  assert.deepEqual(verdictProjection(result), verdictProjection(found()));
  assert.deepEqual(Object.keys(result.profile), ['followers', 'mastodonFields']);
  assert.equal(result.profile.followers, 7);
  assert.equal(result.profile.contactEmail, undefined);
  assert.equal(result.enrichment.verdictContribution, 'none');
  assert.equal(result.profile.mastodonFields[0].verifiedAt, '2024-01-02T03:04:05.000Z');
  assert.equal(result.enrichment.fields.mastodonFields.provenance.fetchedUrl,
    'https://mastodon.social/api/v1/accounts/lookup?acct=alice');
  assert.equal(result.enrichment.fields.mastodonFields.provenance.identityVerification, 'verified-identity');
  assert.equal(result.enrichment.fields.mastodonFields.provenance.visibilityVerification, 'unverified-visibility');
});

test('staging and granular source/field switches fail closed', async () => {
  const devSourceSwitch = `PROBE_FOLLOW_UP_${sourceKey(dev)}`;
  const devTwitterSwitch = `${devSourceSwitch}_${fieldKey('twitterUsername')}`;
  const devGithubSwitch = `${devSourceSwitch}_${fieldKey('githubUsername')}`;
  const allDevFieldsOff = Object.fromEntries(configuredFields(dev, env())
    .map(field => [`${devSourceSwitch}_${fieldKey(field)}`, '0']));
  for (const changes of [
    { PROBE_STAGING: '0' }, { PROBE_SCAN_FOLLOW_UPS: '0' },
    { PROBE_SERVICE_NAME: 'production' }, { PROBE_SERVICE_NAME: undefined },
    { [devSourceSwitch]: '0' },
    allDevFieldsOff,
  ]) {
    const mock = setup([], { env: { ...env(), ...changes } }), original = found();
    assert.strictEqual(await mock.collect(original, dev, 'alice'), original);
    assert.equal(mock.calls.length, 0);
  }
  assert.equal(stagingEnabled({ ...env(), RENDER_SERVICE_NAME: 'production' }, true), false);
  const mock = setup([json({ username: 'alice', twitter_username: 'x', github_username: 'y' })],
    { env: { ...env(), [devTwitterSwitch]: '0' } });
  assert.deepEqual((await mock.collect(found(), dev, 'alice')).profile, { githubUsername: 'y' });
});

test('redirects must retain exact HTTPS authority and each hop consumes host budget', async () => {
  for (const location of ['https://other.dev.to/x', 'http://dev.to/x', 'https://user@dev.to/x',
    'https://dev.to:444/x', 'https://127.0.0.1/x']) {
    const mock = setup([{ status: 302, headers: { location } }]), original = found();
    assert.strictEqual(await mock.collect(original, dev, 'alice'), original);
    assert.equal(mock.calls.length, 1, location);
  }
  const mock = setup([{ status: 302, headers: { location: '/new' } },
    { status: 302, headers: { location: '/third' } }]);
  assert.strictEqual((await mock.collect(found(), dev, 'alice')).profile, undefined);
  assert.equal(mock.calls.length, 2);
  assert.equal(safeTarget('https://dev.to:444/a', 'https://dev.to'), null);
});

test('provenance URLs redact sensitive query parameters', () => {
  assert.equal(safeProvenanceUrl('https://example.test/api?username=alice&api_key=secret&access_token=token'),
    'https://example.test/api?username=alice&api_key=%5Bredacted%5D&access_token=%5Bredacted%5D');
  assert.equal(safeProvenanceUrl('https://example.test/api#access_token=secret'), 'https://example.test/api');
});

test('scan and host budgets are shared only within each collector', async () => {
  const mock = setup(Array.from({ length: 5 }, () => json({ username: 'alice' })));
  for (const site of [dev, dev, dev, mastodon, mastodon, mastodon]) await mock.collect(found(), site, 'alice');
  assert.equal(mock.calls.length, 4);
  assert.deepEqual(mock.calls.map(call => new URL(call.url).hostname), ['dev.to', 'dev.to', 'mastodon.social', 'mastodon.social']);
  const other = setup([json({ username: 'alice' })]);
  await other.collect(found(), dev, 'alice');
  assert.equal(other.calls.length, 1);
});

test('suppression, abort, transport errors, invalid or oversized responses preserve the verdict', async () => {
  for (const [index, response] of ['error', { body: '{' }, { body: 'x'.repeat(65537) },
    { ...json({ username: 'alice', github_username: 'x' }), complete: false },
    { ...json({ username: 'alice', github_username: 'x' }), headers: { 'content-type': 'text/html' } }].entries()) {
    const mock = setup([response]), original = found();
    assert.strictEqual(await mock.collect(original, dev, 'alice'), original, `invalid response fixture ${index}`);
  }
  const suppressed = setup([], { isSuppressed: () => true }), original = found();
  assert.strictEqual(await suppressed.collect(original, dev, 'alice'), original);
  assert.equal(suppressed.calls.length, 0);
  let checks = 0;
  const later = setup([json({ username: 'alice', github_username: 'x' })],
    { isSuppressed: () => ++checks > 6 });
  assert.strictEqual(await later.collect(original, dev, 'alice'), original);
  const pending = setup(['wait']);
  const controller = new AbortController();
  const promise = pending.collect(original, dev, 'alice', controller.signal);
  controller.abort();
  assert.strictEqual(await promise, original);
});

test('host limiter rejects simultaneous scans and spaces requests across scans', async () => {
  const limiter = createHostLimiter(100);
  const first = setup(['wait'], { hostLimiter: limiter });
  const second = setup([json({ username: 'alice' })], { hostLimiter: limiter });
  const controller = new AbortController();
  const original = found();
  const pending = first.collect(original, dev, 'alice', controller.signal);
  await Promise.resolve();
  assert.strictEqual(await second.collect(original, dev, 'alice'), original);
  assert.equal(second.calls.length, 0);
  controller.abort();
  assert.strictEqual(await pending, original);
  const started = Date.now();
  await second.collect(original, dev, 'alice');
  assert.equal(second.calls.length, 1);
  assert.ok(Date.now() - started >= 70);
});

test('DNS guard rejects private answers even on an allowed hostname', async t => {
  setLookupOverride(async () => [{ address: '127.0.0.1', family: 4 }]);
  t.after(() => setLookupOverride(null));
  await assert.rejects(new Promise((resolve, reject) =>
    publicLookup('dev.to', {}, (error, address) => error ? reject(error) : resolve(address))));
});

test('all 49 mapped source allowlists and field kill switches are enabled by default', () => {
  const mapped = Object.entries(metadataHints.sites).filter(([, hint]) => hint.followUp);
  assert.equal(mapped.length, 49);
  for (const [name, hint] of mapped) {
    const site = catalogSites.find(candidate => candidate.name === name);
    assert.ok(site, `missing catalogue source ${name}`);
    const fields = Object.keys(hint.followUp.fields);
    assert.deepEqual(configuredFields(site, env()), fields, name);
    for (const field of fields) {
      const sourceSwitch = `PROBE_FOLLOW_UP_${sourceKey(site)}`;
      const fieldSwitch = `${sourceSwitch}_${fieldKey(field)}`;
      assert.deepEqual(configuredFields(site, { ...env(), [sourceSwitch]: '0' }), [], `${name} source kill switch`);
      assert.equal(configuredFields(site, { ...env(), [fieldSwitch]: '0' }).includes(field), false,
        `${name}.${field} field kill switch`);
      const labels = verificationFor(site, field);
      assert.ok(['verified-identity', 'unverified-identity'].includes(labels.identity));
      assert.ok(['verified-public', 'unverified-visibility'].includes(labels.visibility));
    }
  }
});

test('all mapped sources reject wrong-account fixture responses without changing verdicts', async () => {
  const mapped = Object.entries(metadataHints.sites).filter(([, hint]) => hint.followUp);
  for (const [name] of mapped) {
    const site = catalogSites.find(candidate => candidate.name === name);
    const mock = setup([json({ username: 'wrong-account', preferredUsername: 'wrong-account' })]);
    const original = found();
    assert.strictEqual(await mock.collect(original, site, 'alice'), original, name);
    assert.equal(mock.calls.length, 1, name);
  }
});

test('Roblox binds a differing display name to the requested account ID beyond 64 KiB in the head', async () => {
  const roblox = catalogSites.find(site => site.name === 'Roblox');
  const body = `<html><head><meta name="padding" content="${'x'.repeat(65 * 1024)}">
    <meta property="og:title" content="Alice Wonder's Profile">
    <meta property="og:image" content="https://tr.rbxcdn.com/avatar.jpg">
    <meta property="og:description" content="on Roblox and explore together! Player bio">
    <meta property="og:url" content="https://www.roblox.com/users/123456/profile"></head><body></body></html>`;
  assert.ok(Buffer.byteLength(body) > MAX_BYTES);
  const mock = setup([
    { status: 302, headers: { location: '/users/123456/profile' } },
    { body, headers: { 'content-type': 'text/html' } },
  ]);
  const original = { ...found(), profile: {} };
  const result = await mock.collect(original, roblox, 'alice');
  assert.deepEqual(result.profile, {
    picture: 'https://tr.rbxcdn.com/avatar.jpg',
    bio: 'Player bio',
    accountId: '123456',
  });
  assert.equal(result.enrichment.fields.accountId.provenance.identityVerification, 'verified-identity');
  assert.equal(mock.calls.length, 2);

  const mismatched = setup([
    { status: 302, headers: { location: '/users/999999/profile' } },
    { body: body.replaceAll('123456', '999999').replace(
      'https://www.roblox.com/users/999999/profile',
      'https://www.roblox.com/users/123456/profile'),
    headers: { 'content-type': 'text/html' } },
  ]);
  const unchanged = { ...found(), profile: {} };
  assert.strictEqual(await mismatched.collect(unchanged, roblox, 'alice'), unchanged,
    'canonical URL ID must agree with the page identity ID');
});

test('Gravatar captures only explicitly public contact email from the matching public profile', async () => {
  const profile = emails => JSON.stringify({ entry: [{ preferredUsername: 'alice', displayName: 'Alice', emails }] });
  assert.equal(publicGravatarEmail(profile([
    { value: 'public@example.test', public: true }, { value: 'private@example.test', public: false },
  ]), 'alice'), 'public@example.test');
  assert.equal(publicGravatarEmail(profile([{ value: 'private@example.test' }]), 'alice'), null);
  assert.equal(publicGravatarEmail(profile([{ value: 'public@example.test', public: true }])
    .replace('alice', 'bob'), 'alice'), null);

  const gravatar = catalogSites.find(site => site.name === 'Gravatar');
  const mock = setup([json({ entry: [{
    preferredUsername: 'alice', displayName: 'Alice',
    emails: [{ value: 'public@example.test', public: true }, { value: 'private@example.test', public: false }],
  }] })]);
  const result = await mock.collect(found(), gravatar, 'alice');
  assert.equal(result.profile.contactEmail, 'public@example.test');
  assert.equal(result.enrichment.verdictContribution, 'none');
  assert.equal(result.enrichment.fields.contactEmail.provenance.visibilityVerification, 'verified-public');
  assert.equal(result.enrichment.fields.contactEmail.provenance.identityVerification, 'verified-identity');
});
