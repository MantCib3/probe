'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { migrate } = require('../scripts/billing-migrate');
const { PGlite } = require('@electric-sql/pglite');

const directory = path.join(__dirname, '..', 'migrations', 'billing');
const legacy018File = path.join(__dirname, 'fixtures', 'legacy-billing-018.sql');
const digest = value => createHash('sha256').update(value).digest('hex');
function fixture(style, changed = false) {
  const queries = [];
  const client = { connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }], rowCount: 1 };
      if (sql.startsWith('SELECT sha256')) {
        if (values[0] === '018-pack-billing-country.sql') return { rows: [], rowCount: 0 };
        let content = fs.readFileSync(path.join(directory, values[0]), 'utf8').replace(/\r\n/g, '\n');
        if (style === 'crlf') content = content.replace(/\n/g, '\r\n');
        if (changed) content += '\nSELECT 1;\n';
        return { rows: [{ sha256: digest(content) }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    } };
  return { queries, async connect() { return client; } };
}
test('migration checks accept exact legacy LF/CRLF SQL without replaying or rewriting history', async () => {
  for (const style of ['lf','crlf']) {
    const pool = fixture(style);
    assert.equal(await migrate(pool), 17);
    assert.equal(pool.queries.some(query => query.sql.startsWith('INSERT INTO probe_billing.migrations')), false);
    assert.equal(pool.queries.some(query => query.sql.includes('ALTER TABLE probe_billing.collections')), false);
    assert.equal(pool.queries.some(query => query.sql === 'COMMIT'), true);
  }
});

test('migration runner applies 016 and 017 after 001–015 once and preserves checksums', { timeout: 300000 }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  assert.equal(files.length, 17);
  for (const file of files.slice(0, 15)) await db.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
  await db.exec(`CREATE TABLE probe_billing.migrations
    (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const file of files.slice(0, 15)) {
    const sql = fs.readFileSync(path.join(directory, file), 'utf8').replace(/\r\n/g, '\n');
    await db.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)', [file, digest(sql)]);
  }
  const newSql = files.slice(15).map(file => fs.readFileSync(path.join(directory, file), 'utf8'));
  const executions = [];
  const client = {
    connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }] };
      if (newSql.includes(sql)) { executions.push(sql); await db.exec(sql); return { rows: [], rowCount: 0 }; }
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length : result.affectedRows ?? result.rows.length };
    },
  };
  const pool = { async connect() { return client; } };
  assert.equal(await migrate(pool), 17);
  const first = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.equal(await migrate(pool), 17);
  const second = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.deepEqual(executions, newSql);
  assert.deepEqual(second.rows, first.rows);
  for (let i = 15; i < files.length; i++) {
    assert.deepEqual(first.rows[i], { version: files[i], sha256: digest(newSql[i - 15].replace(/\r\n/g, '\n')) });
  }
});
test('substantive migration checksum changes still fail and roll back', async () => {
  const pool = fixture('lf', true);
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  assert.equal(pool.queries.some(query => query.sql === 'ROLLBACK'), true);
  assert.equal(pool.queries.some(query => query.sql === 'COMMIT'), false);
});

async function legacy018Pool(t, corruptSchema = false, checksumStyle = 'lf') {
  const db = new PGlite();
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  for (const file of files.slice(0, 16)) await db.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
  const oldSql = fs.readFileSync(legacy018File, 'utf8');
  await db.exec(oldSql);
  await db.exec(`CREATE TABLE probe_billing.migrations
    (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const file of files.slice(0, 16)) {
    const sql = fs.readFileSync(path.join(directory, file), 'utf8').replace(/\r\n/g, '\n');
    await db.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
      [file, digest(sql)]);
  }
  const checksumSql = checksumStyle === 'crlf'
    ? oldSql.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
    : checksumStyle === 'invalid' ? `${oldSql}\nSELECT 1;\n` : oldSql.replace(/\r\n/g, '\n');
  await db.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
    ['018-pack-billing-country.sql', digest(checksumSql)]);
  if (corruptSchema) await db.exec('DROP INDEX probe_billing.credit_purchases_verified_us_state');
  const client = {
    connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }], rowCount: 1 };
      if (sql.includes(';\n')) {
        await db.exec(sql);
        return { rows: [], rowCount: 0 };
      }
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length
        : result.affectedRows ?? result.rows.length };
    },
  };
  return { db, pool: { async connect() { return client; } } };
}
test('renamed 017 accepts only exact legacy 018 history and completes the alert schema', { timeout: 300000 }, async t => {
  const oldSql = fs.readFileSync(legacy018File, 'utf8');
  assert.equal(digest(oldSql), '3e117944bf58a0b93bde843ccb715114d33d5588898d9224713afa348abef227');
  assert.equal(digest(oldSql.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')),
    'bbb5620de6e2028cda7bcba4437da42f95dbca31581ab3c246a083987e36a3f2');
  for (const style of ['lf', 'crlf']) {
    const { db, pool } = await legacy018Pool(t, false, style);
    assert.equal(await migrate(pool), 17);
    const history = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
    assert.ok(history.rows.some(row => row.version === '018-pack-billing-country.sql'));
    assert.ok(history.rows.some(row => row.version === '017-pack-billing-country.sql'));
    const columns = await db.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema='probe_billing' AND table_name='credit_purchases'
        AND column_name LIKE 'state_monitoring_alert_%' ORDER BY column_name`);
    assert.deepEqual(columns.rows.map(row => row.column_name), [
      'state_monitoring_alert_lease_token', 'state_monitoring_alert_lease_until',
      'state_monitoring_alert_pending_at', 'state_monitoring_alerted_at',
    ]);
    await db.exec(`DROP INDEX probe_billing.credit_purchases_verified_us_state;
      CREATE INDEX credit_purchases_verified_us_state
        ON probe_billing.credit_purchases(verified_us_state DESC)
        WHERE verified_us_state IS NOT NULL;`);
    assert.equal(await migrate(pool), 17);
  }
});
test('renamed 017 rejects an exact legacy 018 checksum if its schema differs', { timeout: 300000 }, async t => {
  const { db, pool } = await legacy018Pool(t, true);
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  const history = await db.query('SELECT version FROM probe_billing.migrations');
  assert.ok(history.rows.some(row => row.version === '018-pack-billing-country.sql'));
  assert.equal(history.rows.some(row => row.version === '017-pack-billing-country.sql'), false);
});
test('renamed 017 rejects a nonmatching legacy 018 checksum', { timeout: 300000 }, async t => {
  const { db, pool } = await legacy018Pool(t, false, 'invalid');
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  const history = await db.query('SELECT version FROM probe_billing.migrations');
  assert.equal(history.rows.some(row => row.version === '017-pack-billing-country.sql'), false);
});
