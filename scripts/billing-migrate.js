'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createPool, transaction } = require('../lib/billing/db');
const { hasVerifiedTls, setupIdentityAllowed } = require('./billing-check');

async function migrate(pool) {
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(724196381)");
    const version = await client.query("SELECT current_setting('server_version_num')::integer AS version");
    if (!hasVerifiedTls(client) || version.rows[0]?.version < 140000) throw new Error('Verified database TLS and PostgreSQL 14+ required.');
    await client.query('CREATE SCHEMA IF NOT EXISTS probe_billing');
    await client.query('REVOKE ALL ON SCHEMA probe_billing FROM PUBLIC');
    await client.query(`CREATE TABLE IF NOT EXISTS probe_billing.migrations
      (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    await client.query('REVOKE ALL ON probe_billing.migrations FROM PUBLIC');
    const directory = path.join(__dirname, '..', 'migrations', 'billing');
    const files = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
    const renamedMigration = '018-pack-billing-country.sql';
    const renamedHashes = [
      '3e117944bf58a0b93bde843ccb715114d33d5588898d9224713afa348abef227',
      'bbb5620de6e2028cda7bcba4437da42f95dbca31581ab3c246a083987e36a3f2',
    ];
    async function legacySchemaMatches() {
      const schema = await client.query(`SELECT
        (SELECT count(*) FROM information_schema.columns
          WHERE table_schema='probe_billing' AND table_name='credit_purchases'
            AND (column_name,data_type,is_nullable) IN
              (('selected_country','text','YES'),('verified_us_state','text','YES'))
        ) AS columns,
        (SELECT count(*) FROM pg_constraint
          WHERE conrelid='probe_billing.credit_purchases'::regclass
            AND (conname,pg_get_constraintdef(oid)) IN (
              ('credit_purchases_selected_country_check',
               'CHECK ((selected_country = ANY (ARRAY[''AU''::text, ''NZ''::text, ''US''::text])))'),
              ('credit_purchases_verified_us_state_check',
               'CHECK ((verified_us_state = ANY (ARRAY[''AL''::text, ''AK''::text, ''AZ''::text, ''AR''::text, ''CA''::text, ''CO''::text, ''CT''::text, ''DE''::text, ''DC''::text, ''FL''::text, ''GA''::text, ''HI''::text, ''ID''::text, ''IL''::text, ''IN''::text, ''IA''::text, ''KS''::text, ''KY''::text, ''LA''::text, ''ME''::text, ''MD''::text, ''MA''::text, ''MI''::text, ''MN''::text, ''MS''::text, ''MO''::text, ''MT''::text, ''NE''::text, ''NV''::text, ''NH''::text, ''NJ''::text, ''NM''::text, ''NY''::text, ''NC''::text, ''ND''::text, ''OH''::text, ''OK''::text, ''OR''::text, ''PA''::text, ''RI''::text, ''SC''::text, ''SD''::text, ''TN''::text, ''TX''::text, ''UT''::text, ''VT''::text, ''VA''::text, ''WA''::text, ''WV''::text, ''WI''::text, ''WY''::text])))'),
              ('credit_purchases_review_reason_check',
               'CHECK (((review_reason IS NULL) OR (review_reason = ANY (ARRAY[''cap_exceeded''::text, ''billing_address_invalid''::text]))))')
            )
        ) AS constraints,
        (SELECT count(*) FROM pg_indexes
          WHERE schemaname='probe_billing' AND tablename='credit_purchases'
            AND (indexname,indexdef) IN (
              ('credit_purchases_parked_sweep',
               'CREATE INDEX credit_purchases_parked_sweep ON probe_billing.credit_purchases USING btree (parked_at) WHERE ((state = ''uncertain''::text) AND (review_reason = ANY (ARRAY[''cap_exceeded''::text, ''billing_address_invalid''::text])))'),
              ('credit_purchases_verified_us_state',
               'CREATE INDEX credit_purchases_verified_us_state ON probe_billing.credit_purchases USING btree (verified_us_state) WHERE (verified_us_state IS NOT NULL)')
            )
        ) AS indexes,
        (SELECT count(*) FROM information_schema.columns
          WHERE table_schema='probe_billing' AND table_name='credit_purchases'
            AND (column_name,data_type,is_nullable) IN (
              ('state_monitoring_alerted_at','timestamp with time zone','YES'),
              ('state_monitoring_alert_pending_at','timestamp with time zone','YES'),
              ('state_monitoring_alert_lease_token','uuid','YES'),
              ('state_monitoring_alert_lease_until','timestamp with time zone','YES')
            )
        ) AS alert_columns`);
      const row = schema.rows[0];
      return Number(row.columns) === 2 && Number(row.constraints) === 3 &&
        Number(row.indexes) === 2 && Number(row.alert_columns) === 0;
    }
    for (const version of files) {
      const sql = fs.readFileSync(path.join(directory, version), 'utf8');
      const canonical = sql.replace(/\r\n/g, '\n');
      const digest = value => crypto.createHash('sha256').update(value).digest('hex');
      const hash = digest(canonical);
      const prior = await client.query('SELECT sha256 FROM probe_billing.migrations WHERE version=$1', [version]);
      if (version === '017-pack-billing-country.sql') {
        const renamed = await client.query('SELECT sha256 FROM probe_billing.migrations WHERE version=$1',
          [renamedMigration]);
        if (renamed.rowCount) {
          if (!renamedHashes.includes(renamed.rows[0].sha256)) {
            const error = new Error('Applied migration checksum or schema mismatch.');
            error.code = 'MIGRATION_CHECKSUM_MISMATCH';
            throw error;
          }
          if (!prior.rowCount) {
            if (!await legacySchemaMatches()) {
              const error = new Error('Applied migration checksum or schema mismatch.');
              error.code = 'MIGRATION_CHECKSUM_MISMATCH';
              throw error;
            }
            await client.query(`ALTER TABLE probe_billing.credit_purchases
              ADD COLUMN state_monitoring_alerted_at timestamptz,
              ADD COLUMN state_monitoring_alert_pending_at timestamptz,
              ADD COLUMN state_monitoring_alert_lease_token uuid,
              ADD COLUMN state_monitoring_alert_lease_until timestamptz`);
            await client.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
              [version, hash]);
          } else if (![hash, digest(canonical.replace(/\n/g, '\r\n'))].includes(prior.rows[0].sha256)) {
            const error = new Error('Applied migration checksum mismatch.');
            error.code = 'MIGRATION_CHECKSUM_MISMATCH';
            throw error;
          }
          continue;
        }
      }
      if (prior.rowCount) {
        // Older Windows runs recorded CRLF bytes; accept only the identical SQL with LF/CRLF endings.
        if (![hash, digest(canonical.replace(/\n/g, '\r\n'))].includes(prior.rows[0].sha256)) {
          const error = new Error('Applied migration checksum mismatch.');
          error.code = 'MIGRATION_CHECKSUM_MISMATCH';
          throw error;
        }
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)', [version, hash]);
    }
    return files.length;
  });
}
async function main() {
  if (!setupIdentityAllowed(process.env) || process.env.PAID_INFRA_ENABLED !== '0') {
    throw new Error('Recognized identity and disabled execution required.');
  }
  const pool = createPool();
  try { console.log(`[billing:migrate] verified ${await migrate(pool)} migration(s).`); }
  finally { await pool.end(); }
}
if (require.main === module) main().catch(() => {
  console.error('[billing:migrate] failed; connection/SQL details withheld. Check staging, TLS and migration history.');
  process.exitCode = 1;
});
module.exports = { migrate };
