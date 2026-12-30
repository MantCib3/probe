'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { migrate } = require('../scripts/billing-migrate');
const { PGlite } = require('@electric-sql/pglite');

const directory = path.join(__dirname, '..', 'migrations', 'billing');
const digest = value => createHash('sha256').update(value).digest('hex');
function fixture(style, changed = false) {
  const queries = [];
  const client = { connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }], rowCount: 1 };
      if (sql.startsWith('SELECT sha256')) {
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

test('empty embedded Postgres applies 001–016 and 019 in order and reapplying is a no-op', { timeout: 300000 }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  assert.deepEqual(files.map(name => name.slice(0, 3)),
    [...Array.from({ length: 16 }, (_, index) => String(index + 1).padStart(3, '0')), '019']);
  const statements = new Map(files.map(file => [fs.readFileSync(path.join(directory, file), 'utf8'), file]));
  const executed = [];
  const client = {
    connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }] };
      if (statements.has(sql)) {
        executed.push(statements.get(sql));
        await db.exec(sql);
        return { rows: [], rowCount: 0 };
      }
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length : result.affectedRows ?? result.rows.length };
    },
  };
  const pool = { async connect() { return client; } };
  assert.equal(await migrate(pool), 17);
  const first = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.deepEqual(executed, files);
  assert.equal(await migrate(pool), 17);
  const second = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.deepEqual(executed, files);
  assert.deepEqual(second.rows, first.rows);
});

test('migration runner applies 016 and 019 after 001–015 once and preserves checksums', { timeout: 300000 }, async t => {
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
  const pending = files.slice(15).map(file => fs.readFileSync(path.join(directory, file), 'utf8'));
  let executions = 0;
  const client = {
    connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }] };
      if (pending.includes(sql)) { executions++; await db.exec(sql); return { rows: [], rowCount: 0 }; }
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length : result.affectedRows ?? result.rows.length };
    },
  };
  const pool = { async connect() { return client; } };
  assert.equal(await migrate(pool), 17);
  const first = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.equal(await migrate(pool), 17);
  const second = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.equal(executions, 2);
  assert.deepEqual(second.rows, first.rows);
  assert.deepEqual(first.rows.slice(15), files.slice(15).map((version, index) =>
    ({ version, sha256: digest(pending[index].replace(/\r\n/g, '\n')) })));
});
test('substantive migration checksum changes still fail and roll back', async () => {
  const pool = fixture('lf', true);
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  assert.equal(pool.queries.some(query => query.sql === 'ROLLBACK'), true);
  assert.equal(pool.queries.some(query => query.sql === 'COMMIT'), false);
});
