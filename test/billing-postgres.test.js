'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createPool } = require('../lib/billing/db');
const { migrate } = require('../scripts/billing-migrate');
const { checkAccounting, accountingCheckAllowed } = require('../scripts/billing-accounting-check');
const { runRecoveryFixtures } = require('../scripts/billing-recovery-check');

test('hosted accounting fixtures require exact staging identity and all spending gates off', () => {
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0',
    PAID_WORKER_ENABLED: '0', PAID_MONEY_PATH_VERIFIED: '0' };
  assert.equal(accountingCheckAllowed(env), true);
  for (const name of Object.keys(env)) {
    assert.equal(accountingCheckAllowed({ ...env, [name]: undefined }), false);
    assert.equal(accountingCheckAllowed({ ...env, [name]: name === 'PROBE_STAGING' ? '0' : '1' }), false);
  }
  assert.equal(accountingCheckAllowed({ ...env, RENDER: 'true', RENDER_SERVICE_NAME: 'probe' }), false);
  assert.equal(accountingCheckAllowed({ ...env, RENDER: 'true', RENDER_SERVICE_NAME: 'probe-staging', RENDER_GIT_COMMIT: 'a'.repeat(40) }), true);
  assert.equal(accountingCheckAllowed({ ...env, PROBE_ENVIRONMENT: 'production', PROBE_STAGING: undefined,
    RENDER: '1', RENDER_SERVICE_NAME: 'probe', RENDER_GIT_COMMIT: 'a'.repeat(40) }), false);
});

test('accounting preflight refuses populated ledgers and competing runs without writes', async () => {
  for (const blocked of ['populated', 'locked']) {
    const queries = [];
    const releases = [];
    const client = {
      connection: { stream: { encrypted: true, authorized: true } },
      async query(sql) {
        queries.push(sql);
        if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000, read_only: true }] };
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: blocked !== 'locked' }] };
        if (sql.includes('SELECT EXISTS')) return { rows: [{ populated: true }] };
        return { rows: [] };
      },
      release(discard) { releases.push(discard); },
    };
    const pool = { connect: async () => client, query: async () => assert.fail('Fixture writes must not start.') };
    await assert.rejects(checkAccounting(pool), blocked === 'populated' ? /empty guest ledger/ : /already running/);
    assert.equal(queries.some(sql => /INSERT|DELETE|UPDATE|CREATE/.test(sql)), false);
    assert.equal(queries.some(sql => sql.includes('pg_advisory_unlock')), blocked === 'populated');
    assert.equal(releases.at(-1), true);
  }
});

