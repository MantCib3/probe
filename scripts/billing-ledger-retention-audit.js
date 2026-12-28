'use strict';

async function auditLedgerRetention(pool, now = new Date()) {
  const asOf = new Date(now);
  if (!Number.isFinite(asOf.getTime())) throw new Error('Invalid audit time.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const result = await client.query(`SELECT source, count(*)::int AS age_eligible
      FROM (
        SELECT 'ledger' AS source, created_at FROM probe_billing.ledger
        UNION ALL
        SELECT 'credit_entries' AS source, created_at FROM probe_billing.credit_entries
      ) records
      WHERE created_at < $1::timestamptz - interval '5 years'
      GROUP BY source ORDER BY source`, [asOf]);
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* preserve the audit error */ }
    throw error;
  } finally {
    client.release();
  }
}

async function runAudit(env = process.env) {
  const { resolvePaidIdentity } = require('../lib/deployment-identity');
  if (!resolvePaidIdentity(env)) throw new Error('Paid identity required.');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const { createPool } = require('../lib/billing/db');
  const pool = createPool(env);
  try {
    const rows = await auditLedgerRetention(pool);
    for (const source of ['ledger', 'credit_entries']) {
      const row = rows.find(candidate => candidate.source === source);
      console.log(`[billing:ledger-retention] source=${source} age_eligible=${row?.age_eligible || 0}`);
    }
    console.log('[billing:ledger-retention] dry-run only; no records deleted or modified');
    return rows;
  } finally {
    await pool.end();
  }
}

if (require.main === module) runAudit().catch(() => {
  console.error('[billing:ledger-retention] failed; verify DATABASE_URL and database access; details withheld');
  process.exitCode = 1;
});

module.exports = { auditLedgerRetention, runAudit };
