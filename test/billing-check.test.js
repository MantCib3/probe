'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { checkDatabase, connectionOptions, validateEnvironment, setupIdentityAllowed, safeDatabaseError, hasVerifiedTls } = require('../scripts/billing-check');
const { createPool } = require('../lib/billing/db');
const { startScheduledScrub } = require('../scripts/billing-scrub');

const env = () => ({
  NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0',
  DATABASE_URL: 'postgresql://postgres.project:example%21@pooler.example.test:5432/postgres',
  STRIPE_SECRET_KEY: 'sk_test_example', ZYTE_API_KEY: 'example',
});

test('operator diagnostics identify failures without echoing connection credentials', () => {
  assert.match(safeDatabaseError({ code: '28P01', message: 'secret-password' }), /authentication failed/);
  assert.match(safeDatabaseError({ code: 'SELF_SIGNED_CERT_IN_CHAIN', message: 'secret-host' }), /official Supabase CA/);
  assert.match(safeDatabaseError({ code: '3F000' }), /which service/);
  assert.equal(safeDatabaseError(new Error('secret-password')).includes('secret-password'), false);
  const diagnostic = safeDatabaseError({
    code: 'P0001', table: 'jobs', constraint: 'jobs_guard', routine: 'freeze_legacy_job',
    message: 'legacy_currency_frozen', detail: 'secret detail', hint: 'secret hint',
  });
  assert.match(diagnostic, /table=jobs constraint=jobs_guard routine=freeze_legacy_job message=legacy_currency_frozen/);
  assert.equal(diagnostic.includes('secret detail'), false);
  assert.equal(diagnostic.includes('secret hint'), false);
  const malicious = safeDatabaseError({
    code: 'P0001', table: 'jobs;DROP', constraint: 'bad value', routine: 'bad routine',
    message: 'secret message',
  });
  for (const value of ['jobs;DROP', 'bad value', 'bad routine', 'secret message']) {
    assert.equal(malicious.includes(value), false);
  }
  assert.equal(safeDatabaseError({ message: 'DATABASE_URL secret user data' }).includes('secret user data'), false);
  assert.match(safeDatabaseError({ code: 'P0001', message: 'attempt_owner_immutable' }), /message=attempt_owner_immutable/);
  assert.match(safeDatabaseError({ code: '42P01', message: 'relation "probe_billing.guest_recovery_email_pending" does not exist' }), /relation=probe_billing\.guest_recovery_email_pending/);
  assert.equal(safeDatabaseError({ code: '42P01', message: 'relation "secret_table" does not exist' }).includes('secret_table'), false);
  assert.equal(safeDatabaseError({ message: 'Billing setup requires a recognized identity and disabled paid execution.' }),
    'Billing setup requires a recognized identity and disabled paid execution.');
  assert.throws(() => connectionOptions({ DATABASE_URL: 'my-password-only' }), /connection URI/);
  assert.throws(() => connectionOptions({ DATABASE_URL: 'postgresql://u:%5BYOUR-PASSWORD%5D@host/db' }), /placeholder/);
});

test('database diagnostics only expose known messages or strictly sanitized codes', () => {
  const secret = '******private-host/db SELECT private_data';
  assert.equal(safeDatabaseError({ code: '28P01', message: secret }),
    'Database authentication failed (28P01). Check the database password and exact session-pooler username from Supabase Connect.');
  for (const code of ['XX000', '57P03', 'ECONNRESET']) {
    const result = safeDatabaseError({ code, message: secret });
    assert.match(result, new RegExp(`\\(code=${code}\\)$`));
    assert.equal(result.includes(secret), false);
  }
  for (const code of ['A', 'aBC', 'A'.repeat(21), 'XX000\n', 'XX000 secret', '__proto__', 'constructor', {}, null]) {
    const result = safeDatabaseError({ code, message: `DATABASE_URL ${secret}` });
    assert.equal(result.includes('code='), false);
    assert.equal(result.includes(secret), false);
  }
  assert.equal(safeDatabaseError(new Error('DATABASE_URL is required.')), 'DATABASE_URL is required.');
});

test('pool errors log safe database diagnostics', async t => {
  const logs = [];
  t.mock.method(console, 'error', message => logs.push(message));
  const pool = createPool(env());
  pool.emit('error', { code: '57P03', message: '******private-host/db' });
  await pool.end();
  assert.deepEqual(logs, [`[billing] database pool error: ${safeDatabaseError({ code: '57P03' })}`]);
});

test('scheduled scrub logs safe errors and schedules the next pass', async t => {
  const logs = [];
  const timers = [];
  t.mock.method(console, 'error', message => logs.push(message));
  t.mock.method(global, 'setTimeout', (callback, delay) => {
    timers.push({ callback, delay });
    return { unref() {} };
  });
  startScheduledScrub({ ...env(), DATABASE_CA_CERT_PATH: '/private-password/nonexistent' });
  assert.equal(timers[0].delay, 5 * 60 * 1000);
  await timers[0].callback();
  assert.deepEqual(logs, [`[billing:scrub] scheduled pass failed: ${safeDatabaseError({ code: 'ENOENT' })}`]);
  assert.equal(timers[1].delay, 24 * 60 * 60 * 1000);
});

test('scheduled scrub remains available for a recognized production identity', t => {
  const timers = [];
  t.mock.method(global, 'setTimeout', (callback, delay) => {
    timers.push({ callback, delay });
    return { unref() {} };
  });
  startScheduledScrub({ ...env(), PROBE_ENVIRONMENT: 'production', PROBE_STAGING: undefined,
    RENDER: '1', RENDER_SERVICE_NAME: 'probe' });
  assert.equal(timers[0].delay, 5 * 60 * 1000);
});

