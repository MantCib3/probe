'use strict';

const { randomUUID } = require('node:crypto');
const { transaction } = require('./billing/db');
const { problem } = require('./billing/store');
const { trialAllowed } = require('./billing/supplier-trial');
const { execute, targetFor } = require('./billing/zyte');
const { normalizeResult } = require('./classifier');
const { probeWithDeadline } = require('./probe-engine');
const { FIELDS } = require('./enrichment');
const usernameRules = require('../username-rules');
const { isValidUsername } = require('./validation');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_LIMITS = { direct: 2000, http: 1000, browser: 100 };
const MAX_BENCHMARK_BODY_STORAGE = 5 * 1024 * 1024 * 1024;
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function exact(value, required, optional = []) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
function validateManifest(manifest, sites, commit, fingerprint) {
  if (!exact(manifest, ['schemaVersion', 'runId', 'commit', 'catalogSha256', 'sources', 'limits']) ||
      manifest.schemaVersion !== 1 || typeof manifest.runId !== 'string' || !UUID.test(manifest.runId) ||
      typeof manifest.commit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.commit) ||
      typeof manifest.catalogSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.catalogSha256) ||
      !exact(manifest.limits, Object.keys(MAX_LIMITS)) ||
      Object.entries(MAX_LIMITS).some(([lane, max]) => !Number.isInteger(manifest.limits[lane]) || manifest.limits[lane] < 0 || manifest.limits[lane] > max) ||
      !Array.isArray(manifest.sources) || !manifest.sources.length || manifest.sources.length > 300) {
    throw problem('invalid_benchmark_manifest', 400);
  }
  if (manifest.commit !== commit || manifest.catalogSha256 !== fingerprint.catalogSha256) throw problem('benchmark_deployment_mismatch', 409);
  const seen = new Set();
  for (const source of manifest.sources) {
    if (!exact(source, ['site', 'controls']) || typeof source.site !== 'string' ||
        !Array.isArray(source.controls) || !source.controls.length || source.controls.length > 3 ||
        seen.has(source.site.toLowerCase())) throw problem('invalid_benchmark_source', 400);
    seen.add(source.site.toLowerCase());
    const site = sites.find(site => site.name === source.site && !site.defunct && !site.undetectable && !site.manual);
    if (!site) throw problem('invalid_benchmark_source', 400);
    const controls = new Set();
    for (const control of source.controls) {
      if (!exact(control, ['username', 'expected']) || typeof control.username !== 'string' ||
          !isValidUsername(control.username) || usernameRules.incompatibleReason(site, control.username) ||
          !['found', 'not_found'].includes(control.expected) || controls.has(control.username.toLowerCase())) {
        throw problem('invalid_benchmark_control', 400);
      }
      controls.add(control.username.toLowerCase());
    }
  }
  return manifest;
}

