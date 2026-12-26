'use strict';

const crypto = require('node:crypto');
const { transaction } = require('./billing/db');

const LANES = Object.freeze(['discourse-activity', 'trace-archive', 'recursive-expansion']);
const ZERO_HASH = '0'.repeat(64);
const MAX_APPLICATION_FIELD = Object.freeze({ name: 100, organisation: 120, purpose: 1000 });
const RECURSIVE_CAP_KEYS = Object.freeze(['maxDepth', 'maxBreadth', 'maxNodes', 'requests', 'perHost']);
const RECURSIVE_CAP_MAXIMA = Object.freeze({ maxDepth: 3, maxBreadth: 10, maxNodes: 20, requests: 2400, perHost: 20 });
const TOKEN_HEADER = 'x-probe-elite-token';
const OPERATOR_HEADER = 'authorization';
const OPERATOR_SECRET_BYTES = 32;
const LOCK_ID = 724196382;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('Non-canonical number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Non-canonical object');
  }
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function validToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

function tokenHash(token) {
  return sha256(typeof token === 'string' ? token : '');
}

function timingSafeHashEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'hex');
  const b = Buffer.from(String(right || ''), 'hex');
  return a.length === 32 && b.length === 32 && crypto.timingSafeEqual(a, b);
}

function validateApplication(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['name', 'organisation', 'purpose', 'acknowledged'].includes(key))) {
    return { error: 'invalid_application' };
  }
  const fields = {};
  for (const [key, max] of Object.entries(MAX_APPLICATION_FIELD)) {
    const value = input[key];
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max ||
        /[\u0000-\u001f\u007f]/.test(value)) return { error: 'invalid_application' };
    fields[key] = value.trim();
  }
  if (input.acknowledged !== true) return { error: 'acknowledgement_required' };
  return { fields: { ...fields, acknowledged: true } };
}

function normalizeCaps(lane, caps) {
  if (lane === 'recursive-expansion') {
    const input = caps && typeof caps === 'object' && !Array.isArray(caps) ? caps : {};
    const output = {};
    for (const key of RECURSIVE_CAP_KEYS) {
      const value = input[key];
      if (Number.isSafeInteger(value) && value >= 1 && value <= RECURSIVE_CAP_MAXIMA[key]) output[key] = value;
    }
    return output;
  }
  const allowed = lane === 'trace-archive'
    ? { requests: 1, captures: 20 }
    : lane === 'discourse-activity'
      ? { requests: 2, hostRequestsPerHour: 12, actions: 20, items: 25, clues: 10 }
      : {};
  const output = {};
  for (const [key, maximum] of Object.entries(allowed)) {
    if (Number.isSafeInteger(caps?.[key]) && caps[key] >= 1 && caps[key] <= maximum) output[key] = caps[key];
  }
  return output;
}

function handleHmac(secret, handle) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < OPERATOR_SECRET_BYTES ||
      typeof handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(handle)) return null;
  return crypto.createHmac('sha256', secret).update(handle.toLowerCase()).digest('hex');
}

function auditRecordHash(record) {
  const { recordHash: _ignored, ...fields } = record;
  return sha256(canonicalJson(fields));
}

function validTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  try { return new Date(value).toISOString() === value; } catch (_) { return false; }
}

