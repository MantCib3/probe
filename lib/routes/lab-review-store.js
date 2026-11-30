'use strict';

const crypto = require('crypto');

const LABELS = new Set(['found', 'not_found']);
const DECISIONS = new Set(['found', 'not_found', 'unsure']);
const FIELD_VERDICTS = new Set(['ok', 'wrong']);
const USERNAME = /^[a-zA-Z0-9._-]{1,80}$/;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fieldValueHash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function validateCandidate(candidate) {
  const expectedId = typeof candidate?.site === 'string' && typeof candidate?.username === 'string'
    ? `${candidate.site}:${candidate.username}`.replace(/[^a-zA-Z0-9._:-]/g, '_') : '';
  if (!plain(candidate) || !ID.test(candidate.id || '') || typeof candidate.site !== 'string' ||
      !candidate.site || candidate.site.length > 100 || !USERNAME.test(candidate.username || '') ||
      candidate.id !== expectedId || !LABELS.has(candidate.proposedLabel) || !Array.isArray(candidate.origins) ||
      candidate.origins.some(origin => typeof origin !== 'string' || origin.length > 200)) {
    return 'Invalid candidate record.';
  }
  if (Buffer.byteLength(JSON.stringify(candidate)) > 65536) return 'Candidate record exceeds 64 KB.';
  return null;
}

function priority(candidate) {
  const latest = candidate.latest;
  const isReviewedLabel = LABELS.has(candidate.review?.label);
  const expected = isReviewedLabel ? candidate.review.label : candidate.proposedLabel;
  if (latest && ['found', 'not_found'].includes(latest.status) && latest.status !== expected) {
    return { rank: 0, reason: `PROBE disagrees with the ${isReviewedLabel ? 'reviewed' : 'proposed'} label` };
  }
  if (latest?.profile && expected === 'found') return { rank: 1, reason: 'Check extracted profile details' };
  if ((candidate.origins || []).some(origin => origin.startsWith('conversion'))) {
    return { rank: 2, reason: 'Newly automated source' };
  }
  if (latest && ['found', 'not_found'].includes(latest.status)) return { rank: 3, reason: 'Confirm label' };
  return { rank: 4, reason: latest ? `PROBE could not decide (${latest.status})` : 'Not yet checked by PROBE' };
}

function unjudgedFields(candidate) {
  if (candidate.review?.label !== 'found' || !plain(candidate.latest?.profile)) return [];
  return Object.keys(candidate.latest.profile).filter(field => !candidate.review.fields?.[field] ||
    candidate.review.fieldValueHashes?.[field] !== fieldValueHash(candidate.latest.profile[field]));
}

function queue(document, status, origin) {
  return document.filter(candidate => status === 'all' ||
    (status === 'pending' && !candidate.review) ||
    (status === 'reviewed' && Boolean(candidate.review)) ||
    (status === 'fields' && unjudgedFields(candidate).length > 0))
    .filter(candidate => !origin || candidate.origins.some(value => value.startsWith(origin)))
    .map(candidate => ({
      ...candidate,
      priority: status === 'fields'
        ? { rank: 1, reason: `New profile details to check: ${unjudgedFields(candidate).join(', ')}` }
        : priority(candidate),
    }))
    .sort((a, b) => a.priority.rank - b.priority.rank ||
      a.site.localeCompare(b.site) || a.username.localeCompare(b.username));
}

function applyDecision(candidate, decision) {
  if (!plain(decision) || !DECISIONS.has(decision.label) ||
      (decision.fields !== undefined && !plain(decision.fields))) {
    throw Object.assign(new Error('Invalid review decision.'), { status: 400 });
  }
  const fields = {};
  for (const [field, verdict] of Object.entries(decision.fields || {})) {
    if (/^[a-z][A-Za-z]{0,15}$/.test(field) && FIELD_VERDICTS.has(verdict)) fields[field] = verdict;
  }
  candidate.review = {
    label: decision.label,
    fields,
    fieldValueHashes: Object.fromEntries(Object.keys(fields)
      .filter(field => candidate.latest?.profile && Object.hasOwn(candidate.latest.profile, field))
      .map(field => [field, fieldValueHash(candidate.latest.profile[field])])),
    note: typeof decision.note === 'string' ? decision.note.slice(0, 500) : '',
    reviewedAt: new Date().toISOString(),
    reviewer: 'human',
  };
  return candidate;
}

