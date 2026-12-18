'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { checkDatabase, connectionOptions, validateEnvironment, safeDatabaseError, hasVerifiedTls } = require('../scripts/billing-check');

const env = () => ({
  PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0',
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
  assert.equal(safeDatabaseError({ message: 'Run this check only on staging (PROBE_STAGING=1).' }),
    'Run this check only on staging (PROBE_STAGING=1).');
  assert.throws(() => connectionOptions({ DATABASE_URL: 'my-password-only' }), /connection URI/);
  assert.throws(() => connectionOptions({ DATABASE_URL: 'postgresql://u:%5BYOUR-PASSWORD%5D@host/db' }), /placeholder/);
});

test('readiness refuses production, live keys, missing secrets and activation', () => {
  for (const patch of [{ PROBE_STAGING: '' }, { STRIPE_SECRET_KEY: 'sk_live_example' },
    { STRIPE_SECRET_KEY: 'pk_test_example' }, { ZYTE_API_KEY: '' },
    { PAID_INFRA_ENABLED: '1' }, { DATABASE_URL: '' }]) {
    assert.throws(() => validateEnvironment({ ...env(), ...patch }));
  }
  assert.equal(validateEnvironment(env()).max, 1);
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