test('readiness refuses mismatched identities and keys, missing secrets and activation', () => {
  for (const patch of [{ PROBE_ENVIRONMENT: '' }, { STRIPE_SECRET_KEY: 'sk_live_example' },
    { STRIPE_SECRET_KEY: 'pk_test_example' }, { ZYTE_API_KEY: '' },
    { PAID_INFRA_ENABLED: '1' }, { DATABASE_URL: '' }]) {
    assert.throws(() => validateEnvironment({ ...env(), ...patch }));
  }
  assert.equal(validateEnvironment(env()).max, 1);
});

test('setup preflight allows recognized production only with execution switches disabled', () => {
  const production = { ...env(), PROBE_ENVIRONMENT: 'production', PROBE_STAGING: undefined,
    RENDER: '1', RENDER_SERVICE_NAME: 'probe', RENDER_GIT_COMMIT: 'a'.repeat(40),
    STRIPE_SECRET_KEY: 'sk_live_example' };
  assert.equal(setupIdentityAllowed(production), true);
  assert.equal(validateEnvironment(production).max, 1);
  for (const name of ['PAID_INFRA_ENABLED', 'PAID_PREPAID_ENABLED', 'PAID_CHECKOUT_ENABLED', 'PAID_CAPTURE_ENABLED']) {
    assert.equal(setupIdentityAllowed({ ...production, [name]: '1' }), false, name);
  }
  assert.equal(setupIdentityAllowed({ ...production, RENDER_SERVICE_NAME: 'probe-staging' }), false);
  assert.throws(() => validateEnvironment({ ...production, STRIPE_SECRET_KEY: 'sk_test_example' }));
});

test('pasted connection formatting is handled without exposing the input', () => {
  const uri = 'postgresql://fixture:example-password@pooler.example.test:5432/postgres';
  const expected = connectionOptions({ DATABASE_URL: uri }).connectionString;
  for (const value of [` ${uri}\r\n`, `"${uri}"`, `'${uri}'`]) {
    assert.equal(connectionOptions({ DATABASE_URL: value }).connectionString, expected);
  }
  for (const value of ['*', 'example-password', `DATABASE_URL=${uri}`, `psql "${uri}"`,
    `jdbc:${uri}`, uri.replace('example-password', 'secret password'),
    uri.replace(':5432', ':not-a-port')]) {
    assert.throws(() => connectionOptions({ DATABASE_URL: value }), error =>
      !error.message.includes('example-password') && !error.message.includes('secret password') &&
      error.message.startsWith('DATABASE_URL '));
  }
});

test('client TLS requires encryption and certificate authorization regardless of backend TLS', () => {
  assert.equal(hasVerifiedTls({ connection: { stream: { encrypted: true, authorized: true } } }), true);
  for (const stream of [{ encrypted: true, authorized: false }, { encrypted: false, authorized: true }, {}]) {
    assert.equal(hasVerifiedTls({ connection: { stream } }), false);
  }
  assert.equal(hasVerifiedTls({}), false);
});

test('connection uses session pooler with mandatory verified TLS and bounded timeouts', () => {
  const options = connectionOptions({ ...env(), DATABASE_URL: `${env().DATABASE_URL}?sslmode=no-verify&sslrootcert=ignored&ssl=false` });
  assert.equal(options.ssl.rejectUnauthorized, true);
  const url = new URL(options.connectionString);
  assert.equal(url.port, '5432');
  assert.equal(url.searchParams.has('sslmode'), false);
  assert.equal(url.searchParams.has('sslrootcert'), false);
  assert.equal(url.searchParams.has('ssl'), false);
  assert.equal(options.connectionTimeoutMillis, 10000);
  assert.equal(options.query_timeout, 10000);
  assert.throws(() => connectionOptions({ DATABASE_URL: 'https://example.test' }));
  assert.throws(() => connectionOptions({ DATABASE_URL: 'postgresql://u:[YOUR-PASSWORD]@host/db' }), /placeholder/);
});

test('database check uses only a read-only transaction and releases the connection', async () => {
  const queries = [];
  let released = false;
  const pool = { async connect() {
    return {
      connection: { stream: { encrypted: true, authorized: true } },
      async query(sql) {
        queries.push(sql);
        return { rows: [{ version: 170000, read_only: true, tls: true }] };
      },
      release() { released = true; },
    };
  } };
  assert.deepEqual(await checkDatabase(pool), { postgresMajor: 17, tls: true, readOnly: true });
  assert.equal(queries[0], 'BEGIN READ ONLY');
  assert.equal(queries[2], 'COMMIT');
  assert.equal(released, true);
});

test('insecure or failed database checks fail explicitly and release connections', async () => {
  for (const row of [{ version: 130000, read_only: true, tls: true },
    { version: 170000, read_only: true, tls: false }, { version: 170000, read_only: false, tls: true }]) {
    let released = false;
    await assert.rejects(checkDatabase({ async connect() {
      return { connection: { stream: { encrypted: row.tls, authorized: row.tls } },
        async query() { return { rows: [row] }; }, release() { released = true; } };
    } }), /requires/);
    assert.equal(released, true);
  }
  let released = false;
  await assert.rejects(checkDatabase({ async connect() {
    return { async query() { throw new Error('fixture failure'); }, release() { released = true; } };
  } }), /fixture failure/);
  assert.equal(released, true);
});