function validAuditRecord(record, expectedSequence, expectedPrevious) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const keys = ['sequence', 'timestamp', 'applicantId', 'lane', 'outcome',
    'reasonCode', 'targetHandleHmac', 'caps', 'prevHash', 'recordHash'].sort();
  if (canonicalJson(Object.keys(record).sort()) !== canonicalJson(keys)) return false;
  if (!Number.isSafeInteger(record.sequence) || record.sequence !== expectedSequence ||
      !validTimestamp(record.timestamp) ||
      (record.applicantId !== null && (typeof record.applicantId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.applicantId))) ||
      ![...LANES, 'application', 'operator', 'audit-export'].includes(record.lane) ||
      !['allowed', 'denied'].includes(record.outcome) ||
      typeof record.reasonCode !== 'string' || !/^[a-z0-9_]{1,64}$/.test(record.reasonCode) ||
      (record.targetHandleHmac !== null && !/^[a-f0-9]{64}$/.test(record.targetHandleHmac)) ||
      !record.caps || typeof record.caps !== 'object' || Array.isArray(record.caps) ||
      Object.values(record.caps).some(value => !Number.isSafeInteger(value) || value < 1) ||
      Object.keys(record.caps).some(key => {
        const allowed = record.lane === 'recursive-expansion' ? RECURSIVE_CAP_KEYS
          : record.lane === 'trace-archive' ? ['requests', 'captures']
            : record.lane === 'discourse-activity'
              ? ['requests', 'hostRequestsPerHour', 'actions', 'items', 'clues'] : [];
        const maxima = record.lane === 'recursive-expansion' ? RECURSIVE_CAP_MAXIMA
          : record.lane === 'trace-archive' ? { requests: 1, captures: 20 }
            : record.lane === 'discourse-activity'
              ? { requests: 2, hostRequestsPerHour: 12, actions: 20, items: 25, clues: 10 } : {};
        return !allowed.includes(key) || record.caps[key] > maxima[key];
      }) ||
      typeof record.prevHash !== 'string' || record.prevHash !== expectedPrevious ||
      typeof record.recordHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.recordHash)) return false;
  try { return auditRecordHash(record) === record.recordHash; } catch (_) { return false; }
}

function verifyAuditChain(records) {
  if (!Array.isArray(records)) return { ok: false, error: 'audit_chain_invalid' };
  let previous = ZERO_HASH;
  const canonical = [];
  for (let index = 0; index < records.length; index++) {
    const row = records[index];
    if (!validAuditRecord(row, index + 1, previous)) return { ok: false, error: 'audit_chain_invalid' };
    canonical.push(row);
    previous = row.recordHash;
  }
  return { ok: true, records: canonical, head: previous };
}

function makeAuditRecord(input, sequence, timestamp, prevHash) {
  const record = {
    sequence,
    timestamp: new Date(timestamp).toISOString(),
    applicantId: input.applicantId || null,
    lane: input.lane,
    outcome: input.outcome,
    reasonCode: input.reasonCode,
    targetHandleHmac: input.targetHandleHmac || null,
    caps: normalizeCaps(input.lane, input.caps),
    prevHash,
  };
  record.recordHash = auditRecordHash(record);
  return record;
}

