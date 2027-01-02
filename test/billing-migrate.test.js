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
const legacy017File = path.join(__dirname, 'fixtures', 'legacy-billing-017.sql');
const digest = value => createHash('sha256').update(value).digest('hex');
const migrationCount = () => fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).length;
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
    assert.equal(await migrate(pool), migrationCount());
    assert.equal(pool.queries.some(query => query.sql.startsWith('INSERT INTO probe_billing.migrations')), false);
    assert.equal(pool.queries.some(query => query.sql.includes('ALTER TABLE probe_billing.collections')), false);
    assert.equal(pool.queries.some(query => query.sql === 'COMMIT'), true);
  }
});

test('empty embedded Postgres applies 001–017 and 019 in order and reapplying is a no-op', { timeout: 300000 }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  assert.deepEqual(files.map(name => name.slice(0, 3)),
    [...Array.from({ length: 17 }, (_, index) => String(index + 1).padStart(3, '0')), '019', '020']);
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
  assert.equal(await migrate(pool), migrationCount());
  const first = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.deepEqual(executed, files);
  assert.equal(await migrate(pool), migrationCount());
  const second = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.deepEqual(executed, files);
  assert.deepEqual(second.rows, first.rows);
});

test('migration runner applies 016, 017 and 019 after 001–015 once and preserves checksums', { timeout: 300000 }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  assert.equal(files.length, migrationCount());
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
  assert.equal(await migrate(pool), migrationCount());
  const first = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.equal(await migrate(pool), migrationCount());
  const second = await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version');
  assert.deepEqual(executions, newSql);
  assert.deepEqual(second.rows, first.rows);
  for (let i = 15; i < files.length; i++) {
    assert.deepEqual(first.rows[i], { version: files[i], sha256: digest(newSql[i - 15].replace(/\r\n/g, '\n')) });
  }
});

