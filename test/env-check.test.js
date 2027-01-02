'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { checkEnvironment } = require('../scripts/env-check');
const { deploymentIdentity, resolvePaidIdentity } = require('../lib/deployment-identity');
const { publicConfig } = require('../server');

test('environment checklist detects missing, typo and forbidden names only', () => {
  const names = ['NODE_ENV', 'NODE_VERSION', 'TRUST_PROXY', 'TURNSTILE_SECRET',
    'RESEND_API_KEY', 'RESEND_FROM', 'RESEND_TO'];
  assert.deepEqual(checkEnvironment('production', names), { missing: [], typos: [], forbidden: [] });
  const result = checkEnvironment('production', [...names, 'CF_FRONTEND', 'PAID_ENABLED', 'DATABASE_URL']);
  assert.deepEqual(result.typos, ['CF_FRONTEND']);
  assert.deepEqual(result.forbidden, ['DATABASE_URL', 'PAID_ENABLED']);
  assert.deepEqual(checkEnvironment('staging', names).missing,
    ['PROBE_ENVIRONMENT', 'PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD']);
  assert.throws(() => checkEnvironment('unknown', names), /production-paid/);
});

test('each environment profile accepts either proxy trust name', () => {
  const common = ['NODE_ENV', 'TRUST_X_REAL_IP', 'TURNSTILE_SECRET', 'RESEND_API_KEY', 'RESEND_FROM', 'RESEND_TO'];
  const profiles = {
    production: ['NODE_VERSION'],
    staging: ['PROBE_ENVIRONMENT', 'PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD'],
    'production-paid': ['NODE_VERSION', 'PROBE_ENVIRONMENT', 'PAID_ORIGIN', 'PAID_PREPAID_ENABLED',
      'PAID_ADMISSION_ENABLED', 'PAID_CHECKOUT_ENABLED', 'PAID_CAPTURE_ENABLED', 'PAID_ZYTE_ENABLED',
      'PAID_BETA_ALLOWLIST_REQUIRED', 'PAID_BETA_INVITE_HASHES', 'PAID_BETA_MAX_PACKS_PER_GUEST',
      'PAID_BETA_MAX_PACKS_TOTAL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'ZYTE_API_KEY', 'DATABASE_URL'],
  };
  for (const [profile, extra] of Object.entries(profiles)) {
    const names = [...common, ...extra];
    assert.deepEqual(checkEnvironment(profile, names).missing, []);
    assert.deepEqual(checkEnvironment(profile, names.filter(name => name !== 'TRUST_X_REAL_IP')).missing, ['TRUST_PROXY']);
  }
});

test('production-paid checklist checks names only and forbids staging controls', () => {
  const names = ['NODE_ENV', 'NODE_VERSION', 'TRUST_PROXY', 'TURNSTILE_SECRET', 'RESEND_API_KEY',
    'RESEND_FROM', 'RESEND_TO', 'PROBE_ENVIRONMENT', 'PAID_ORIGIN', 'PAID_PREPAID_ENABLED',
    'PAID_ADMISSION_ENABLED', 'PAID_CHECKOUT_ENABLED', 'PAID_CAPTURE_ENABLED', 'PAID_ZYTE_ENABLED',
    'PAID_BETA_ALLOWLIST_REQUIRED', 'PAID_BETA_INVITE_HASHES', 'PAID_BETA_MAX_PACKS_PER_GUEST',
    'PAID_BETA_MAX_PACKS_TOTAL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'ZYTE_API_KEY', 'DATABASE_URL'];
  assert.deepEqual(checkEnvironment('production-paid', names),
    { missing: [], typos: [], forbidden: [] });
  assert.deepEqual(checkEnvironment('production-paid', [...names, 'PROBE_STAGING', 'PROBE_GUARDED_UNKNOWN']).forbidden,
    ['PROBE_GUARDED_UNKNOWN', 'PROBE_STAGING']);
  assert.ok(checkEnvironment('production', names).forbidden.includes('STRIPE_SECRET_KEY'));
});

test('deployment identity prefers Render and otherwise reports Railway or local', () => {
  assert.deepEqual(deploymentIdentity({}), { commit: null, provider: 'local' });
  assert.deepEqual(deploymentIdentity({ RAILWAY_SERVICE_NAME: 'service', RAILWAY_GIT_COMMIT_SHA: 'railway' }),
    { commit: 'railway', provider: 'railway' });
  assert.deepEqual(deploymentIdentity({ RENDER: '1', RENDER_GIT_COMMIT: 'render', RAILWAY_GIT_COMMIT_SHA: 'railway' }),
    { commit: 'render', provider: 'render' });
  assert.equal(deploymentIdentity({ RAILWAY_ENVIRONMENT_NAME: 'staging' }).provider, 'railway');
});

test('public config exposes only the configured sitekey or production fallback', () => {
  assert.deepEqual(publicConfig({ TURNSTILE_SITEKEY: 'test-sitekey', TURNSTILE_SECRET: 'not-public' }),
    { turnstileSitekey: 'test-sitekey', recursiveExpansionEnabled: false, authoredActivityEnabled: false,
      indexedSearchConfigured: false });
  assert.deepEqual(publicConfig({}), { turnstileSitekey: '0x4AAAAAADFTcr011fUWBkXS',
    recursiveExpansionEnabled: false, authoredActivityEnabled: false, indexedSearchConfigured: false });
  assert.equal(publicConfig({ PROBE_STAGING: '1' }).authoredActivityEnabled, true);
  assert.equal(publicConfig({ PROBE_STAGING: '1' }).archiveTraceEnabled, true);
});

test('public config reports indexed search availability without exposing provider credentials', () => {
  const staging = { PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' };
  const enabled = { ...staging, PROBE_INDEXED_SEARCH_ENABLED: '1' };
  assert.equal(publicConfig(staging).indexedSearchConfigured, false);
  assert.equal(publicConfig(enabled).indexedSearchConfigured, false);
  assert.equal(publicConfig({ ...enabled, BRAVE_SEARCH_API_KEY: '  ' }).indexedSearchConfigured, false);
  const configured = publicConfig({ ...enabled, BRAVE_SEARCH_API_KEY: 'fixture-brave-key' });
  assert.equal(configured.indexedSearchConfigured, true);
  assert.ok(!JSON.stringify(configured).includes('fixture-brave-key'));
  assert.equal(publicConfig({ ...enabled, PROBE_INDEXED_SEARCH_PROVIDER: 'exa',
    EXA_API_KEY: 'fixture-exa-key' }).indexedSearchConfigured, true);
  assert.equal(publicConfig({ ...enabled, PROBE_INDEXED_SEARCH_PROVIDER: 'exa',
    BRAVE_SEARCH_API_KEY: 'fixture-brave-key' }).indexedSearchConfigured, false);
  assert.equal(publicConfig({ ...enabled, PROBE_INDEXED_SEARCH_PROVIDER: 'unknown',
    BRAVE_SEARCH_API_KEY: 'fixture-brave-key' }).indexedSearchConfigured, false);
  assert.equal(publicConfig({ ...enabled, PROBE_SERVICE_NAME: 'probe',
    BRAVE_SEARCH_API_KEY: 'fixture-brave-key' }).indexedSearchConfigured, false);
});

test('public config rejects secret-shaped, secret-equal and malformed sitekeys without logging values', () => {
  const fallback = publicConfig({}).turnstileSitekey;
  const valid = 'v'.repeat(24);
  assert.equal(publicConfig({ TURNSTILE_SITEKEY: valid }).turnstileSitekey, valid);
  assert.equal(publicConfig({ TURNSTILE_SITEKEY: 'x'.repeat(29) }).turnstileSitekey, 'x'.repeat(29));
  assert.equal(publicConfig({ TURNSTILE_SITEKEY: '  ' }).turnstileSitekey, fallback);
  const warnings = [];
  const warn = console.warn;
  console.warn = message => warnings.push(message);
  try {
    for (const [sitekey, secret] of [
      ['s'.repeat(35), 'other'], ['short-fixture', '  short-fixture  '],
      ['internal space', 'other'], ['control\x00value', 'other'], ['x'.repeat(30), 'other'],
    ]) {
      assert.equal(publicConfig({ TURNSTILE_SITEKEY: ` ${sitekey} `, TURNSTILE_SECRET: secret }).turnstileSitekey, fallback);
      assert.doesNotMatch(warnings.at(-1), new RegExp(sitekey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(warnings.at(-1), /TURNSTILE_SITEKEY/);
    }
    assert.equal(warnings.length, 5);
  } finally {
    console.warn = warn;
  }
});

test('environment checklist detects swapped Turnstile keys without printing values', () => {
  const env = {
    NODE_ENV: 'production', NODE_VERSION: '24', TRUST_PROXY: '1', TURNSTILE_SECRET: 'other-fixture',
    RESEND_API_KEY: 'fixture', RESEND_FROM: 'fixture', RESEND_TO: 'fixture',
  };
  for (const [sitekey, secret, status] of [
    ['s'.repeat(35), 'other-fixture', 1], ['short-fixture', 'short-fixture', 1],
    ['v'.repeat(24), 'other-fixture', 0],
  ]) {
    const result = spawnSync(process.execPath, [path.join(__dirname, '../scripts/env-check.js'), 'production'], {
      env: { ...env, TURNSTILE_SITEKEY: sitekey, TURNSTILE_SECRET: secret }, encoding: 'utf8',
    });
    assert.equal(result.status, status);
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(sitekey));
    assert.ok(!output.includes(secret));
    if (status) assert.match(output, /TURNSTILE_SITEKEY.*secret key/);
  }
});

test('free public config is unchanged for valid or invalid production paid identity', () => {
  const validProduction = {
    PROBE_ENVIRONMENT: 'production',
    RENDER: '1',
    RENDER_SERVICE_NAME: 'probe',
    RENDER_GIT_COMMIT: 'a'.repeat(40),
    TURNSTILE_SITEKEY: 'production-sitekey',
  };
  const invalidProduction = { ...validProduction, RENDER_SERVICE_NAME: 'probe-staging' };
  assert.equal(resolvePaidIdentity(validProduction)?.stripeMode, 'live');
  assert.equal(resolvePaidIdentity(invalidProduction), null);
  assert.deepEqual(publicConfig(validProduction), publicConfig(invalidProduction));
  assert.deepEqual(publicConfig(validProduction), {
    turnstileSitekey: 'production-sitekey',
    recursiveExpansionEnabled: false,
    authoredActivityEnabled: false,
    indexedSearchConfigured: false,
  });
  assert.equal(Object.hasOwn(publicConfig(validProduction), 'archiveTraceEnabled'), false);
});

test('production identity without the staging flag keeps authored activity and archive disabled', () => {
  const production = {
    PROBE_ENVIRONMENT: 'production',
    RENDER: '1',
    RENDER_GIT_COMMIT: 'b'.repeat(40),
  };
  assert.deepEqual(publicConfig(production), {
    turnstileSitekey: '0x4AAAAAADFTcr011fUWBkXS',
    recursiveExpansionEnabled: false,
    authoredActivityEnabled: false,
    indexedSearchConfigured: false,
  });
  assert.equal(Object.hasOwn(publicConfig(production), 'archiveTraceEnabled'), false);
});

test('discourse activity remains 404 for production identity without the staging flag', async t => {
  const portProbe = http.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));

  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    PROBE_ENVIRONMENT: 'production',
    RENDER: '1',
    RENDER_GIT_COMMIT: 'c'.repeat(40),
  };
  delete env.PROBE_STAGING;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr.setEncoding('utf8');
  server.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (server.exitCode !== null) return;
    server.kill('SIGTERM');
    await new Promise(resolve => server.once('exit', resolve));
  });

  let response;
  for (let attempt = 0; attempt < 80 && !response; attempt++) {
    response = await new Promise(resolve => {
      const request = http.request({ host: '127.0.0.1', port, path: '/api/discourse-activity',
        method: 'POST', headers: { 'content-type': 'application/json' } }, resolve);
      request.on('error', () => resolve(null));
      request.end('{}');
    });
    if (!response) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(response, `server did not start: ${stderr}`);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(response.statusCode, 404);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { error: 'Not found.' });
});