function createMemoryEliteStore({ now = () => new Date() } = {}) {
  const applications = new Map();
  const audits = [];
  let tail = Promise.resolve();
  const serialized = action => {
    const next = tail.then(action, action);
    tail = next.catch(() => {});
    return next;
  };
  const append = (input, applicantId = input.applicantId || null) => serialized(() => {
    const record = makeAuditRecord({ ...input, applicantId }, audits.length + 1, now(), audits.at(-1)?.recordHash || ZERO_HASH);
    audits.push(record);
    return record;
  });
  return {
    enabled: true,
    enabled: true,
    async apply(fields, hash) {
      return serialized(async () => {
        const id = crypto.randomUUID();
        const createdAt = now().toISOString();
        const application = { id, ...fields, tokenHash: hash, status: 'applied', createdAt, updatedAt: createdAt };
        applications.set(id, application);
        const record = makeAuditRecord({ applicantId: id, lane: 'application', outcome: 'allowed',
          reasonCode: 'application_submitted', caps: {} }, audits.length + 1, now(), audits.at(-1)?.recordHash || ZERO_HASH);
        audits.push(record);
        return { application: publicApplication(application), record };
      });
    },
    async lookup(hash) {
      for (const application of applications.values()) {
        if (timingSafeHashEqual(application.tokenHash, hash)) return { ...application };
      }
      return null;
    },
    async finalizeAttempt(hash, input) {
      return serialized(async () => {
        let application = null;
        if (hash) {
          for (const candidate of applications.values()) {
            if (timingSafeHashEqual(candidate.tokenHash, hash)) { application = candidate; break; }
          }
        }
        const allowed = Boolean(application && application.status === 'approved' && input.outcome === 'allowed');
        const authorized = Boolean(application && application.status === 'approved');
        const reasonCode = application?.status === 'revoked' ? 'application_revoked'
          : application && application.status !== 'approved' ? `application_${application.status}`
            : !application ? 'unknown_token' : input.reasonCode;
        const record = makeAuditRecord({
          ...input,
          applicantId: application?.id || null,
          outcome: allowed ? 'allowed' : 'denied',
          reasonCode: allowed ? input.reasonCode : reasonCode,
        }, audits.length + 1, now(), audits.at(-1)?.recordHash || ZERO_HASH);
        audits.push(record);
        return { allowed, authorized, record };
      });
    },
    async findById(id) { return applications.has(id) ? { ...applications.get(id) } : null; },
    async listApplications() {
      return [...applications.values()].map(publicApplication).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async transition(id, action) {
      return serialized(async () => {
        const application = applications.get(id);
        const next = action === 'approve' && application?.status === 'applied' ? 'approved'
          : action === 'refuse' && application?.status === 'applied' ? 'refused'
            : action === 'revoke' && application?.status === 'approved' ? 'revoked' : null;
        if (!next) return null;
        const updatedAt = now().toISOString();
        application.status = next;
        application.updatedAt = updatedAt;
        const record = makeAuditRecord({ applicantId: id, lane: 'operator', outcome: 'allowed',
          reasonCode: `application_${action}d`.replace('refusedd', 'refused'), caps: {} },
        audits.length + 1, now(), audits.at(-1)?.recordHash || ZERO_HASH);
        audits.push(record);
        return { application: publicApplication(application), record };
      });
    },
    async record(input) { return append(input, input.applicantId || null); },
    async appendAndReadExport() {
      return serialized(() => {
        const record = makeAuditRecord({ applicantId: null, lane: 'audit-export', outcome: 'allowed',
          reasonCode: 'operator_export', caps: {} }, audits.length + 1, now(), audits.at(-1)?.recordHash || ZERO_HASH);
        audits.push(record);
        const snapshot = audits.map(item => ({ ...item, caps: { ...item.caps } }));
        const verified = verifyAuditChain(snapshot);
        if (!verified.ok) throw new Error('audit_chain_invalid');
        return verified.records;
      });
    },
    async readAudit() {
      const verified = verifyAuditChain(audits);
      if (!verified.ok) throw new Error('audit_chain_invalid');
      return verified.records.map(item => ({ ...item, caps: { ...item.caps } }));
    },
  };
}

function publicApplication(application) {
  const { tokenHash: _tokenHash, ...safe } = application;
  return safe;
}

function createPgEliteStore(createPool) {
  let pool;
  const getPool = () => (pool ||= createPool());
  const locked = action => transaction(getPool(), async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    return action(client);
  });
  const appendWithin = async (client, input) => {
    const head = await client.query('SELECT sequence, record_hash FROM probe_elite.audit_head WHERE id=1 FOR UPDATE');
    if (head.rowCount !== 1 || !Number.isSafeInteger(Number(head.rows[0].sequence)) ||
        !/^[a-f0-9]{64}$/.test(head.rows[0].record_hash)) throw new Error('elite_audit_head_unavailable');
    const sequence = Number(head.rows[0].sequence) + 1;
    const previous = head.rows[0].record_hash;
    const record = makeAuditRecord(input, sequence, new Date().toISOString(), previous);
    await client.query(`INSERT INTO probe_elite.audit_records
      (sequence, recorded_at, applicant_id, lane, outcome, reason_code,
       target_handle_hmac, caps, prev_hash, record_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)`, [
      record.sequence, record.timestamp, record.applicantId, record.lane, record.outcome,
      record.reasonCode, record.targetHandleHmac, JSON.stringify(record.caps),
      record.prevHash, record.recordHash,
    ]);
    const updated = await client.query('UPDATE probe_elite.audit_head SET sequence=$1, record_hash=$2 WHERE id=1',
      [record.sequence, record.recordHash]);
    if (updated.rowCount !== 1) throw new Error('elite_audit_head_unavailable');
    return record;
  };
  const checkedSnapshot = async client => {
    const rows = rowsFrom(await client.query('SELECT * FROM probe_elite.audit_records ORDER BY sequence'));
    const head = await client.query('SELECT sequence, record_hash FROM probe_elite.audit_head WHERE id=1');
    const verified = verifyAuditChain(rows);
    if (!verified.ok || head.rowCount !== 1 ||
        Number(head.rows[0].sequence) !== rows.length ||
        head.rows[0].record_hash !== verified.head) throw new Error('audit_chain_invalid');
    return verified.records;
  };
  const rowsFrom = result => result.rows.map(row => ({
    sequence: Number(row.sequence),
    timestamp: new Date(row.recorded_at).toISOString(),
    applicantId: row.applicant_id,
    lane: row.lane,
    outcome: row.outcome,
    reasonCode: row.reason_code,
    targetHandleHmac: row.target_handle_hmac,
    caps: row.caps,
    prevHash: row.prev_hash,
    recordHash: row.record_hash,
  }));
  const applicationFrom = row => row && ({
    id: row.id, name: row.applicant_name, organisation: row.organisation,
    purpose: row.purpose, acknowledged: row.acknowledged, status: row.status,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
  });
  return {
    async apply(fields, hash) {
      return locked(async client => {
        const inserted = await client.query(`INSERT INTO probe_elite.applications
          (applicant_name, organisation, purpose, acknowledged, token_hash)
          VALUES ($1,$2,$3,true,$4) RETURNING *`, [fields.name, fields.organisation, fields.purpose, hash]);
        const application = applicationFrom(inserted.rows[0]);
        const record = await appendWithin(client, { applicantId: application.id, lane: 'application',
          outcome: 'allowed', reasonCode: 'application_submitted', caps: {} });
        return { application, record };
      });
    },
    async lookup(hash) {
      const result = await getPool().query('SELECT * FROM probe_elite.applications WHERE token_hash=$1 LIMIT 1', [hash]);
      const row = result.rows[0];
      return row && timingSafeHashEqual(row.token_hash, hash) ? applicationFrom(row) : null;
    },
    async finalizeAttempt(hash, input) {
      return locked(async client => {
        let application = null;
        if (hash) {
          const result = await client.query('SELECT * FROM probe_elite.applications WHERE token_hash=$1 LIMIT 1 FOR UPDATE', [hash]);
          const row = result.rows[0];
          if (row && timingSafeHashEqual(row.token_hash, hash)) application = applicationFrom(row);
        }
        const allowed = Boolean(application && application.status === 'approved' && input.outcome === 'allowed');
        const authorized = Boolean(application && application.status === 'approved');
        const reasonCode = application?.status === 'revoked' ? 'application_revoked'
          : application && application.status !== 'approved' ? `application_${application.status}`
            : !application ? 'unknown_token' : input.reasonCode;
        const record = await appendWithin(client, {
          ...input,
          applicantId: application?.id || null,
          outcome: allowed ? 'allowed' : 'denied',
          reasonCode: allowed ? input.reasonCode : reasonCode,
        });
        return { allowed, authorized, record };
      });
    },
    async findById(id) {
      const result = await getPool().query('SELECT * FROM probe_elite.applications WHERE id=$1', [id]);
      return applicationFrom(result.rows[0]);
    },
    async listApplications() {
      const result = await getPool().query(`SELECT * FROM probe_elite.applications ORDER BY created_at,id`);
      return result.rows.map(applicationFrom);
    },
    async transition(id, action) {
      return locked(async client => {
        const result = await client.query('SELECT * FROM probe_elite.applications WHERE id=$1 FOR UPDATE', [id]);
        const current = applicationFrom(result.rows[0]);
        const next = action === 'approve' && current?.status === 'applied' ? 'approved'
          : action === 'refuse' && current?.status === 'applied' ? 'refused'
            : action === 'revoke' && current?.status === 'approved' ? 'revoked' : null;
        if (!next) return null;
        const updated = await client.query(`UPDATE probe_elite.applications SET status=$2, updated_at=now()
          WHERE id=$1 RETURNING *`, [id, next]);
        const application = applicationFrom(updated.rows[0]);
        const record = await appendWithin(client, { applicantId: id, lane: 'operator', outcome: 'allowed',
          reasonCode: `application_${action}d`.replace('refusedd', 'refused'), caps: {} });
        return { application, record };
      });
    },
    async record(input) { return locked(client => appendWithin(client, input)); },
    async appendAndReadExport() {
      return locked(async client => {
        await appendWithin(client, { applicantId: null, lane: 'audit-export', outcome: 'allowed',
          reasonCode: 'operator_export', caps: {} });
        return checkedSnapshot(client);
      });
    },
    async readAudit() {
      return locked(checkedSnapshot);
    },
  };
}

