'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { auditLedgerRetention } = require('../scripts/billing-ledger-retention-audit');

test('five-year ledger eligibility audit is read-only and uses a strict calendar cutoff', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`CREATE SCHEMA probe_billing;
    CREATE TABLE probe_billing.ledger (created_at timestamptz NOT NULL);
    CREATE TABLE probe_billing.credit_entries (created_at timestamptz NOT NULL)`);
  const asOf = new Date('2026-12-28T12:00:00.000Z');
  const cutoff = new Date('2021-12-28T12:00:00.000Z');
  const older = new Date(cutoff.getTime() - 1000);
  const newer = new Date(cutoff.getTime() + 1000);
  await db.query('INSERT INTO probe_billing.ledger(created_at) VALUES($1),($2),($3)',
    [older, cutoff, newer]);
  await db.query('INSERT INTO probe_billing.credit_entries(created_at) VALUES($1),($2)',
    [older, newer]);

  const statements = [];
  const pool = {
    async connect() {
      return {
        async query(sql, values) {
          statements.push(sql.trim().replace(/\s+/g, ' ').toUpperCase());
          return db.query(sql, values);
        },
        release() {},
      };
    },
  };
  const counts = await auditLedgerRetention(pool, asOf);
  assert.deepEqual(counts, [
    { source: 'credit_entries', age_eligible: 1 },
    { source: 'ledger', age_eligible: 1 },
  ]);
  assert.equal(statements[0], 'BEGIN READ ONLY');
  assert.match(statements[1], /^SELECT SOURCE, COUNT\(\*\)::INT AS AGE_ELIGIBLE/);
  assert.equal(statements[2], 'COMMIT');
  assert.ok(statements.every(statement =>
    statement === 'BEGIN READ ONLY' || statement === 'COMMIT' || statement.startsWith('SELECT ')));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.ledger')).rows[0].n, 3);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.credit_entries')).rows[0].n, 2);
});
