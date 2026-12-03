'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { transaction } = require('./db');
const { problem } = require('./store');
const { execute, targetFor } = require('./zyte');

// Paid pilot v2 (amendment 1): resolve-only operator campaign. It admits only
// these needs_unblocker sources, in Zyte HTTP mode, for exactly 20 attempts
// (15 confirmed positives + 5 random negative controls), once, with no retries.
// It is not the customer jobs API: no session, reservation, worker or ledger.
const PILOT_ID = '5f0c2d8e-7a41-4c3b-9e26-1d8b4a7f6c20';
const CONFIRMATION = 'paid-pilot-20-http-no-retries-v1';
const TERMS_HASH = createHash('sha256').update('probe-paid-pilot-20-http-v1').digest('hex');
const PILOT_SOURCES = Object.freeze([
  'Anime-Planet', 'Avid Community', 'Beacons', 'Bookcrossing', 'Depop', 'Fiverr',
  'Playstation Network', 'Quora', 'Udemy', 'Upwork', 'VSCO', 'Znanija', 'peoople (Creator)',
]);
const POSITIVES = 15;
const CONTROLS = 5;
const LOCK = 724196391;

function validate(input) {
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  if (input?.confirmation !== CONFIRMATION || !['start', 'continue', 'status'].includes(input.action)) {
    throw problem('paid_pilot_confirmation_required', 400);
  }
  if (input.action === 'status') {
    if (keys.length !== 2) throw problem('paid_pilot_confirmation_required', 400);
    return;
  }
  const allowed = input.action === 'start' ? ['action', 'confirmation', 'limit', 'attempts'] : ['action', 'confirmation', 'limit'];
  if (keys.length !== allowed.length || !keys.every(key => allowed.includes(key)) ||
      !Number.isInteger(input.limit) || input.limit < 1 || input.limit > POSITIVES + CONTROLS) {
    throw problem('paid_pilot_confirmation_required', 400);
  }
}
function plan(sites, attempts) {
  if (!Array.isArray(attempts) || attempts.length !== POSITIVES + CONTROLS) throw problem('paid_pilot_plan_invalid', 400);
  const labels = new Set();
  const perSource = new Map();
  let positives = 0;
  const planned = attempts.map((item, sequence) => {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 4 ||
        typeof item.label !== 'string' || typeof item.source !== 'string' || typeof item.username !== 'string' ||
        !['found', 'not_found'].includes(item.expected) || labels.has(item.label) ||
        !PILOT_SOURCES.includes(item.source)) throw problem('paid_pilot_plan_invalid', 400);
    const positive = item.expected === 'found';
    // Positives are identified by confirmed-pairs.csv row; controls use generated handles.
    if (positive ? !/^row-[1-9][0-9]{0,4}$/.test(item.label)
      : !/^control-[1-5]$/.test(item.label) || !/^[A-Za-z0-9]{16,40}$/.test(item.username)) {
      throw problem('paid_pilot_plan_invalid', 400);
    }
    if (positive) {
      positives++;
      perSource.set(item.source, (perSource.get(item.source) || 0) + 1);
      if (perSource.get(item.source) > 3) throw problem('paid_pilot_plan_invalid', 400);
    }
    labels.add(item.label);
    const site = sites.find(entry => entry.name === item.source && !entry.defunct);
    if (!site) throw problem('paid_pilot_source_missing', 409);
    const rate = { mode: 'http', hosts: [new URL(site.url.replaceAll('{}', 'x')).hostname],
      expected: item.expected, label: item.label, sequence, pilotOnly: true };
    return { ...item, site, rate, target: targetFor(site, item.username, rate) };
  });
  if (positives !== POSITIVES || perSource.size < 8) throw problem('paid_pilot_plan_invalid', 400);
  return planned;
}
async function pilotStatus(pool) {
  const rows = (await pool.query(`SELECT j.source,j.rate,j.result,j.created_at,
    a.id AS attempt_id,a.state AS attempt_state,a.provider_status,a.target_status,a.provider_ref,
    a.dispatched_at,a.completed_at
    FROM probe_billing.jobs j JOIN probe_billing.attempts a ON a.job_id=j.id
    WHERE j.guest_id=$1 AND j.terms_hash=$2 ORDER BY (j.rate->>'sequence')::integer`, [PILOT_ID, TERMS_HASH])).rows;
  // Handles are never returned; attempts are identified by row/control label.
  return { pilotId: PILOT_ID, maximumRequests: POSITIVES + CONTROLS,
    dispatched: rows.filter(row => row.attempt_state !== 'started').length,
    attempts: rows.map(row => ({
      label: row.rate.label, source: row.source, expected: row.rate.expected, state: row.attempt_state,
      providerStatus: row.provider_status, targetStatus: row.target_status, providerReference: row.provider_ref,
      attemptId: row.attempt_id, dispatchedAt: row.dispatched_at, completedAt: row.completed_at,
      result: row.result, matchesExpected: row.result ? row.result.status === row.rate.expected : null,
    })), customerCharges: 0, supplierCostVerified: false };
}
async function dispatch(pool, sites, key, limit, executeImpl) {
  const pending = (await pool.query(`SELECT j.id,j.source,j.username,j.target_url,j.rate,a.id AS attempt_id
    FROM probe_billing.jobs j JOIN probe_billing.attempts a ON a.job_id=j.id
    WHERE j.guest_id=$1 AND j.terms_hash=$2 AND a.state='started'
    ORDER BY (j.rate->>'sequence')::integer LIMIT $3`, [PILOT_ID, TERMS_HASH, limit])).rows;
  for (const job of pending) {
    const site = sites.find(entry => entry.name === job.source && !entry.defunct && PILOT_SOURCES.includes(entry.name));
    if (!site) throw problem('paid_pilot_source_missing', 409);
    const outcome = await executeImpl(job, site, key, undefined, undefined, async evidence => {
      const updated = await pool.query(`UPDATE probe_billing.attempts SET state='dispatched',
        dispatched_at=now(),dispatch_evidence=$3::jsonb
        WHERE id=$1 AND job_id=$2 AND state='started' RETURNING id`,
      [job.attempt_id, job.id, evidence ? JSON.stringify(evidence) : null]);
      if (updated.rowCount !== 1) throw problem('paid_pilot_attempt_already_dispatched', 409);
    });
    await transaction(pool, async client => {
      // An attempt that never reached authorization stays visible as probe_error, never re-run.
      await client.query(`UPDATE probe_billing.attempts SET state=$2,provider_status=$3,
        target_status=$4,provider_ref=$5,completed_at=now() WHERE id=$1`,
      [job.attempt_id, outcome.state, outcome.providerStatus || null, outcome.targetStatus || null, outcome.providerRef || null]);
      // Retain classification evidence only, never scraped profile metadata or response bodies.
      await client.query('UPDATE probe_billing.jobs SET result=$2 WHERE id=$1',
        [job.id, JSON.stringify({ status: outcome.result.status, reasonCodes: outcome.result.reasonCodes || [],
          diagnostic: outcome.diagnostic || null })]);
    });
    if (outcome.state === 'provider_error' && [400, 401, 402, 403, 422, 429].includes(outcome.providerStatus)) {
      throw problem('paid_pilot_provider_stopped', 503);
    }
  }
}
async function runPaidPilot(pool, sites, key, input, executeImpl = execute) {
  validate(input);
  if (input.action === 'status') return pilotStatus(pool);
  const planned = input.action === 'start' ? plan(sites, input.attempts) : null;
  const guard = await pool.connect();
  let locked = false;
  try {
    locked = (await guard.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK])).rows[0].locked;
    if (!locked) throw problem('paid_pilot_in_progress', 409);
    const prior = await pool.query('SELECT id FROM probe_billing.guests WHERE id=$1', [PILOT_ID]);
    if (planned) {
      if (prior.rowCount) throw problem('paid_pilot_already_started_no_retries', 409);
      const hash = createHash('sha256').update(PILOT_ID).digest('hex');
      await transaction(pool, async client => {
        await client.query(`INSERT INTO probe_billing.guests(id,token_hash,csrf_hash,terms_hash,cap_micros)
          VALUES($1,$2,$2,$3,0)`, [PILOT_ID, hash, TERMS_HASH]);
        for (const item of planned) {
          const id = randomUUID();
          // 'cancelled' keeps these jobs out of the customer worker and recovery paths.
          await client.query(`INSERT INTO probe_billing.jobs
            (id,guest_id,request_key,source,username,target_url,rate,terms_hash,reservation_micros,state)
            VALUES($1,$2,$1,$3,$4,$5,$6,$7,1,'cancelled')`,
          [id, PILOT_ID, item.source, item.username, item.target, JSON.stringify(item.rate), TERMS_HASH]);
          await client.query("INSERT INTO probe_billing.attempts(id,job_id,state) VALUES($1,$2,'started')", [randomUUID(), id]);
        }
      });
    } else if (!prior.rowCount) {
      throw problem('paid_pilot_not_started', 409);
    }
    await dispatch(pool, sites, key, input.limit, executeImpl);
    return pilotStatus(pool);
  } finally {
    try {
      if (locked) await guard.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    } finally {
      guard.release(true);
    }
  }
}
module.exports = { runPaidPilot, PILOT_ID, PILOT_SOURCES, CONFIRMATION };