function createPgReviewStore(createPool) {
  let pool;
  let ready;
  const connect = () => {
    pool ||= createPool();
    ready ||= (async () => {
      await pool.query('CREATE SCHEMA IF NOT EXISTS probe_lab');
      await pool.query(`CREATE TABLE IF NOT EXISTS probe_lab.review_candidates (
        id text PRIMARY KEY,
        site text NOT NULL,
        username text NOT NULL,
        candidate jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now())`);
      await pool.query('CREATE INDEX IF NOT EXISTS review_candidates_site ON probe_lab.review_candidates(site)');
      await pool.query(`CREATE TABLE IF NOT EXISTS probe_lab.review_plan (
        id smallint PRIMARY KEY CHECK (id = 1),
        plan jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now())`);
    })().catch(error => { ready = null; throw error; });
    return ready;
  };
  async function transaction(operation) {
    await connect();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  return {
    kind: 'database',
    async upsert(candidates) {
      return transaction(async client => {
        for (const candidate of candidates) {
          const invalid = validateCandidate(candidate);
          if (invalid) throw Object.assign(new Error(invalid), { status: 400 });
          await client.query(`INSERT INTO probe_lab.review_candidates(id,site,username,candidate)
            VALUES($1,$2,$3,$4::jsonb)
            ON CONFLICT(id) DO UPDATE SET site=EXCLUDED.site, username=EXCLUDED.username,
              candidate=EXCLUDED.candidate || jsonb_build_object(
                'review', COALESCE(NULLIF(probe_lab.review_candidates.candidate->'review', 'null'::jsonb),
                  EXCLUDED.candidate->'review')),
              updated_at=now()`, [candidate.id, candidate.site, candidate.username, JSON.stringify(candidate)]);
        }
        return candidates.length;
      });
    },
    async exportPage(after, limit) {
      await connect();
      const result = await pool.query(`SELECT id,candidate FROM probe_lab.review_candidates
        WHERE id > $1 ORDER BY id LIMIT $2`, [after, limit]);
      return result.rows;
    },
    async savePlan(plan) {
      await connect();
      await pool.query(`INSERT INTO probe_lab.review_plan(id,plan) VALUES(1,$1::jsonb)
        ON CONFLICT(id) DO UPDATE SET plan=EXCLUDED.plan,updated_at=now()`, [JSON.stringify(plan)]);
    },
    async loadPlan() {
      await connect();
      const result = await pool.query('SELECT plan FROM probe_lab.review_plan WHERE id=1');
      return result.rows[0]?.plan || null;
    },
    async all() {
      await connect();
      const result = await pool.query('SELECT candidate FROM probe_lab.review_candidates ORDER BY site,username');
      return result.rows.map(row => row.candidate);
    },
    async review(id, decision) {
      if (!ID.test(id)) throw Object.assign(new Error('Invalid candidate id.'), { status: 400 });
      return transaction(async client => {
        const result = await client.query(
          'SELECT candidate FROM probe_lab.review_candidates WHERE id=$1 FOR UPDATE', [id]);
        if (!result.rows.length) throw Object.assign(new Error('Unknown candidate.'), { status: 404 });
        const candidate = applyDecision(result.rows[0].candidate, decision);
        await client.query('UPDATE probe_lab.review_candidates SET candidate=$2::jsonb, updated_at=now() WHERE id=$1',
          [id, JSON.stringify(candidate)]);
        return candidate;
      });
    },
  };
}

module.exports = { applyDecision, createPgReviewStore, queue, unjudgedFields, validateCandidate };