function createEliteAccess({ enabled, secret, store }) {
  const active = enabled === true && typeof secret === 'string' &&
    Buffer.byteLength(secret) >= OPERATOR_SECRET_BYTES && store && store.enabled !== false;
  const lookup = async token => {
    if (!active) throw new Error('elite_access_unavailable');
    if (!validToken(token)) return null;
    const application = await store.lookup(tokenHash(token));
    return application || null;
  };
  const append = async (data, applicantId = null) => {
    const record = await store.record({
      applicantId,
      lane: data.lane,
      outcome: data.outcome,
      reasonCode: data.reasonCode,
      targetHandleHmac: handleHmac(secret, data.target),
      caps: normalizeCaps(data.lane, data.caps),
    });
    return record;
  };
  return {
    enabled: Boolean(active),
    async beginAttempt({ token, lane, target = null, caps = {} }) {
      if (!active) return { unavailable: true };
      let application = null;
      try { application = await lookup(token); }
      catch (_) { return { unavailable: true }; }
      if (!LANES.includes(lane)) return { unavailable: true };
      const fail = async (applicantId, reasonCode) => {
        try {
          await append({ lane, outcome: 'denied', reasonCode, target, caps }, applicantId);
          return { denied: true };
        } catch (_) { return { unavailable: true }; }
      };
      if (!application) return fail(null, 'unknown_token');
      if (application.status !== 'approved') {
        const reason = application.status === 'applied' ? 'application_pending'
          : application.status === 'refused' ? 'application_refused'
            : application.status === 'revoked' ? 'application_revoked' : 'application_unavailable';
        return fail(application.id, reason);
      }
      let finished = false;
      return {
        applicantId: application.id,
        async finish(outcome, reasonCode, finalTarget = target, finalCaps = caps) {
          if (finished) return { unavailable: true };
          finished = true;
          try {
            const result = await store.finalizeAttempt(tokenHash(token), {
              applicantId: application.id, lane, outcome, reasonCode,
              targetHandleHmac: handleHmac(secret, finalTarget),
              caps: normalizeCaps(lane, finalCaps),
            });
            if (!result.authorized) return { denied: true };
            return result.allowed ? { allowed: true } : { recorded: true };
          } catch (_) { return { unavailable: true }; }
        },
      };
    },
    async submitApplication(input) {
      if (!active) throw new Error('elite_access_unavailable');
      const validated = validateApplication(input);
      if (validated.error) {
        const error = new Error(validated.error);
        error.code = validated.error;
        throw error;
      }
      const token = crypto.randomBytes(32).toString('base64url');
      const result = await store.apply(validated.fields, tokenHash(token));
      return { ...result.application, token };
    },
    async status(token) {
      const application = await lookup(token);
      return application ? publicApplication(application) : null;
    },
    async ownAudit(token) {
      const application = await lookup(token);
      if (!application) return null;
      const records = await store.readAudit();
      const verified = verifyAuditChain(records);
      if (!verified.ok) throw new Error('audit_chain_invalid');
      return verified.records.filter(row => row.applicantId === application.id);
    },
    async listApplications() {
      if (!active) throw new Error('elite_access_unavailable');
      return store.listApplications();
    },
    async transition(id, action) {
      if (!active) throw new Error('elite_access_unavailable');
      return store.transition(id, action);
    },
    async exportAudit() {
      if (!active) throw new Error('elite_access_unavailable');
      const rows = await store.appendAndReadExport();
      const verified = verifyAuditChain(rows);
      if (!verified.ok) throw new Error('audit_chain_invalid');
      return verified.records;
    },
    async auditDenied({ applicantId = null, lane, reasonCode, target = null, caps = {} }) {
      if (!active) return false;
      try {
        await append({ lane, outcome: 'denied', reasonCode, target, caps }, applicantId);
        return true;
      } catch (_) { return false; }
    },
  };
}

function publicApplication(application) {
  if (!application) return null;
  const { tokenHash: _tokenHash, ...safe } = application;
  return safe;
}

function createUnavailableStore() {
  const unavailable = () => { throw new Error('elite_store_unavailable'); };
  return new Proxy({ enabled: false }, { get: (target, key) => key in target ? target[key] : unavailable });
}

module.exports = {
  LANES, ZERO_HASH, TOKEN_HEADER, OPERATOR_HEADER, OPERATOR_SECRET_BYTES,
  canonicalJson, tokenHash, validToken, validateApplication, normalizeCaps, handleHmac,
  auditRecordHash, verifyAuditChain, createMemoryEliteStore, createPgEliteStore,
  createEliteAccess, createUnavailableStore, publicApplication,
};