async function initialize(pool) {
  // No memory fallback: reservations and authorization must survive process loss.
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(724196390)');
    await client.query('CREATE SCHEMA IF NOT EXISTS probe_lab');
    await client.query(`CREATE TABLE IF NOT EXISTS probe_lab.benchmark_guard (
      id integer PRIMARY KEY CHECK(id=1))`);
    await client.query('INSERT INTO probe_lab.benchmark_guard(id) VALUES(1) ON CONFLICT DO NOTHING');
    await client.query(`CREATE TABLE IF NOT EXISTS probe_lab.benchmark_runs (
      id uuid PRIMARY KEY, manifest jsonb NOT NULL, fingerprint jsonb NOT NULL, region text,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL DEFAULT (now()+interval '72 hours'),
      supplier_stopped boolean NOT NULL DEFAULT false)`);
    await client.query('ALTER TABLE probe_lab.benchmark_runs ADD COLUMN IF NOT EXISTS region text');
    await client.query(`ALTER TABLE probe_lab.benchmark_runs
      ADD COLUMN IF NOT EXISTS budget_id uuid,
      ADD COLUMN IF NOT EXISTS predecessor_run_id uuid,
      ADD COLUMN IF NOT EXISTS successor_run_id uuid,
      ADD COLUMN IF NOT EXISTS superseded_at timestamptz`);
    await client.query('UPDATE probe_lab.benchmark_runs SET budget_id=id WHERE budget_id IS NULL');
    await client.query('ALTER TABLE probe_lab.benchmark_runs ALTER COLUMN budget_id SET NOT NULL');
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS benchmark_one_successor
      ON probe_lab.benchmark_runs(predecessor_run_id) WHERE predecessor_run_id IS NOT NULL`);
    await client.query('CREATE INDEX IF NOT EXISTS benchmark_budget ON probe_lab.benchmark_runs(budget_id)');
    await client.query(`CREATE TABLE IF NOT EXISTS probe_lab.benchmark_attempts (
      sequence bigserial UNIQUE, id uuid PRIMARY KEY,
      run_id uuid NOT NULL REFERENCES probe_lab.benchmark_runs(id),
      site text NOT NULL, username text NOT NULL, mode text NOT NULL, pass integer NOT NULL,
      state text NOT NULL DEFAULT 'started', created_at timestamptz NOT NULL DEFAULT now(),
      dispatched_at timestamptz, completed_at timestamptz,
      outcome jsonb, duration_ms integer, dispatch_evidence jsonb,
      UNIQUE(run_id,site,username,mode,pass))`);
    await client.query(`ALTER TABLE probe_lab.benchmark_attempts
      ADD COLUMN IF NOT EXISTS capture_requested boolean NOT NULL DEFAULT false`);
    await client.query(`CREATE TABLE IF NOT EXISTS probe_lab.benchmark_bodies (
      attempt_id uuid PRIMARY KEY REFERENCES probe_lab.benchmark_attempts(id) ON DELETE CASCADE,
      body bytea NOT NULL, metadata jsonb NOT NULL,
      captured_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 days'))`);
    await client.query('CREATE INDEX IF NOT EXISTS benchmark_bodies_expiry ON probe_lab.benchmark_bodies(expires_at)');
  });
}
function attemptView(row, run) {
  return { id: row.id, site: row.site, username: row.username, mode: row.mode, pass: row.pass,
    state: row.state, startedAt: row.created_at, dispatchedAt: row.dispatched_at,
    checkedAt: row.completed_at || row.created_at, finishedAt: row.completed_at, result: row.outcome?.result || null,
    durationMs: row.duration_ms, providerStatus: row.outcome?.providerStatus ?? null,
    providerRef: row.outcome?.providerRef ?? null, targetStatus: row.outcome?.targetStatus ?? null,
    diagnostic: row.outcome?.diagnostic || null,
    costVerified: false, cost: null, runtimeFingerprint: run.fingerprint, commit: run.manifest.commit };
}
function createSourceBenchmark(options) {
  const { pool, sites, runtimeFingerprint, commit } = options;
  const env = options.env || process.env;
  const executeImpl = options.execute || execute;
  const direct = options.direct || probeWithDeadline;
  const hourlyLimit = Math.min(600, Math.max(1, Number(options.hourlyLimit) || 600));
  let ready;
  async function locked(action) {
    return transaction(pool, async client => {
      await client.query('SELECT id FROM probe_lab.benchmark_guard WHERE id=1 FOR UPDATE');
      await client.query('DELETE FROM probe_lab.benchmark_bodies WHERE expires_at<=now()');
      return action(client);
    });
  }
  function identity(run) {
    if (!run) throw problem('benchmark_run_not_found', 404);
    if (run.successor_run_id) throw problem('benchmark_run_superseded', 409);
    validateManifest(run.manifest, sites, commit, runtimeFingerprint);
    if (canonical(run.fingerprint) !== canonical(runtimeFingerprint)) throw problem('benchmark_runtime_mismatch', 409);
    if (new Date(run.expires_at).getTime() <= Date.now()) throw problem('benchmark_run_expired', 410);
    return run;
  }
  async function load(client, id, writable = true) {
    const run = (await client.query('SELECT * FROM probe_lab.benchmark_runs WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!run) throw problem('benchmark_run_not_found', 404);
    return writable ? identity(run) : run;
  }
  async function recoverInterrupted(client, run) {
    const interrupted = (await client.query(`SELECT * FROM probe_lab.benchmark_attempts
      WHERE run_id=$1 AND state IN ('started','dispatched')
      AND greatest(created_at,coalesce(dispatched_at,created_at)) < now()-interval '10 minutes'
      FOR UPDATE`, [run.id])).rows;
    for (const attempt of interrupted) {
      const outcome = { state: 'uncertain', result: normalizeResult({
        status: 'unknown', source: attempt.site, reasonCodes: ['benchmark_attempt_interrupted'],
      }, { catalogueHash: runtimeFingerprint?.catalogueHash, metadataHintsHash: runtimeFingerprint?.metadataHintsSha256,
        sourceId: sites.find(site => site.name === attempt.site)?.sourceId, handle: attempt.username }) };
      await client.query(`UPDATE probe_lab.benchmark_attempts
        SET state='uncertain',outcome=$2::jsonb,completed_at=now(),
        duration_ms=least(2147483647,greatest(0,extract(epoch FROM (now()-created_at))*1000))::integer
        WHERE id=$1`, [attempt.id, JSON.stringify(outcome)]);
    }
  }
  async function metadataFieldYield(client, run) {
    const rows = (await client.query(`SELECT a.site,f.field,
        count(*) FILTER(WHERE a.outcome->'result'->>'status'='found')::integer AS found_outcomes,
        count(*) FILTER(WHERE a.outcome->'result'->>'status'='found'
          AND jsonb_typeof(a.outcome->'result'->'profile')='object'
          AND (a.outcome->'result'->'profile') ? f.field
          AND CASE jsonb_typeof(a.outcome->'result'->'profile'->f.field)
            WHEN 'null' THEN false
            WHEN 'string' THEN btrim(a.outcome->'result'->'profile'->>f.field)<>''
            WHEN 'array' THEN jsonb_array_length(a.outcome->'result'->'profile'->f.field)>0
            WHEN 'object' THEN a.outcome->'result'->'profile'->f.field<>'{}'::jsonb
            ELSE true
          END)::integer AS present
      FROM probe_lab.benchmark_attempts a
      CROSS JOIN unnest($2::text[]) AS f(field)
      WHERE a.run_id=$1
      GROUP BY a.site,f.field`, [run.id, FIELDS])).rows;
    const bySource = new Map();
    for (const row of rows) {
      if (!bySource.has(row.site)) bySource.set(row.site, { foundOutcomes: row.found_outcomes, fields: new Map() });
      bySource.get(row.site).fields.set(row.field, row.present);
    }
    return {
      denominator: 'found_outcomes',
      sources: run.manifest.sources.map(({ site }) => {
        const stats = bySource.get(site);
        const foundOutcomes = stats?.foundOutcomes || 0;
        return {
          site,
          foundOutcomes,
          fields: FIELDS.map(field => {
            const present = stats?.fields.get(field) || 0;
            return { field, present, rate: foundOutcomes ? present / foundOutcomes : null };
          }),
        };
      }),
    };
  }
  async function page(client, run, offset = 0) {
    const rows = (await client.query(`SELECT * FROM probe_lab.benchmark_attempts
      WHERE run_id=$1 ORDER BY sequence OFFSET $2 LIMIT 101`, [run.id, offset])).rows;
    const metadataYield = await metadataFieldYield(client, run);
    const counts = (await client.query(`SELECT a.mode,count(*)::integer AS count,
      count(*) FILTER(WHERE a.run_id=$2)::integer AS run_count
      FROM probe_lab.benchmark_attempts a JOIN probe_lab.benchmark_runs r ON r.id=a.run_id
      WHERE r.budget_id=$1 GROUP BY a.mode`, [run.budget_id, run.id])).rows;
    const reserved = Object.fromEntries(Object.keys(MAX_LIMITS).map(mode => [mode, counts.find(row => row.mode === mode)?.count || 0]));
    return { run: { id: run.id, manifest: run.manifest, runtimeFingerprint: run.fingerprint,
      createdAt: run.created_at, expiresAt: run.expires_at, region: run.region, limits: run.manifest.limits,
      lifecycle: run.successor_run_id ? 'superseded' : new Date(run.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      predecessorRunId: run.predecessor_run_id, successorRunId: run.successor_run_id, budgetId: run.budget_id,
      reserved, runReserved: Object.fromEntries(Object.keys(MAX_LIMITS).map(mode => [mode, counts.find(row => row.mode === mode)?.run_count || 0])),
      remaining: Object.fromEntries(Object.keys(MAX_LIMITS).map(mode => [mode, Math.max(0, run.manifest.limits[mode] - reserved[mode])])),
      supplierStopped: run.supplier_stopped,
      paidExecutionEnabled: false, customerCharges: 0 },
    attempts: rows.slice(0, 100).map(row => attemptView(row, run)),
    metadataFieldYield: metadataYield,
    nextOffset: rows.length > 100 ? offset + 100 : null };
  }
  return async function benchmark(input) {
    if (!trialAllowed(env)) throw problem('benchmark_spending_gates_required', 403);
    if (!pool) throw problem('benchmark_database_required', 503);
    if (!input || !['start', 'status', 'observe'].includes(input.action)) throw problem('invalid_benchmark_action', 400);
    if (input.captureLabBody === true && env.PROBE_LAB_BODY_RETENTION_CONFIGURED !== '1') {
      throw problem('benchmark_body_retention_not_configured', 403);
    }
    if (input.action === 'start') {
      if (!exact(input, ['action', 'manifest'], ['predecessorRunId']) ||
          (input.predecessorRunId !== undefined && (typeof input.predecessorRunId !== 'string' || !UUID.test(input.predecessorRunId) ||
            input.predecessorRunId.toLowerCase() === String(input.manifest?.runId).toLowerCase()))) throw problem('invalid_benchmark_input', 400);
      validateManifest(input.manifest, sites, commit, runtimeFingerprint);
    } else {
      const required = input.action === 'status' ? ['action', 'runId'] : ['action', 'runId', 'site', 'username', 'mode', 'pass'];
      if (!exact(input, required, input.action === 'status' ? ['offset'] : ['captureLabBody']) ||
          typeof input.runId !== 'string' || !UUID.test(input.runId) ||
          (input.action === 'status' && input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)) ||
          (input.action === 'observe' && (typeof input.site !== 'string' || typeof input.username !== 'string' ||
            !Object.hasOwn(MAX_LIMITS, input.mode) || ![1, 2, 3].includes(input.pass) ||
            (input.captureLabBody !== undefined && typeof input.captureLabBody !== 'boolean')))) throw problem('invalid_benchmark_input', 400);
    }
    ready ||= initialize(pool).catch(error => { ready = null; throw error; });
    await ready;
    if (input.action === 'start') return locked(async client => {
      let run = (await client.query('SELECT * FROM probe_lab.benchmark_runs WHERE id=$1 FOR UPDATE', [input.manifest.runId])).rows[0];
      if (run) {
        identity(run);
        if (canonical(run.manifest) !== canonical(input.manifest) ||
            (run.predecessor_run_id || null) !== (input.predecessorRunId?.toLowerCase() || null)) throw problem('benchmark_manifest_conflict', 409);
      } else {
        let predecessor;
        if (input.predecessorRunId) {
          predecessor = await load(client, input.predecessorRunId, false);
          if (predecessor.successor_run_id) throw problem('benchmark_predecessor_superseded', 409);
          if (Object.keys(MAX_LIMITS).some(mode => input.manifest.limits[mode] > predecessor.manifest.limits[mode])) {
            throw problem('benchmark_successor_limit_increase', 400);
          }
          await recoverInterrupted(client, predecessor);
          if ((await client.query(`SELECT id FROM probe_lab.benchmark_attempts
            WHERE run_id=$1 AND state IN ('started','dispatched') LIMIT 1`, [predecessor.id])).rows.length) {
            throw problem('benchmark_predecessor_busy', 409);
          }
        }
        if ((await client.query(`SELECT id FROM probe_lab.benchmark_runs
          WHERE successor_run_id IS NULL AND expires_at>now()
          AND ($1::uuid IS NULL OR id<>$1) LIMIT 1`, [predecessor?.id || null])).rows.length) throw problem('benchmark_run_in_progress', 409);
        run = (await client.query(`INSERT INTO probe_lab.benchmark_runs(id,manifest,fingerprint,region,budget_id,predecessor_run_id)
          VALUES($1,$2::jsonb,$3::jsonb,$4,$5,$6) RETURNING *`,
        [input.manifest.runId, JSON.stringify(input.manifest), JSON.stringify(runtimeFingerprint),
          options.region || env.RENDER_REGION || null, predecessor?.budget_id || input.manifest.runId,
          predecessor?.id || null])).rows[0];
        if (predecessor) {
          await client.query(`UPDATE probe_lab.benchmark_runs SET successor_run_id=$2,superseded_at=now()
            WHERE id=$1`, [predecessor.id, run.id]);
        }
      }
      return page(client, run);
    });
    if (input.action === 'status') return locked(async client => page(client, await load(client, input.runId, false), input.offset || 0));
    const reservation = await locked(async client => {
      const run = await load(client, input.runId);
      const source = run.manifest.sources.find(source => source.site === input.site);
      if (!source?.controls.some(control => control.username === input.username)) throw problem('benchmark_control_mismatch', 409);
      await recoverInterrupted(client, run);
      const previous = (await client.query(`SELECT * FROM probe_lab.benchmark_attempts
        WHERE run_id=$1 AND site=$2 AND username=$3 AND mode=$4 AND pass=$5`,
      [run.id, input.site, input.username, input.mode, input.pass])).rows[0];
      if (previous) {
        if (input.captureLabBody === true && !previous.capture_requested) throw problem('benchmark_body_not_captured', 409);
        const body = input.captureLabBody === true
          ? (await client.query('SELECT metadata,captured_at,expires_at FROM probe_lab.benchmark_bodies WHERE attempt_id=$1', [previous.id])).rows[0]
          : null;
        return { run, attempt: previous, replay: true, body };
      }
      if (input.mode !== 'direct' && run.supplier_stopped) throw problem('benchmark_supplier_stopped', 409);
      const site = sites.find(site => site.name === input.site);
      let job;
      if (input.mode !== 'direct') {
        const rate = { mode: input.mode, hosts: [new URL(site.url.replaceAll('{}', input.username)).hostname] };
        job = { source: site.name, username: input.username, rate, target_url: targetFor(site, input.username, rate) };
      }
      const count = (await client.query(`SELECT count(*)::integer AS count FROM probe_lab.benchmark_attempts a
        JOIN probe_lab.benchmark_runs r ON r.id=a.run_id
        WHERE r.budget_id=$1 AND a.mode=$2`, [run.budget_id, input.mode])).rows[0].count;
      if (count >= run.manifest.limits[input.mode]) {
        const error = problem(`benchmark_lane_limit:${input.mode}:remaining=0:reserved=${count}:limit=${run.manifest.limits[input.mode]}`, 429);
        error.remaining = 0;
        throw error;
      }
      const quota = (await client.query(`SELECT
        count(*) FILTER(WHERE a.created_at>now()-interval '1 hour')::integer AS hourly,
        count(*) FILTER(WHERE a.state IN ('started','dispatched') AND r.expires_at>now())::integer AS active
        FROM probe_lab.benchmark_attempts a JOIN probe_lab.benchmark_runs r ON r.id=a.run_id`)).rows[0];
      if (quota.hourly >= hourlyLimit || quota.active >= 2) throw problem('benchmark_rate_limited', 429);
      const attempt = (await client.query(`INSERT INTO probe_lab.benchmark_attempts(id,run_id,site,username,mode,pass,capture_requested)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [randomUUID(), run.id, input.site, input.username, input.mode, input.pass, input.captureLabBody === true])).rows[0];
      return { run, attempt, site, job };
    });
    const { run, attempt, site, job } = reservation;
    if (reservation.replay) return { attempt: attemptView(attempt, run), runtimeFingerprint,
      ...(input.captureLabBody === true ? { bodyCapture: reservation.body || null,
        bodyCaptureState: !reservation.body && attempt.outcome?.bodyCaptureState === 'stored'
          ? 'expired' : attempt.outcome?.bodyCaptureState || 'pending' } : {}) };
    const authorize = async evidence => locked(async client => {
      if (!trialAllowed(env)) throw problem('benchmark_spending_gates_required', 403);
      const current = await load(client, run.id);
      if (input.mode !== 'direct' && current.supplier_stopped) throw problem('benchmark_supplier_stopped', 409);
      const updated = await client.query(`UPDATE probe_lab.benchmark_attempts
        SET state='dispatched',dispatched_at=now(),dispatch_evidence=$2::jsonb
        WHERE id=$1 AND state='started' RETURNING id`, [attempt.id, evidence ? JSON.stringify(evidence) : null]);
      if (updated.rowCount !== 1) throw problem('benchmark_already_dispatched', 409);
    });
    const started = Date.now();
    let outcome;
    try {
      if (input.mode === 'direct') {
        await authorize();
        const probe = direct(site, input.username, 15000, input.captureLabBody === true ? { captureLabBody: true } : undefined);
        const result = await probe.promise;
        outcome = { state: ['error', 'timeout'].includes(result.status) ? 'probe_error' : 'response', result,
          ...(input.captureLabBody === true ? { labBody: await probe.labBody } : {}) };
      } else {
        outcome = await executeImpl({ ...job, attempt_id: attempt.id }, site, env.ZYTE_API_KEY, undefined, undefined, authorize,
          undefined, input.captureLabBody === true ? { captureLabBody: true } : undefined);
      }
    } catch (_) {
      console.error('[source-benchmark] attempt failed; outcome uncertain, no automatic retry.');
      outcome = { state: input.mode === 'direct' ? 'probe_error' : 'uncertain',
        result: { status: input.mode === 'direct' ? 'error' : 'unknown',
          reasonCodes: [input.mode === 'direct' ? 'request_error' : 'provider_outcome_uncertain'] } };
    }
    // Engine results contain extracted profile fields, not fetched bodies or credentials.
    outcome.result = normalizeResult(outcome.result, { catalogueHash: runtimeFingerprint?.catalogueHash,
      metadataHintsHash: runtimeFingerprint?.metadataHintsSha256, sourceId: site.sourceId, handle: input.username });
    const labBody = outcome.labBody;
    delete outcome.labBody;
    if (input.captureLabBody === true) {
      outcome.bodyCaptureState = labBody ? 'stored'
        : ['found', 'unknown'].includes(outcome.result.status) ? 'unavailable' : 'not_eligible';
    }
    const saved = await locked(async client => {
      if ([400, 401, 403, 422, 429].includes(outcome.providerStatus)) {
        await client.query(`UPDATE probe_lab.benchmark_runs SET supplier_stopped=true
          WHERE id=$1 AND successor_run_id IS NULL`, [run.id]);
      }
      const updated = (await client.query(`UPDATE probe_lab.benchmark_attempts
        SET state=$2,outcome=$3::jsonb,duration_ms=$4,completed_at=now()
        WHERE id=$1 AND state IN ('started','dispatched') RETURNING *`,
      [attempt.id, outcome.state, JSON.stringify(outcome), Date.now() - started])).rows[0];
      let bodyCapture = null;
      if (updated && input.captureLabBody === true && labBody) {
        if (!['found', 'unknown'].includes(outcome.result.status) || !Buffer.isBuffer(labBody.body) ||
            labBody.body.length > (input.mode === 'direct' ? 1024 * 1024 : 512 * 1024) ||
            typeof labBody.complete !== 'boolean' || typeof labBody.truncated !== 'boolean' ||
            (labBody.truncated && labBody.complete) || !Number.isInteger(labBody.statusCode) ||
            labBody.statusCode < 100 || labBody.statusCode > 599 ||
            typeof labBody.contentType !== 'string' || labBody.contentType.length > 2048) {
          throw problem('benchmark_invalid_body_capture', 500);
        }
        const metadata = { bodyBytes: labBody.body.length, complete: labBody.complete,
          truncated: labBody.truncated, statusCode: labBody.statusCode, contentType: labBody.contentType };
        const used = Number((await client.query(`SELECT coalesce(sum(octet_length(body)::bigint+
          pg_column_size(metadata)+512),0)::bigint AS bytes FROM probe_lab.benchmark_bodies`)).rows[0].bytes);
        const reserved = labBody.body.length + Buffer.byteLength(JSON.stringify(metadata)) + 512;
        if (used + reserved > MAX_BENCHMARK_BODY_STORAGE) throw problem('benchmark_body_storage_limit', 507);
        bodyCapture = (await client.query(`INSERT INTO probe_lab.benchmark_bodies(attempt_id,body,metadata)
          VALUES($1,$2,$3::jsonb) RETURNING metadata,captured_at,expires_at`,
        [attempt.id, labBody.body, JSON.stringify(metadata)])).rows[0];
      }
      // A late invocation cannot overwrite a durable interruption decision.
      return { attempt: updated || (await client.query('SELECT * FROM probe_lab.benchmark_attempts WHERE id=$1', [attempt.id])).rows[0], bodyCapture };
    });
    return { attempt: attemptView(saved.attempt, run), runtimeFingerprint,
      ...(input.captureLabBody === true ? { bodyCapture: saved.bodyCapture,
        bodyCaptureState: saved.attempt.outcome?.bodyCaptureState || 'unavailable' } : {}) };
  };
}

module.exports = { createSourceBenchmark, validateManifest, initialize, MAX_LIMITS };
