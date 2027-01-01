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
    const old017Hashes = [
      '064fbdd8c9bb639bca8af2c04dc5f4b8f24f5b3b4e1cf07ac345e75db1aab0fb',
      '39639c3478ed9dd5c1f7fcefaad2bfd9799e7d516d66fe0f66ac58f4828bbdb9',
    ];
    function mismatch() {
      const error = new Error('Applied migration checksum or schema mismatch.');
      error.code = 'MIGRATION_CHECKSUM_MISMATCH';
      throw error;
    }
    async function legacySchemaMatches(hasAlerts) {
      const schema = await client.query(`SELECT
        (SELECT count(*) FROM information_schema.columns
          WHERE table_schema='probe_billing' AND table_name='credit_purchases'
            AND column_default IS NULL AND is_identity='NO' AND is_generated='NEVER'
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
            AND column_default IS NULL AND is_identity='NO' AND is_generated='NEVER'
            AND (column_name,data_type,is_nullable) IN (
              ('state_monitoring_alerted_at','timestamp with time zone','YES'),
              ('state_monitoring_alert_pending_at','timestamp with time zone','YES'),
              ('state_monitoring_alert_lease_token','uuid','YES'),
              ('state_monitoring_alert_lease_until','timestamp with time zone','YES')
            )
        ) AS alert_columns,
        (SELECT count(*) FROM information_schema.columns
          WHERE table_schema='probe_billing' AND table_name='credit_purchases'
            AND column_name IN ('billing_us_state','state_monitoring_alerted_at',
              'state_monitoring_alert_pending_at','state_monitoring_alert_lease_token',
              'state_monitoring_alert_lease_until')
        ) AS conflicting_columns,
        (SELECT count(*) FROM pg_constraint
          WHERE conrelid='probe_billing.credit_purchases'::regclass
            AND conname='credit_purchases_billing_us_state_check'
        ) AS conflicting_constraints,
        (SELECT count(*) FROM pg_constraint
          WHERE conrelid='probe_billing.credit_purchases'::regclass AND conkey && ARRAY(
            SELECT attnum FROM pg_attribute WHERE attrelid='probe_billing.credit_purchases'::regclass
              AND attname IN ('selected_country','verified_us_state','review_reason'))
        ) AS related_constraints,
        (SELECT count(DISTINCT i.indexrelid) FROM pg_index i
          JOIN pg_depend d ON d.objid=i.indexrelid AND d.refobjid=i.indrelid
          JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
          WHERE i.indrelid='probe_billing.credit_purchases'::regclass
            AND a.attname IN ('selected_country','verified_us_state')
        ) AS related_indexes,
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='probe_billing' AND c.relname='credit_purchases_billing_us_state'
        ) AS conflicting_indexes`);
      const row = schema.rows[0];
      return Number(row.columns) === 2 && Number(row.constraints) === 3 &&
        Number(row.indexes) === 2 && Number(row.alert_columns) === (hasAlerts ? 4 : 0) &&
        Number(row.conflicting_columns) === (hasAlerts ? 4 : 0) &&
        Number(row.conflicting_constraints) === 0 && Number(row.conflicting_indexes) === 0 &&
        Number(row.related_constraints) === 3 && Number(row.related_indexes) === 1;
    }
    async function upgradeLegacy(hasAlerts) {
      if (!await legacySchemaMatches(hasAlerts)) mismatch();
      await client.query(`ALTER TABLE probe_billing.credit_purchases
        RENAME COLUMN verified_us_state TO billing_us_state`);
      await client.query(`ALTER TABLE probe_billing.credit_purchases
        RENAME CONSTRAINT credit_purchases_verified_us_state_check TO credit_purchases_billing_us_state_check`);
      await client.query(`ALTER INDEX probe_billing.credit_purchases_verified_us_state
        RENAME TO credit_purchases_billing_us_state`);
      await client.query(`ALTER TABLE probe_billing.credit_purchases
        DROP CONSTRAINT credit_purchases_review_reason_check`);
      await client.query(`ALTER TABLE probe_billing.credit_purchases
        ADD CONSTRAINT credit_purchases_review_reason_check
        CHECK (review_reason IS NULL OR review_reason IN
          ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable'))`);
      await client.query('DROP INDEX probe_billing.credit_purchases_parked_sweep');
      await client.query(`CREATE INDEX credit_purchases_parked_sweep
        ON probe_billing.credit_purchases(parked_at)
        WHERE state = 'uncertain' AND review_reason IN
          ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable')`);
      if (!hasAlerts) {
        await client.query(`ALTER TABLE probe_billing.credit_purchases
          ADD COLUMN state_monitoring_alerted_at timestamptz,
          ADD COLUMN state_monitoring_alert_pending_at timestamptz,
          ADD COLUMN state_monitoring_alert_lease_token uuid,
          ADD COLUMN state_monitoring_alert_lease_until timestamptz`);
      }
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
          if (!renamedHashes.includes(renamed.rows[0].sha256)) mismatch();
          if (!prior.rowCount) {
            await upgradeLegacy(false);
            await client.query('INSERT INTO probe_billing.migrations(version,sha256) VALUES($1,$2)',
              [version, hash]);
          } else if (old017Hashes.includes(prior.rows[0].sha256)) {
            await upgradeLegacy(true);
            await client.query('UPDATE probe_billing.migrations SET sha256=$2 WHERE version=$1', [version, hash]);
          } else if (![hash, digest(canonical.replace(/\n/g, '\r\n'))].includes(prior.rows[0].sha256)) mismatch();
          continue;
        }
        if (prior.rowCount && old017Hashes.includes(prior.rows[0].sha256)) {
          await upgradeLegacy(true);
          await client.query('UPDATE probe_billing.migrations SET sha256=$2 WHERE version=$1', [version, hash]);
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