test('staging with 019 already applied upgrades 017 without changing consent evidence or history', { timeout: 300000 }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  const oldFiles = files.filter(file => !file.startsWith('017-') && !file.startsWith('020-'));
  const statements = new Map(files.map(file => [fs.readFileSync(path.join(directory, file), 'utf8'), file]));
  for (const file of oldFiles) await db.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
  await db.exec(`CREATE TABLE probe_billing.migrations
    (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const file of oldFiles) {
    const sql = fs.readFileSync(path.join(directory, file), 'utf8').replace(/\r\n/g, '\n');
    await db.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)', [file, digest(sql)]);
  }
  const guest = '00000000-0000-4000-8000-000000000001';
  const purchase = '00000000-0000-4000-8000-000000000002';
  const hash = 'a'.repeat(64);
  await db.query('INSERT INTO probe_billing.guests(id,token_hash,csrf_hash) VALUES($1,$2,$2)', [guest, hash]);
  await db.query(`INSERT INTO probe_billing.credit_purchases
    (id,guest_id,state,credits,amount_cents,consent_version,consent_hash,terms_revision,consented_at)
    VALUES($1,$2,'pending',1,100,'v1',$3,'terms-v1','2025-01-01T00:00:00Z')`, [purchase, guest, hash]);
  const history = (await db.query('SELECT version,sha256,applied_at FROM probe_billing.migrations ORDER BY version')).rows;
  const evidence = (await db.query('SELECT consent_hash,terms_revision,consented_at FROM probe_billing.credit_purchases')).rows;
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
  assert.equal(await migrate(pool), migrationCount());
  assert.deepEqual(executed, files.filter(file => file.startsWith('017-') || file.startsWith('020-')));
  const after = (await db.query('SELECT version,sha256,applied_at FROM probe_billing.migrations ORDER BY version')).rows;
  assert.deepEqual(after.filter(row => !row.version.startsWith('017-') && !row.version.startsWith('020-')), history);
  assert.equal(after.find(row => row.version === '017-pack-billing-country.sql').sha256,
    digest(fs.readFileSync(path.join(directory, '017-pack-billing-country.sql'), 'utf8').replace(/\r\n/g, '\n')));
  assert.deepEqual((await db.query('SELECT consent_hash,terms_revision,consented_at FROM probe_billing.credit_purchases')).rows, evidence);
  await db.query("UPDATE probe_billing.credit_purchases SET selected_country='US',billing_us_state='CA' WHERE id=$1", [purchase]);
  await assert.rejects(db.query("UPDATE probe_billing.credit_purchases SET terms_revision=NULL WHERE id=$1", [purchase]));
  await assert.rejects(db.query("UPDATE probe_billing.credit_purchases SET selected_country='XX' WHERE id=$1", [purchase]));
  assert.equal(await migrate(pool), migrationCount());
  assert.deepEqual(executed, files.filter(file => file.startsWith('017-') || file.startsWith('020-')));
  assert.deepEqual((await db.query('SELECT version,sha256,applied_at FROM probe_billing.migrations ORDER BY version')).rows, after);
});

test('substantive migration checksum changes still fail and roll back', async () => {
  const pool = fixture('lf', true);
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  assert.equal(pool.queries.some(query => query.sql === 'ROLLBACK'), true);
  assert.equal(pool.queries.some(query => query.sql === 'COMMIT'), false);
});

async function legacyPool(t, legacyVersion = '018', corruptSchema = false, checksumStyle = 'lf', failRename = false) {
  const db = new PGlite();
  const before019 = [];
  t.after(() => db.close());
  const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  for (const file of files.slice(0, 16)) await db.exec(fs.readFileSync(path.join(directory, file), 'utf8'));
  const oldSql = fs.readFileSync(legacyVersion === '017' ? legacy017File : legacy018File, 'utf8');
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
    [`${legacyVersion}-pack-billing-country.sql`, digest(checksumSql)]);
  if (corruptSchema) await db.exec('DROP INDEX probe_billing.credit_purchases_verified_us_state');
  const client = {
    connection: { stream: { encrypted: true, authorized: true } }, release() {},
    async query(sql, values) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
      if (sql.includes("current_setting('server_version_num')")) return { rows: [{ version: 170000 }], rowCount: 1 };
      if (failRename && sql.includes('RENAME CONSTRAINT credit_purchases_verified_us_state_check')) throw new Error('injected failure');
      if (sql === fs.readFileSync(path.join(directory, '019-purchase-consent-evidence.sql'), 'utf8')) {
        before019.push(await schemaSnapshot(db));
      }
      if (sql.includes(';\n')) {
        await db.exec(sql);
        return { rows: [], rowCount: 0 };
      }
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length
        : result.affectedRows ?? result.rows.length };
    },
  };
  return { db, before019, pool: { async connect() { return client; } } };
}
async function schemaSnapshot(db) {
  const queries = [
    `SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns
      WHERE table_schema='probe_billing' AND table_name='credit_purchases' ORDER BY column_name`,
    `SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='probe_billing.credit_purchases'::regclass ORDER BY conname`,
    `SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='probe_billing'
      AND tablename='credit_purchases' ORDER BY indexname`,
  ];
  return Promise.all(queries.map(async sql => (await db.query(sql)).rows));
}
test('renamed 017 accepts only exact legacy 018 history and completes the alert schema', { timeout: 300000 }, async t => {
  const oldSql = fs.readFileSync(legacy018File, 'utf8');
  assert.equal(digest(oldSql), '3e117944bf58a0b93bde843ccb715114d33d5588898d9224713afa348abef227');
  assert.equal(digest(oldSql.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')),
    'bbb5620de6e2028cda7bcba4437da42f95dbca31581ab3c246a083987e36a3f2');
  for (const style of ['lf', 'crlf']) {
    const { db, pool } = await legacyPool(t, '018', false, style);
    assert.equal(await migrate(pool), migrationCount());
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
    await db.exec(`DROP INDEX probe_billing.credit_purchases_billing_us_state;
      CREATE INDEX credit_purchases_billing_us_state
        ON probe_billing.credit_purchases(billing_us_state DESC)
        WHERE billing_us_state IS NOT NULL;`);
    assert.equal(await migrate(pool), migrationCount());
  }
});
test('renamed 017 rejects an exact legacy 018 checksum if its schema differs', { timeout: 300000 }, async t => {
  const { db, pool } = await legacyPool(t, '018', true);
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  const history = await db.query('SELECT version FROM probe_billing.migrations');
  assert.ok(history.rows.some(row => row.version === '018-pack-billing-country.sql'));
  assert.equal(history.rows.some(row => row.version === '017-pack-billing-country.sql'), false);
});
test('renamed 017 rejects a nonmatching legacy 018 checksum', { timeout: 300000 }, async t => {
  const { db, pool } = await legacyPool(t, '018', false, 'invalid');
  await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  const history = await db.query('SELECT version FROM probe_billing.migrations');
  assert.equal(history.rows.some(row => row.version === '017-pack-billing-country.sql'), false);
});

test('fresh, legacy 017 and legacy 018 converge to the same schema and preserve data', { timeout: 300000 }, async t => {
  const old017 = fs.readFileSync(legacy017File, 'utf8');
  assert.equal(digest(old017), '064fbdd8c9bb639bca8af2c04dc5f4b8f24f5b3b4e1cf07ac345e75db1aab0fb');
  assert.equal(digest(old017.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')),
    '39639c3478ed9dd5c1f7fcefaad2bfd9799e7d516d66fe0f66ac58f4828bbdb9');
  let baseline, baseline017;
  for (const [version, style] of [['fresh', 'lf'], ['017', 'lf'], ['017', 'crlf'], ['018', 'lf'], ['018', 'crlf'], ['both', 'lf'], ['both', 'crlf']]) {
    const { db, pool, before019 } = await legacyPool(t, ['fresh', 'both'].includes(version) ? '017' : version, false, style);
    if (version === 'both') {
      const old018 = fs.readFileSync(legacy018File, 'utf8').replace(/\r\n/g, '\n');
      await db.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
        ['018-pack-billing-country.sql', digest(style === 'crlf' ? old018.replace(/\n/g, '\r\n') : old018)]);
    }
    if (version === 'fresh') {
      await db.exec(`DROP INDEX probe_billing.credit_purchases_verified_us_state;
        ALTER TABLE probe_billing.credit_purchases DROP COLUMN verified_us_state, DROP COLUMN selected_country,
          DROP COLUMN state_monitoring_alerted_at, DROP COLUMN state_monitoring_alert_pending_at,
          DROP COLUMN state_monitoring_alert_lease_token, DROP COLUMN state_monitoring_alert_lease_until;
        ALTER TABLE probe_billing.credit_purchases DROP CONSTRAINT credit_purchases_review_reason_check;
        ALTER TABLE probe_billing.credit_purchases ADD CONSTRAINT credit_purchases_review_reason_check
          CHECK (review_reason IS NULL OR review_reason IN ('cap_exceeded'));
        DELETE FROM probe_billing.migrations WHERE version='017-pack-billing-country.sql';`);
    } else {
      const guest = '00000000-0000-4000-8000-000000000001';
      const purchase = '00000000-0000-4000-8000-000000000002';
      await db.query('INSERT INTO probe_billing.guests(id,token_hash,csrf_hash) VALUES($1,$2,$2)', [guest, 'a'.repeat(64)]);
      await db.query(`INSERT INTO probe_billing.credit_purchases
        (id,guest_id,state,credits,amount_cents,selected_country,verified_us_state,consent_version)
        VALUES($1,$2,'pending',1,100,'US','CA','v1')`, [purchase, guest]);
    }
    await migrate(pool);
    const snapshot = await schemaSnapshot(db);
    assert.equal(before019.length, 1);
    const reasonCheck = before019[0][1].find(row => row.conname === 'credit_purchases_review_reason_check');
    assert.match(reasonCheck.definition, /expired_paid/);
    assert.match(reasonCheck.definition, /config_unavailable/);
    if (!baseline) { baseline = snapshot; baseline017 = before019[0]; }
    else {
      assert.deepEqual(before019[0], baseline017, `after 017: ${version} ${style}`);
      assert.deepEqual(snapshot, baseline, `final: ${version} ${style}`);
    }
    if (version !== 'fresh') {
      assert.equal((await db.query('SELECT billing_us_state FROM probe_billing.credit_purchases')).rows[0].billing_us_state, 'CA');
    }
    const history = (await db.query("SELECT sha256 FROM probe_billing.migrations WHERE version='017-pack-billing-country.sql'")).rows[0];
    assert.equal(history.sha256, digest(fs.readFileSync(path.join(directory, '017-pack-billing-country.sql'), 'utf8').replace(/\r\n/g, '\n')));
    await migrate(pool);
  }
});

test('combined legacy history rejects unknown 018 checksum or old 017 schema drift', { timeout: 300000 }, async t => {
  for (const corrupt of [false, true]) {
    const { db, pool } = await legacyPool(t, '017', corrupt);
    const old018 = fs.readFileSync(legacy018File, 'utf8');
    await db.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
      ['018-pack-billing-country.sql', corrupt ? digest(old018) : digest(`${old018}changed`)]);
    const before = await schemaSnapshot(db);
    const history = (await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version')).rows;
    await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
    assert.deepEqual(await schemaSnapshot(db), before);
    assert.deepEqual((await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version')).rows, history);
  }
});

test('legacy 017 rejects unknown checksum or drift without changing history', { timeout: 300000 }, async t => {
  for (const [corrupt, style] of [[true, 'lf'], [false, 'invalid']]) {
    const { db, pool } = await legacyPool(t, '017', corrupt, style);
    const before = await schemaSnapshot(db);
    const history = (await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version')).rows;
    await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
    assert.deepEqual(await schemaSnapshot(db), before);
    assert.deepEqual((await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version')).rows, history);
  }
});

test('legacy schemas reject altered column defaults and unexpected alert columns', { timeout: 300000 }, async t => {
  for (const [version, sql] of [
    ['017', "ALTER TABLE probe_billing.credit_purchases ALTER COLUMN verified_us_state SET DEFAULT 'CA'"],
    ['017', "ALTER TABLE probe_billing.credit_purchases ALTER COLUMN state_monitoring_alerted_at SET DEFAULT now()"],
    ['018', 'ALTER TABLE probe_billing.credit_purchases ADD COLUMN state_monitoring_alerted_at text'],
    ['018', 'ALTER TABLE probe_billing.credit_purchases ADD CONSTRAINT unexpected_state_check CHECK (verified_us_state IS NULL)'],
    ['018', 'CREATE INDEX unexpected_state_index ON probe_billing.credit_purchases(verified_us_state)'],
  ]) {
    const { db, pool } = await legacyPool(t, version);
    await db.exec(sql);
    const before = await schemaSnapshot(db);
    await assert.rejects(migrate(pool), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
    assert.deepEqual(await schemaSnapshot(db), before);
  }
});

test('legacy rename failure rolls back schema and migration history', { timeout: 300000 }, async t => {
  for (const version of ['017', '018']) {
    const { db, pool } = await legacyPool(t, version, false, 'lf', true);
    const before = await schemaSnapshot(db);
    const history = (await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version')).rows;
    await assert.rejects(migrate(pool), /injected failure/);
    assert.deepEqual(await schemaSnapshot(db), before);
    assert.deepEqual((await db.query('SELECT version,sha256 FROM probe_billing.migrations ORDER BY version')).rows, history);
  }
});
