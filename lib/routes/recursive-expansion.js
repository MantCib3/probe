'use strict';

const crypto = require('node:crypto');
const { isProductionEnv, getScanSites } = require('../config');
const { filterNormalSources } = require('../scan-waves');
const { isValidUsername } = require('../validation');
const { isSuppressed } = require('../suppression');
const { getClientIp, readBody } = require('../request');
const { reserveScanSlot, refundScanSlot, acquireScanCapacity, releaseScanCapacity,
  verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { parseLimits, runExpansion } = require('../recursive-expansion');

const recursiveLeadTokenKey = crypto.randomBytes(32);
const issuedRecursiveLeads = new Map();
const RECURSIVE_LEAD_TOKEN_TTL_MS = 5 * 60 * 1000;

function recursiveExpansionEnabled(env = process.env) {
  const production = env.NODE_ENV === 'production' || isProductionEnv(env);
  return env.PROBE_STAGING === '1' && (!production ||
    env.RENDER_SERVICE_NAME === 'probe-staging' || env.PROBE_SERVICE_NAME === 'probe-staging');
}

function recursiveLeadKey(username, value) {
  return `${username.toLowerCase()}\0${value.toLowerCase()}`;
}

function pruneRecursiveLeads(now = Date.now()) {
  for (const [key, lead] of issuedRecursiveLeads) {
    if (lead.expiresAt <= now) issuedRecursiveLeads.delete(key);
  }
}

function signRecursiveLead(username, node, now = Date.now()) {
  pruneRecursiveLeads(now);
  const payload = {
    username: username.toLowerCase(),
    value: node.value.toLowerCase(),
    depth: node.depth,
    parent: node.parent.toLowerCase(),
    path: node.path.map(value => value.toLowerCase()),
    expiresAt: now + RECURSIVE_LEAD_TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', recursiveLeadTokenKey).update(encoded).digest('base64url');
  issuedRecursiveLeads.set(recursiveLeadKey(username, node.value), payload);
  return `${encoded}.${signature}`;
}

function verifyRecursiveLead(seed, username, now = Date.now()) {
  if (typeof seed.confirmationToken !== 'string') return false;
  const [encoded, suppliedSignature, extra] = seed.confirmationToken.split('.');
  if (!encoded || !suppliedSignature || extra) return false;
  const expected = crypto.createHmac('sha256', recursiveLeadTokenKey).update(encoded).digest();
  let actual;
  try { actual = Buffer.from(suppliedSignature, 'base64url'); } catch (_) { return false; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  let payload;
  try { payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); } catch (_) { return false; }
  const issued = issuedRecursiveLeads.get(recursiveLeadKey(username, seed.value));
  const path = Array.isArray(seed.path) ? seed.path.map(value => value.toLowerCase()) : [];
  return Boolean(issued && payload && payload.expiresAt > now &&
    payload.username === username.toLowerCase() && payload.value === seed.value.toLowerCase() &&
    payload.depth === seed.depth && payload.parent === seed.parent?.toLowerCase() &&
    JSON.stringify(payload.path) === JSON.stringify(path) &&
    JSON.stringify(issued.path) === JSON.stringify(path) && issued.depth === seed.depth);
}

async function handleRecursiveExpansion(req, res) {
  const json = (status, error) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error }));
  };
  if (!recursiveExpansionEnabled()) return json(404, 'Not found.');
  if (req.method !== 'POST') return json(405, 'Method not allowed.');
  let body, limits;
  try {
    body = JSON.parse(await readBody(req, 32768));
    pruneRecursiveLeads();
    limits = parseLimits(body?.limits);
    const seed = Array.isArray(body?.seeds) && body.seeds.length === 1 ? body.seeds[0] : null;
    const validSeed = seed => {
      if (!seed || seed.confirmed !== true || !isValidUsername(seed.value) ||
          (seed.label != null && (typeof seed.label !== 'string' || seed.label.length > 100)) ||
          (seed.provenance != null && (typeof seed.provenance !== 'object' || Array.isArray(seed.provenance))) ||
          (seed.depth != null && (!Number.isSafeInteger(seed.depth) || seed.depth < 1 || seed.depth > limits.maxDepth)) ||
          (seed.parent != null && (typeof seed.parent !== 'string' || !isValidUsername(seed.parent)))) return false;
      const issued = issuedRecursiveLeads.get(recursiveLeadKey(body.username, seed.value));
      if (seed.path == null) return !issued && (seed.depth == null || seed.depth === 1 && seed.parent == null);
      const pathValid = Array.isArray(seed.path) && seed.path.length >= 2 && seed.path.length <= limits.maxDepth + 1 &&
        seed.path.every(isValidUsername) && seed.path[0].toLowerCase() === body.username.toLowerCase() &&
        seed.path.at(-1).toLowerCase() === seed.value.toLowerCase() &&
        (seed.depth == null || seed.depth === seed.path.length - 1) &&
        (seed.parent == null || seed.parent.toLowerCase() === seed.path.at(-2)?.toLowerCase());
      if (!pathValid) return false;
      if (issued && (issued.expiresAt <= Date.now() ||
          issued.depth !== seed.depth || JSON.stringify(issued.path) !== JSON.stringify(seed.path.map(value => value.toLowerCase())))) return false;
      return (seed.depth ?? seed.path.length - 1) < 2 || verifyRecursiveLead(seed, body.username);
    };
    if (!isValidUsername(body?.username) || !Array.isArray(body.seeds) ||
        body.seeds.length !== 1 || !validSeed(seed)) {
      throw new TypeError('Invalid request');
    }
  } catch (_) { return json(400, 'Invalid request.'); }
  if (res.destroyed) return;
  try {
    if (isSuppressed(body.username)) return json(403, 'This search is unavailable due to a removal request.');
  } catch (_) { return json(503, 'Search is temporarily unavailable.'); }
  const ip = getClientIp(req);
  if (!reserveScanSlot(ip)) return json(429, 'Scan limit reached.');
  let unusedReservation = true, holdsCapacity = false, capacity = null;
  const controller = new AbortController();
  const close = () => {
    controller.abort();
    if (capacity) capacity.cancel();
  };
  res.once('close', close);
  try {
    const valid = await verifyTurnstile(body.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true });
    if (controller.signal.aborted) return;
    if (!valid) return json(403, 'Security check failed.');
    capacity = acquireScanCapacity(() => {});
    if (!capacity) return json(503, 'PROBE is busy right now.');
    const granted = await capacity.ready;
    if (!granted) return;
    if (controller.signal.aborted) { releaseScanCapacity(); return; }
    holdsCapacity = true;
    const sites = filterNormalSources(getScanSites());
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = event => {
      if (event?.type === 'node' && event.node && event.node.explicitlyConfirmed === false &&
          event.node.depth >= 2 && Array.isArray(event.node.path) &&
          event.node.path.every(isValidUsername) && isValidUsername(event.node.parent)) {
        event = { ...event, node: { ...event.node,
          confirmationToken: signRecursiveLead(body.username, event.node) } };
      }
      if (!controller.signal.aborted && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    await runExpansion({ username: body.username, seeds: body.seeds, limits, sites, send,
      signal: controller.signal, reserveNode: () => {
        if (unusedReservation) { unusedReservation = false; return true; }
        return reserveScanSlot(ip);
      } });
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (_) {
    if (!res.headersSent) json(503, 'Search is temporarily unavailable.');
    else if (!res.destroyed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: 'Search is temporarily unavailable.' })}\n\n`);
      res.end();
    }
  } finally {
    if (unusedReservation) refundScanSlot(ip);
    if (holdsCapacity) releaseScanCapacity();
    res.removeListener('close', close);
  }
}

module.exports = { recursiveExpansionEnabled, handleRecursiveExpansion, signRecursiveLead };
