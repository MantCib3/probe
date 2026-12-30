'use strict';

const https = require('node:https');
const { TIMEOUT_MS, MAX_BODY } = require('./config');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { validIso } = require('./enrichment');
const { createClue } = require('./clues');

const DID = /^did:plc:[a-z2-7]{24}$/;
const HANDLE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SHORT_HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ATDID = /^did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9._:%-]+)$/;
const CAVEAT = 'Formerly used by this DID between the PLC operation dates; may now belong to someone else — lead only, not identity proof.';

function normalizeHandle(value) {
  if (typeof value !== 'string') return null;
  const handle = value.toLowerCase();
  if (SHORT_HANDLE.test(handle)) return `${handle}.bsky.social`;
  return HANDLE.test(handle) ? handle : null;
}

function actorProfile(body, username) {
  const expected = normalizeHandle(username);
  if (!expected || typeof body !== 'string') return null;
  try {
    const profile = JSON.parse(body);
    return profile && typeof profile === 'object' && !Array.isArray(profile) &&
      typeof profile.handle === 'string' && profile.handle.toLowerCase() === expected &&
      typeof profile.did === 'string' && ATDID.test(profile.did) ? profile : null;
  } catch (_) {
    return null;
  }
}

function isActorNotFound(body) {
  if (typeof body !== 'string') return false;
  try {
    const response = JSON.parse(body);
    return response && typeof response === 'object' && !Array.isArray(response) &&
      response.error === 'ActorNotFound';
  } catch (_) {
    return false;
  }
}

function auditUrl(did) {
  return typeof did === 'string' && DID.test(did) ? `https://plc.directory/${did}/log/audit` : null;
}

function parseAuditLog(payload, did) {
  const url = auditUrl(did);
  if (!url || !Array.isArray(payload)) return null;
  const operations = payload.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object' || entry.nullified === true ||
        (entry.did != null && entry.did !== did) || !entry.operation ||
        !Array.isArray(entry.operation.alsoKnownAs)) return [];
    const date = validIso(entry.createdAt);
    if (!date) return [];
    const handles = [...new Set(entry.operation.alsoKnownAs.flatMap(value => {
      if (typeof value !== 'string' || !value.startsWith('at://')) return [];
      const handle = value.slice(5).toLowerCase();
      return HANDLE.test(handle) ? [handle] : [];
    }))].sort();
    // A nonempty array containing only unsupported aliases is not a reliable
    // indication that all previously observed handles were removed.
    if (entry.operation.alsoKnownAs.length && !handles.length) return [];
    return [{ date, handles, cid: typeof entry.cid === 'string' && /^[a-zA-Z0-9]{1,128}$/.test(entry.cid) ? entry.cid : null, index }];
  }).sort((a, b) => a.date.localeCompare(b.date) || a.index - b.index);
  if (!operations.length) return null;

  const active = new Map();
  const former = [];
  for (const op of operations) {
    const next = new Set(op.handles);
    for (const [handle, start] of active) {
      if (!next.has(handle)) {
        former.push({ handle, firstSeen: start.date, superseded: op.date, did,
          auditUrl: url, firstCid: start.cid, supersededCid: op.cid });
        active.delete(handle);
      }
    }
    for (const handle of op.handles) if (!active.has(handle)) active.set(handle, op);
  }
  const current = [...active.keys()].sort();
  return { current, former: former.filter(item => !active.has(item.handle)) };
}

function fetchAudit(url, signal) {
  return new Promise(resolve => {
    if (signal?.aborted || isBlockedHost(new URL(url).hostname)) return resolve(null);
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(value);
    };
    const abort = () => { req.destroy(); finish(null); };
    const req = https.get(url, { lookup: publicLookup, agent: false, headers: { Accept: 'application/json' } }, res => {
      if (res.statusCode !== 200) { res.destroy(); return finish(null); }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BODY) { res.destroy(); return finish(null); }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return finish(null);
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { finish(null); }
      });
      res.on('error', () => finish(null));
      res.on('close', () => { if (!res.complete) finish(null); });
    });
    const timer = setTimeout(abort, TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    req.on('error', () => finish(null));
  });
}

async function formerHandleClues({ did, username, sourceId, signal, fetch = fetchAudit }) {
  const url = auditUrl(did);
  if (!url || signal?.aborted) return [];
  try {
    const history = parseAuditLog(await fetch(url, signal), did);
    if (!history || signal?.aborted) return [];
    const observedAt = new Date().toISOString();
    return history.former.map(item => createClue({
      kind: 'former_username', epistemicState: 'observed',
      target: { handle: username, sourceId },
      payload: { formerHandle: item.handle, proofLevel: 'F1', did, firstSeen: item.firstSeen,
        superseded: item.superseded, firstCid: item.firstCid, supersededCid: item.supersededCid, caveat: CAVEAT },
      provenance: { sourceUrl: url, observedAt, extractionMethod: 'plc_audit_log',
        validFrom: item.firstSeen, validTo: item.superseded },
    })).filter(Boolean);
  } catch (_) { return []; }
}

module.exports = { normalizeHandle, actorProfile, isActorNotFound, auditUrl, parseAuditLog, fetchAudit, formerHandleClues };