const localUri = process.env.PROBE_BILLING_TEST_DATABASE_URL;
test('real local PostgreSQL: fresh and historical billing schemas converge', {
  skip: !localUri && process.env.PROBE_REQUIRE_POSTGRES !== '1' && 'No dedicated local TLS PostgreSQL provided.',
}, async () => {
  assert.ok(localUri, 'Required PostgreSQL gate unavailable: configure a dedicated local TLS database.');
  const url = new URL(localUri);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Remote databases are forbidden in this test.');
  assert.match(url.pathname, /^\/probe_billing_test_[a-z0-9_]+$/, 'Use a dedicated test database.');
  const pool = createPool({ DATABASE_URL: localUri, DATABASE_CA_CERT_PATH: process.env.PROBE_BILLING_TEST_CA_PATH });
  const client = await pool.connect();
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  const read = file => fs.readFileSync(path.join(directory, file), 'utf8');
  const digest = sql => createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
  const snapshot = async () => Promise.all([
    `SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns
      WHERE table_schema='probe_billing' AND table_name='credit_purchases' ORDER BY column_name`,
    `SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='probe_billing.credit_purchases'::regclass ORDER BY conname`,
    `SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='probe_billing'
      AND tablename='credit_purchases' ORDER BY indexname`,
  ].map(async sql => (await client.query(sql)).rows));
  let baseline, baseline017;
  try {
    for (const kind of ['fresh', '017', '018', 'both']) {
      await client.query('BEGIN');
      try {
        await client.query('DROP SCHEMA IF EXISTS probe_billing CASCADE');
        for (const file of files.slice(0, 16)) await client.query(read(file));
        await client.query(`CREATE TABLE probe_billing.migrations
          (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
        for (const file of files.slice(0, 16)) {
          await client.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)', [file, digest(read(file))]);
        }
        if (kind !== 'fresh') {
          const number = kind === '018' ? '018' : '017';
          const legacy = fs.readFileSync(path.join(__dirname, 'fixtures', `legacy-billing-${number}.sql`), 'utf8');
          await client.query(legacy);
          await client.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
            [`${number}-pack-billing-country.sql`, digest(legacy)]);
          if (kind === 'both') {
            const old018 = fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy-billing-018.sql'), 'utf8');
            await client.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
              ['018-pack-billing-country.sql', digest(old018)]);
          }
        }
        const before019 = [];
        const wrappedClient = {
          connection: client.connection,
          release() {},
          async query(sql, values) {
            if (sql === 'BEGIN') return client.query('SAVEPOINT migration_test');
            if (sql === 'COMMIT') return client.query('RELEASE SAVEPOINT migration_test');
            if (sql === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT migration_test');
            if (sql === read('019-purchase-consent-evidence.sql')) before019.push(await snapshot());
            return client.query(sql, values);
          },
        };
        const testPool = { async connect() { return wrappedClient; } };
        await migrate(testPool);
        assert.equal(before019.length, 1);
        const final = await snapshot();
        if (kind === 'fresh') { baseline017 = before019[0]; baseline = final; }
        else {
          assert.deepEqual(before019[0], baseline017, `${kind} after 017`);
          assert.deepEqual(final, baseline, `${kind} after all migrations`);
        }
        await migrate(testPool);
        assert.deepEqual(await snapshot(), final);
      } finally {
        await client.query('ROLLBACK');
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
});

test('real local PostgreSQL: cap race, durable recovery, reconciliation and webhook accounting', {
  skip: !localUri && process.env.PROBE_REQUIRE_POSTGRES !== '1' && 'No dedicated local TLS PostgreSQL provided; hosted acceptance is separate.',
}, async t => {
  assert.ok(localUri, 'Required PostgreSQL gate unavailable: configure a dedicated local TLS database.');
  const url = new URL(localUri);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Remote databases are forbidden in this test.');
  assert.match(url.pathname, /^\/probe_billing_test_[a-z0-9_]+$/, 'Use a dedicated test database.');
  // Brief G: claimJob fail-closes when suppression is unconfigured, so
  // this gate configures an explicit empty fixture list (nobody
  // suppressed) instead of weakening the claim-time check. The hosted
  // accounting check keeps using the real environment and still fails
  // closed there if suppression is missing.
  const settings = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0', PAID_WORKER_ENABLED: '0',
    PAID_MONEY_PATH_VERIFIED: '0', PAID_USD_MONEY_PATH_VERIFIED: '0',
    SUPPRESSION_HMAC_KEY: 'fixture-only-key', SUPPRESSION_HASHES: '', SUPPRESSION_FILE: '' };
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => Object.entries(previous).forEach(([name, value]) => {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }));
  const pool = createPool({ DATABASE_URL: localUri,
    DATABASE_CA_CERT_PATH: process.env.PROBE_BILLING_TEST_CA_PATH });
  try {
    await migrate(pool);
    await migrate(pool);
    const result = await checkAccounting(pool);
    assert.equal(result.checks.length, 17);
    assert.equal(result.fixturesRemoved, true);
    assert.equal(result.database.readOnly, true);
    assert.equal(result.readOnly, undefined);
    const recovery = await runRecoveryFixtures(pool);
    assert.equal(recovery.checks.length, 12);
    assert.equal(recovery.fixturesRemoved, true);
    await t.test('source benchmark durable reservations, metadata and uncertain outcomes without customer writes', async () => {
      const before = (await pool.query('SELECT count(*)::integer AS count FROM probe_billing.guests')).rows[0].count;
      await require('./source-benchmark-fixture').runBenchmarkFixture(pool);
      await require('./source-benchmark-fixture').runBenchmarkRaceFixture(pool);
      await require('./source-benchmark-fixture').runBenchmarkInterruptionFixture(pool);
      await require('./source-benchmark-fixture').runBenchmarkLifecycleFixture(pool);
      assert.equal((await pool.query('SELECT count(*)::integer AS count FROM probe_billing.guests')).rows[0].count, before);
    });
  } finally {
    await pool.end();
  }
});
