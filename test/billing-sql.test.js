'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Store } = require('../lib/billing/store');
const { CONSENT_VERSION } = require('../lib/billing/config');
const { saveStats } = require('../lib/billing/zyte-stats');
const { POLICY, saveAllocation } = require('../lib/billing/usage-allocation');
const { postAllocation } = require('../lib/billing/allocation-posting');
const { runSupplierAcceptance, CONFIRMATION } = require('../lib/billing/supplier-acceptance');
const { TERMS_HASH } = require('../lib/billing/acceptance');
const { createEliteAccess, createPgEliteStore } = require('../lib/elite-access');

const hash = value => createHash('sha256').update(value).digest('hex');
const pricing = { mode: 'http', ipType: 'automatic',
  features: ['httpResponseBody', 'httpResponseHeaders', 'customHttpRequestHeaders'] };

test('embedded PostgreSQL executes migration, legacy freeze and exact allocation posting SQL', { timeout: 300000 }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const client = {
    release() {},
    async query(sql, values) {
      const result = await db.query(sql, values);
      const bigints = result.fields.filter(field => field.dataTypeID === 20).map(field => field.name);
      const rows = result.rows.map(row => Object.fromEntries(Object.entries(row)
        .map(([key, value]) => [key, bigints.includes(key) && value !== null ? String(value) : value])));
      return { rows, rowCount: /^\s*SELECT/i.test(sql) ? rows.length : result.affectedRows ?? rows.length };
    },
  };
  const pool = { query: client.query, async connect() { return client; } };
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fs.readdir(directory)).filter(file => /^\d+.*\.sql$/.test(file)).sort();
  const usdMigration = migrations.findIndex(file => file.startsWith('006-'));
  assert.notEqual(usdMigration, -1);
  assert.equal(migrations.length, 16);
  for (const file of migrations.slice(0, usdMigration)) await db.exec(await fs.readFile(path.join(directory, file), 'utf8'));
  const legacy = randomUUID();
  const oldJob = randomUUID();
  const legacyTerminal = randomUUID();
  const legacyCeiling = randomUUID();
  const fallbackTerminal = randomUUID();
  const fallbackCeiling = randomUUID();
  const fallbackEmpty = randomUUID();
  await db.query(`INSERT INTO probe_billing.guests(id,token_hash,csrf_hash,debt_micros)
    VALUES($1,$2,$2,12345)`, [legacy, hash(legacy)]);
  await db.query(`INSERT INTO probe_billing.jobs
    (id,guest_id,request_key,source,rate,terms_hash,reservation_micros,state)
    VALUES($1,$2,$1,'LegacyFixture','{}',$3,1,'reconcile')`, [oldJob, legacy, hash('old terms')]);
  await db.query("INSERT INTO probe_billing.attempts(id,job_id,state) VALUES($1,$1,'uncertain')", [oldJob]);
  for (const [id, state, days] of [[legacyTerminal, 'absorbed', 8], [legacyCeiling, 'reconcile', 91]]) {
    await db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,username,target_url,result,rate,terms_hash,reservation_micros,state,created_at)
      VALUES($1,$2,$1,'LegacyScrubFixture','suppressed-fixture-1','https://example.test/fixture','{}','{"legacy":true}',$3,1,$4,now()-($5::int * interval '1 day'))`,
    [id, legacy, hash('old terms'), state, days]);
    await db.query(`INSERT INTO probe_billing.attempts(id,job_id,state,dispatch_evidence)
      VALUES($1,$2,'uncertain','{"legacy":true}')`, [randomUUID(), id]);
  }
  for (const [id, state, content] of [[fallbackTerminal, 'absorbed', 'fixture'],
    [fallbackCeiling, 'reconcile', 'fixture'], [fallbackEmpty, 'reconcile', null]]) {
    await db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,username,target_url,result,rate,terms_hash,reservation_micros,state,created_at)
      VALUES($1,$2,$1,'LegacyFallbackFixture',$3,CASE WHEN $3::text IS NULL THEN NULL ELSE 'https://example.test/fixture' END,
        CASE WHEN $3::text IS NULL THEN NULL ELSE '{}'::jsonb END,'{"legacy":true}',$4,1,$5,now()+interval '1 day')`,
    [id, legacy, content, hash('old terms'), state]);
  }
  await db.query(`INSERT INTO probe_billing.ledger(guest_id,job_id,kind,micros,supplier_micros)
    VALUES($1,$2,'absorbed',0,0)`, [legacy, legacyTerminal]);
  for (const file of migrations.slice(usdMigration)) await db.exec(await fs.readFile(path.join(directory, file), 'utf8'));
  assert.equal((await db.query("SELECT to_regclass('probe_elite.applications') AS name")).rows[0].name,
    'probe_elite.applications');

  await t.test('elite PostgreSQL store applies, approves, records a lane attempt and exports verified audit', async () => {
    const secret = 's'.repeat(40);
    const access = createEliteAccess({ enabled: true, secret, store: createPgEliteStore(() => pool) });
    const application = await access.submitApplication({ name: 'PGlite Applicant',
      organisation: 'Test Registry', purpose: 'Exercise the production SQL store.', acknowledged: true });
    assert.equal(application.status, 'applied');
    assert.equal((await access.transition(application.id, 'approve')).application.status, 'approved');
    const attempt = await access.beginAttempt({ token: application.token, lane: 'trace-archive',
      target: 'Alice', caps: { requests: 1, captures: 20 } });
    assert.equal((await attempt.finish('allowed', 'archive_lookup_completed')).allowed, true);
    const records = await access.exportAudit();
    assert.deepEqual(records.map(record => record.sequence), [1, 2, 3, 4]);
    assert.deepEqual(records.map(record => record.lane),
      ['application', 'operator', 'trace-archive', 'audit-export']);
    assert.equal(records[2].applicantId, application.id);
    assert.match(records[2].targetHandleHmac, /^[a-f0-9]{64}$/);
    assert.equal((await access.status(application.token)).status, 'approved');
  });

  await assert.rejects(db.query("UPDATE probe_elite.audit_records SET reason_code='changed' WHERE sequence=1"),
    /elite_audit_append_only/);
  await assert.rejects(db.query('TRUNCATE TABLE probe_elite.audit_records'), /elite_audit_append_only/);

  await t.test('legacy AUD values are preserved and frozen at database level', async () => {
    const row = (await db.query('SELECT * FROM probe_billing.guests WHERE id=$1', [legacy])).rows[0];
    assert.equal(row.currency, 'aud');
    assert.equal(row.debt_micros, 12345);
    for (const sql of [
      "UPDATE probe_billing.guests SET currency='usd' WHERE id=$1",
      'UPDATE probe_billing.guests SET debt_micros=0 WHERE id=$1',
      'DELETE FROM probe_billing.guests WHERE id=$1',
    ]) await assert.rejects(db.query(sql, [legacy]), /legacy_currency_frozen/);
    await assert.rejects(db.query("UPDATE probe_billing.attempts SET state='response' WHERE job_id=$1", [oldJob]), /legacy_currency_frozen/);
    await assert.rejects(db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,rate,terms_hash,reservation_micros,state)
      VALUES($1,$2,$1,'CrossCurrency','{}',$3,1,'queued')`, [randomUUID(), legacy, hash('terms')]), /foreign key/);
  });

  const owner = await new Store(pool).createGuest(hash(randomUUID()), hash(randomUUID()));
  const terms = hash('usd terms');
  const scrubIds = Array.from({ length: 4 }, () => randomUUID());
  await t.test('scrub respects finish time, ceiling and frozen legacy financial records', async () => {
    const ids = scrubIds;
    for (const [index, finishedDays, createdDays] of [[0, 8, 8], [1, 6, 6], [2, 1, 40], [3, 15, 15]]) {
      await db.query(`INSERT INTO probe_billing.jobs
        (id,guest_id,request_key,source,username,target_url,result,rate,terms_hash,reservation_micros,state,created_at,finished_at)
        VALUES($1,$2,$1,'ScrubFixture','suppressed-fixture-2','https://example.test/fixture','{}','{"fixture":true}',$3,1,'settled',
          now()-($4::int * interval '1 day'),now()-($5::int * interval '1 day'))`,
      [ids[index], owner, terms, createdDays, finishedDays]);
    }
    const store = new Store(pool);
    const usdAttempt = randomUUID();
    await db.query(`INSERT INTO probe_billing.attempts(id,job_id,state,dispatch_evidence)
      VALUES($1,$2,'uncertain','{"usd":true}')`, [usdAttempt, ids[0]]);
    const counts = await store.scrubExpiredJobs();
    assert.equal(counts.terminal, 3); assert.equal(counts.ceiling, 1); assert.equal(counts.delayed, 1);
    const rows = (await db.query('SELECT id,username,target_url,result,source,rate FROM probe_billing.jobs WHERE id=ANY($1::uuid[])',
      [[...ids, legacyTerminal, legacyCeiling]])).rows;
    for (const id of [ids[0], ids[3], legacyTerminal, legacyCeiling]) {
      const row = rows.find(item => item.id === id);
      assert.equal(row.username, null);
      assert.equal(row.target_url, null);
      assert.equal(row.result, null);
    }
    for (const id of [ids[0], ids[3], legacyTerminal, legacyCeiling]) {
      const row = rows.find(item => item.id === id);
      assert.equal(row.source, 'scrubbed');
      assert.deepEqual(row.rate, {});
    }
    assert.ok(rows.find(item => item.id === ids[1]).username);
    assert.ok(rows.find(item => item.id === ids[2]).username);
    const usdAttemptRow = (await db.query('SELECT dispatch_evidence FROM probe_billing.attempts WHERE id=$1',
      [usdAttempt])).rows[0];
    assert.equal(usdAttemptRow.dispatch_evidence, null);
    const legacyAttemptRows = (await db.query(`SELECT j.currency,a.dispatch_evidence FROM probe_billing.attempts a
      JOIN probe_billing.jobs j ON j.id=a.job_id WHERE j.id=ANY($1::uuid[])`,
    [[legacyTerminal, legacyCeiling]])).rows;
    assert.equal(legacyAttemptRows.length, 2);
    assert.ok(legacyAttemptRows.every(row => row.currency === 'aud' && row.dispatch_evidence?.legacy === true));
    assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.ledger WHERE job_id=$1', [legacyTerminal])).rows[0].n, 1);
    const secondScrub = await store.scrubExpiredJobs();
    assert.deepEqual([secondScrub.terminal, secondScrub.ceiling, secondScrub.delayed], [0, 0, 0]);
    await assert.rejects(db.query('UPDATE probe_billing.jobs SET reservation_micros=2 WHERE id=$1', [legacyTerminal]), /legacy_currency_frozen/);
    await assert.rejects(db.query("UPDATE probe_billing.jobs SET username='changed' WHERE id=$1", [legacyTerminal]), /legacy_currency_frozen/);
  });
  await t.test('legacy scrub falls back under 012 and propagates other errors', async () => {
    const currentFunction = (await db.query("SELECT pg_get_functiondef('probe_billing.freeze_legacy_job()'::regprocedure) AS definition")).rows[0].definition;
    const migration012 = await fs.readFile(path.join(directory, migrations.find(file => file.startsWith('012-'))), 'utf8');
    const oldFunction = migration012.match(/CREATE FUNCTION probe_billing\.freeze_legacy_job\(\)[\s\S]*?END \$\$;/)[0]
      .replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
    const store = new Store(pool);
    const now = new Date(Date.now() + 93 * 86400000);
    try {
      for (const [code, message] of [['P0001', 'another_error'], ['P0002', 'legacy_currency_frozen']]) {
        await db.exec(oldFunction.replaceAll("RAISE EXCEPTION 'legacy_currency_frozen';",
          `RAISE EXCEPTION '${message}' USING ERRCODE = '${code}';`));
        await assert.rejects(store.scrubExpiredJobs({ now }), error => error.code === code && error.message === message);
        const row = (await db.query('SELECT username,source FROM probe_billing.jobs WHERE id=$1', [fallbackTerminal])).rows[0];
        assert.deepEqual(row, { username: 'fixture', source: 'LegacyFallbackFixture' });
        const usd = (await db.query('SELECT username,source FROM probe_billing.jobs WHERE id=$1', [scrubIds[1]])).rows[0];
        assert.deepEqual(usd, { username: 'suppressed-fixture-2', source: 'ScrubFixture' });
      }
      await db.exec(oldFunction);
      const counts = await store.scrubExpiredJobs({ now });
      assert.deepEqual([counts.terminal, counts.ceiling], [3, 1]);
      const rows = (await db.query(`SELECT id,username,target_url,result,source,rate FROM probe_billing.jobs
        WHERE id=ANY($1::uuid[])`, [[fallbackTerminal, fallbackCeiling, fallbackEmpty]])).rows;
      assert.equal(rows.length, 3);
      for (const row of rows) {
        assert.equal(row.username, null);
        assert.equal(row.target_url, null);
        assert.equal(row.result, null);
        assert.equal(row.source, 'LegacyFallbackFixture');
        assert.deepEqual(row.rate, { legacy: true });
      }
      const secondScrub = await store.scrubExpiredJobs({ now });
      assert.deepEqual([secondScrub.terminal, secondScrub.ceiling, secondScrub.delayed], [0, 0, 0]);
    } finally {
      await db.exec(currentFunction);
    }
    const upgraded = await store.scrubExpiredJobs({ now });
    assert.deepEqual([upgraded.terminal, upgraded.ceiling], [1, 3]);
    const rows = (await db.query('SELECT source,rate FROM probe_billing.jobs WHERE id=ANY($1::uuid[])',
      [[fallbackTerminal, fallbackCeiling, fallbackEmpty, oldJob]])).rows;
    assert.equal(rows.length, 4);
    assert.ok(rows.every(row => row.source === 'scrubbed' && Object.keys(row.rate).length === 0));
    const secondUpgradedScrub = await store.scrubExpiredJobs({ now });
    assert.deepEqual([secondUpgradedScrub.terminal, secondUpgradedScrub.ceiling, secondUpgradedScrub.delayed], [0, 0, 0]);
  });
  await t.test('cancellation and absorption transitions stamp finish time', async () => {
    const store = new Store(pool);
    async function jobFor(state) {
      const guest = await store.createGuest(hash(randomUUID()), hash(randomUUID()));
      const id = randomUUID();
      const lease = randomUUID();
      await db.query('UPDATE probe_billing.guests SET reserved_micros=1 WHERE id=$1', [guest]);
      await db.query(`INSERT INTO probe_billing.jobs
        (id,guest_id,request_key,source,rate,terms_hash,reservation_micros,state,lease_id)
        VALUES($1,$2,$1,'AccountingFixture','{"synthetic":true}',$3,1,$4,$5)`,
      [id, guest, terms, state, lease]);
      return { id, guest_id: guest, reservation_micros: 1, lease_id: lease };
    }
    async function finished(id, state) {
      const row = (await db.query('SELECT state,finished_at FROM probe_billing.jobs WHERE id=$1', [id])).rows[0];
      assert.equal(row.state, state);
      assert.ok(row.finished_at);
    }
    const revoked = await jobFor('queued');
    await store.revoke(revoked.guest_id);
    await finished(revoked.id, 'cancelled');
    const unapproved = await jobFor('queued');
    assert.equal(await store.claimJob({ termsHash: terms }), null);
    await finished(unapproved.id, 'cancelled');
    const failed = await jobFor('leased');
    await db.query("INSERT INTO probe_billing.attempts(id,job_id,state) VALUES($1,$2,'started')", [randomUUID(), failed.id]);
    await store.finishJob(failed, { state: 'probe_error', result: { status: 'unknown' } });
    await finished(failed.id, 'absorbed');
    const reconciled = await jobFor('reconcile');
    await db.query("INSERT INTO probe_billing.attempts(id,job_id,state) VALUES($1,$2,'probe_error')", [randomUUID(), reconciled.id]);
    const previous = ['PROBE_STAGING', 'PAID_INFRA_ENABLED', 'PAID_WORKER_ENABLED',
      'PAID_MONEY_PATH_VERIFIED', 'PAID_USD_MONEY_PATH_VERIFIED'].map(name => [name, process.env[name]]);
    try {
      Object.assign(process.env, { PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0', PAID_WORKER_ENABLED: '0',
        PAID_MONEY_PATH_VERIFIED: '0', PAID_USD_MONEY_PATH_VERIFIED: '0' });
      await store.reconcileFixture({ sandboxFixture: true, jobId: reconciled.id, supplierMicros: 0,
        evidenceReference: 'fixture-usage-export:synthetic', providerReference: 'synthetic-provider',
        authoritative: true, disposition: 'not_billed' });
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
    await finished(reconciled.id, 'absorbed');
  });
  await db.query(`UPDATE probe_billing.guests SET state='active',consent_version=$2,terms_hash=$3,
    consent_at=now(),customer_id='cus_sql_fixture',payment_method_id='pm_sql_fixture',reserved_micros=6
    WHERE id=$1`, [owner, CONSENT_VERSION, terms]);
  await t.test('dispatch without durable hop evidence cannot be authorized twice', async () => {
    const dispatchStore = new Store(pool, { suppression: { suppressionConfigured: () => true, isSuppressed: () => false } });
    const dispatchGuest = await dispatchStore.createGuest(hash(randomUUID()), hash(randomUUID()));
    const dispatchTerms = hash('dispatch guard terms');
    await db.query(`UPDATE probe_billing.guests SET state='active',consent_version=$2,terms_hash=$3,
      consent_at=now(),customer_id='cus_dispatch_fixture',payment_method_id='pm_dispatch_fixture',
      reserved_micros=1 WHERE id=$1`, [dispatchGuest, CONSENT_VERSION, dispatchTerms]);
    const dispatchJob = randomUUID();
    await db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,username,target_url,rate,terms_hash,reservation_micros,state)
      VALUES($1,$2,$1,'DispatchGuardFixture','fixture','https://example.com/fixture','{}',$3,1,'queued')`,
    [dispatchJob, dispatchGuest, dispatchTerms]);
    const config = { termsHash: dispatchTerms };
    const job = await dispatchStore.claimJob(config);
    assert.equal(job.id, dispatchJob);
    await dispatchStore.authorizeAttempt(job, config);
    await assert.rejects(dispatchStore.authorizeAttempt(job, config), /attempt_already_dispatched/);
  });
  await t.test('recovery marks dispatched redirect requests uncertain with completion time', async () => {
    const recoveryStore = new Store(pool, { suppression: { suppressionConfigured: () => true, isSuppressed: () => false } });
    const recoveryGuest = await recoveryStore.createGuest(hash(randomUUID()), hash(randomUUID()));
    const recoveryTerms = hash('request recovery terms');
    await db.query(`UPDATE probe_billing.guests SET state='active',consent_version=$2,terms_hash=$3,
      consent_at=now(),customer_id='cus_request_recovery',payment_method_id='pm_request_recovery',
      reserved_micros=1 WHERE id=$1`, [recoveryGuest, CONSENT_VERSION, recoveryTerms]);
    const recoveryJobId = randomUUID();
    await db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,username,target_url,rate,terms_hash,reservation_micros,state)
      VALUES($1,$2,$1,'RequestRecoveryFixture','fixture','https://example.com/fixture',$3::jsonb,$4,1,'queued')`,
    [recoveryJobId, recoveryGuest, JSON.stringify({ maxRequests: 2 }), recoveryTerms]);
    const config = { termsHash: recoveryTerms };
    const job = await recoveryStore.claimJob(config);
    assert.equal(job.id, recoveryJobId);
    await recoveryStore.authorizeAttempt(job, config, {
      hop: 0, domain: 'example.com', pricing: { supplierMicros: 1, marginMicros: 0 }, requestBytes: 1,
    });
    await db.query("UPDATE probe_billing.jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [job.id]);
    await recoveryStore.recover();
    const request = (await db.query('SELECT state,completed_at FROM probe_billing.attempt_requests WHERE attempt_id=$1',
      [job.attempt_id])).rows[0];
    assert.equal(request.state, 'uncertain');
    assert.ok(request.completed_at);
  });
  const jobs = [];
  for (let i = 0; i < 3; i++) {
    const id = randomUUID();
    const providerReference = (i + 1).toString(16).padStart(32, '0');
    jobs.push({ id, providerReference });
    await db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,rate,terms_hash,reservation_micros,state,result)
      VALUES($1,$2,$1,'SQLFixture',$3::jsonb,$4,2,'reconcile','{"status":"unknown"}')`,
    [id, owner, JSON.stringify({ supplierMicros: 2, marginMicros: 0 }), terms]);
    await db.query(`INSERT INTO probe_billing.attempts
      (id,job_id,state,provider_status,target_status,provider_ref,dispatched_at,completed_at,dispatch_evidence)
      VALUES($1,$1,'response',200,404,$2,now(),now(),$3::jsonb)`,
    [id, providerReference, JSON.stringify({ domain: 'example.com', pricing })]);
  }
  const startTime = '2026-11-09T07:30:00Z', endTime = '2026-11-09T07:31:00Z';
  const imported = await saveStats(pool, {
    organizationId: 1053513, startTime, endTime, totalResultCount: 1, pageCount: 1,
    response: { pages: [{ results: [{ domain: 'example.com', status_codes: [{ code: 200, count: 3 }] }] }] },
    domains: [{ domain: 'example.com', requestCount: 3, costMicrousdTotal: '1', costMicrousdAvg: '0.33333333', costMicrousdP80: '0.33333333' }],
  });
  const allocated = await saveAllocation(pool, imported.id, {
    schemaVersion: 1, policy: POLICY, organizationId: 1053513, startTime, endTime,
    evidenceReference: 'embedded-postgres-fixture', windowMembershipVerified: true, pricingConditionsVerified: true,
    costBasis: 'pre-credit', costBasisVerified: true,
    requests: jobs.map(job => ({ providerReference: job.providerReference, domain: 'example.com',
      supplierTimestamp: '2026-11-09T07:30:10Z', providerStatus: 200, purpose: 'customer',
      pricing, currency: 'usd', guestId: owner, jobId: job.id, result: 'unknown' })),
  });

  await t.test('a later invalid attempt rolls back all earlier debt, remainder, job and ledger updates', async () => {
    await db.query("UPDATE probe_billing.attempts SET state='uncertain' WHERE job_id=$1", [jobs[2].id]);
    await assert.rejects(postAllocation(pool, allocated.id), /allocation_customer_evidence_mismatch/);
    const row = (await db.query('SELECT * FROM probe_billing.guests WHERE id=$1', [owner])).rows[0];
    assert.equal(row.debt_micros, 0);
    assert.equal(row.reserved_micros, 6);
    assert.equal(row.remainder_numerator, '0');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.usage_allocation_postings')).rows[0].n, 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.ledger WHERE guest_id=$1', [owner])).rows[0].n, 0);
    await db.query("UPDATE probe_billing.attempts SET state='response' WHERE job_id=$1", [jobs[2].id]);
  });

  await t.test('JSONB evidence, zero-whole-micro usage, carry and replay use real constraints and transactions', async () => {
    const result = await postAllocation(pool, allocated.id);
    assert.equal(result.supplierWholeMicros, '1');
    assert.ok((await db.query('SELECT finished_at FROM probe_billing.jobs WHERE id=$1', [jobs[0].id])).rows[0].finished_at);
    const row = (await db.query('SELECT * FROM probe_billing.guests WHERE id=$1', [owner])).rows[0];
    assert.equal(row.currency, 'usd');
    assert.equal(row.debt_micros, 1);
    assert.equal(row.reserved_micros, 0);
    assert.equal(row.remainder_numerator, '0');
    const ledger = (await db.query('SELECT * FROM probe_billing.ledger WHERE guest_id=$1 ORDER BY id', [owner])).rows;
    assert.deepEqual(ledger.map(entry => entry.micros), [0, 0, 1]);
    assert.ok(ledger.every(entry => entry.kind === 'usage'));
    assert.equal((await postAllocation(pool, allocated.id)).duplicate, true);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.ledger WHERE guest_id=$1', [owner])).rows[0].n, 3);
    const temporary = await new Store(pool).createGuest(hash(randomUUID()), hash(randomUUID()));
    await db.query('DELETE FROM probe_billing.guests WHERE id=$1', [temporary]);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.guests WHERE id=$1', [temporary])).rows[0].n, 0);
  });

  await t.test('redirect-hop provider requests post separately and aggregate into one job ledger charge', async () => {
    const redirectGuest = await new Store(pool).createGuest(hash(randomUUID()), hash(randomUUID()));
    const redirectJob = randomUUID();
    const redirectAttempt = randomUUID();
    const refs = ['a'.repeat(32), 'b'.repeat(32)];
    const startTime = '2026-11-09T07:40:00Z', endTime = '2026-11-09T07:41:00Z';
    const rate = { sourceId: 'fixture', maxRequests: 6, supplierMicros: 5000, marginMicros: 25000 };
    await db.query(`UPDATE probe_billing.guests SET state='active',consent_version=$2,terms_hash=$3,
      consent_at=now(),customer_id='cus_redirect_fixture',payment_method_id='pm_redirect_fixture',
      reserved_micros=180000 WHERE id=$1`, [redirectGuest, CONSENT_VERSION, terms]);
    await db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,rate,terms_hash,reservation_micros,state,result)
      VALUES($1,$2,$1,'SQLRedirectFixture',$3::jsonb,$4,180000,'reconcile','{"status":"found","reasonCodes":[]}')`,
    [redirectJob, redirectGuest, JSON.stringify(rate), terms]);
    await db.query(`INSERT INTO probe_billing.attempts
      (id,job_id,state,provider_status,target_status,provider_ref,dispatched_at,completed_at,dispatch_evidence)
      VALUES($1,$2,'response',200,200,$3,now(),now(),$4::jsonb)`,
    [redirectAttempt, redirectJob, refs[1], JSON.stringify({ domain: 'www.example.com', pricing })]);
    for (const [hop, domain, targetStatus, providerRef] of [
      [0, 'example.com', 308, refs[0]],
      [1, 'www.example.com', 200, refs[1]],
    ]) {
      await db.query(`INSERT INTO probe_billing.attempt_requests
        (attempt_id,hop,domain,pricing,request_bytes,state,provider_ref,provider_status,target_status,completed_at)
        VALUES($1,$2,$3,$4::jsonb,123,'response',$5,200,$6,now())`,
      [redirectAttempt, hop, domain, JSON.stringify(pricing), providerRef, targetStatus]);
    }
    const imported = await saveStats(pool, {
      organizationId: 1053513, startTime, endTime, totalResultCount: 1, pageCount: 1,
      response: { pages: [{ results: [
        { domain: 'example.com', status_codes: [{ code: 200, count: 1 }] },
        { domain: 'www.example.com', status_codes: [{ code: 200, count: 1 }] },
      ] }] },
      domains: [
        { domain: 'example.com', requestCount: 1, costMicrousdTotal: '50',
          costMicrousdAvg: '50', costMicrousdP80: '50' },
        { domain: 'www.example.com', requestCount: 1, costMicrousdTotal: '50',
          costMicrousdAvg: '50', costMicrousdP80: '50' },
      ],
    });
    const allocation = await saveAllocation(pool, imported.id, {
      schemaVersion: 1, policy: POLICY, organizationId: 1053513, startTime, endTime,
      evidenceReference: 'embedded-redirect-hops', windowMembershipVerified: true, pricingConditionsVerified: true,
      costBasis: 'pre-credit', costBasisVerified: true,
      requests: refs.map((providerReference, index) => ({
        providerReference, domain: index === 0 ? 'example.com' : 'www.example.com',
        supplierTimestamp: '2026-11-09T07:40:10Z', providerStatus: 200, purpose: 'customer',
        pricing, currency: 'usd', guestId: redirectGuest, jobId: redirectJob, result: 'found',
      })),
    });
    const receipt = await postAllocation(pool, allocation.id);
    assert.equal(receipt.customerRequests, 2);
    assert.equal(receipt.customerLedgerWrites, 1);
    assert.equal(receipt.supplierWholeMicros, '100');
    assert.equal(receipt.marginMicros, '50000');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.usage_allocation_postings WHERE job_id=$1',
      [redirectJob])).rows[0].n, 2);
    const ledger = (await db.query('SELECT micros FROM probe_billing.ledger WHERE job_id=$1', [redirectJob])).rows;
    assert.deepEqual(ledger.map(row => row.micros), [50100]);
  });

  await t.test('private acceptance dispatches only two owned controls and posts/replays the same batch without Stripe', async () => {
    const guestId = randomUUID();
    const env = { PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0', PAID_WORKER_ENABLED: '0',
      PAID_MONEY_PATH_VERIFIED: '0', PAID_USD_MONEY_PATH_VERIFIED: '0', ZYTE_API_KEY: 'test-only' };
    const sites = [{ name: 'HackerOne', url: 'https://hackerone.com/{}' }];
    await db.query(`INSERT INTO probe_billing.guests
      (id,token_hash,csrf_hash,state,consent_version,terms_hash,consent_at,customer_id,payment_method_id,cap_micros,paid_micros)
      VALUES($1,$2,$2,'active',$3,$4,now(),'cus_acceptance_fixture','pm_acceptance_fixture',0,1000000)`,
    [guestId, hash(`probe-stripe-acceptance:${guestId}`), CONSENT_VERSION, TERMS_HASH]);
    await db.query(`INSERT INTO probe_billing.setups
      (id,guest_id,state,consent_version,terms_hash,customer_id,checkout_id)
      VALUES($1,$1,'confirmed',$2,$3,'cus_acceptance_fixture','cs_acceptance_fixture')`,
    [guestId, CONSENT_VERSION, TERMS_HASH]);
    await db.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
      VALUES('evt_acceptance_fixture','checkout.session.completed','cs_acceptance_fixture')`);
    let calls = 0;
    const executor = async (job, site, key, fetchImpl, dns, authorize) => {
      await authorize({ domain: 'hackerone.com', pricing, requestBytes: 123 });
      await assert.rejects(authorize({ domain: 'hackerone.com', pricing, requestBytes: 123 }), /attempt_already_dispatched/);
      calls++;
      return { state: 'response', providerStatus: 200, targetStatus: calls === 1 ? 200 : 404,
        providerRef: String(calls + 10).padStart(32, '0'),
        result: { status: calls === 1 ? 'found' : 'not_found', reasonCodes: ['test-only'],
          profile: { mustNotPersist: true } } };
    };
    const start = { action: 'start', confirmation: CONFIRMATION, guestId };
    await assert.rejects(runSupplierAcceptance(pool, sites, { ...env, PAID_WORKER_ENABLED: '1' }, start, executor), /disabled/);
    await assert.rejects(runSupplierAcceptance(pool, sites, env, { ...start, supplierMicros: 999 }, executor), /confirmation/);
    const result = await runSupplierAcceptance(pool, sites, env, start, executor);
    assert.equal(calls, 2);
    assert.equal(result.requests.length, 2);
    assert.ok(result.requests.every(request => request.result.profile === undefined));
    await assert.rejects(runSupplierAcceptance(pool, sites, env, start, executor), /already_started_no_retries/);
    assert.equal(calls, 2);
    const postInput = {
      action: 'post', confirmation: CONFIRMATION,
      page: { page: 1, page_size: 500, total_result_count: 1, results: [{
        organization_id: 1053513, domain: 'hackerone.com', request_count: 2,
        cost_microusd_total: '1', cost_microusd_avg: '0.5', cost_microusd_p80: '0.5',
        status_codes: [{ code: 200, count: 2 }],
      }] },
      manifest: { schemaVersion: 1, policy: POLICY, organizationId: 1053513,
        startTime: '2026-11-12T02:30:00Z', endTime: '2026-11-12T02:31:00Z',
        windowMembershipVerified: true, pricingConditionsVerified: true,
        costBasis: 'pre-credit', costBasisVerified: true, evidenceReference: 'test-only-dashboard-verified',
        requests: result.requests.map(request => ({ providerReference: request.providerReference, domain: 'hackerone.com',
          supplierTimestamp: '2026-11-12T02:30:10Z', providerStatus: 200, purpose: 'customer',
          pricing, currency: 'usd', guestId, jobId: request.jobId, result: request.result.status })),
      },
    };
    await assert.rejects(runSupplierAcceptance(pool, sites, env,
      { ...postInput, manifest: { ...postInput.manifest, costBasisVerified: false } }), /verified_manifest/);
    const posted = await runSupplierAcceptance(pool, sites, env, postInput);
    assert.equal(posted.replayVerified, true);
    assert.equal(posted.guest.debtMicros, '1');
    assert.equal(posted.guest.paidMicros, '1000000');
    assert.equal(posted.guest.reservedMicros, '0');
    assert.deepEqual(posted.guest.remainder, { numerator: '0', denominator: '1' });
    const repeated = await runSupplierAcceptance(pool, sites, env, postInput);
    assert.equal(repeated.posting.duplicate, true);
    assert.deepEqual(repeated.guest, posted.guest);
    assert.equal(calls, 2);
  });
});
