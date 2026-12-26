'use strict';

const { isProductionEnv, getScanSites } = require('../config');
const { filterNormalSources } = require('../scan-waves');
const { isValidUsername } = require('../validation');
const { isSuppressed } = require('../suppression');
const { getClientIp, readBody } = require('../request');
const { reserveScanSlot, refundScanSlot, acquireScanCapacity, releaseScanCapacity,
  verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { parseLimits, runExpansion } = require('../recursive-expansion');

function recursiveExpansionEnabled(env = process.env) {
  const production = env.NODE_ENV === 'production' || isProductionEnv(env);
  return env.PROBE_STAGING === '1' && (!production ||
    env.RENDER_SERVICE_NAME === 'probe-staging' || env.PROBE_SERVICE_NAME === 'probe-staging');
}

async function handleRecursiveExpansion(req, res, {
  eliteAccess = null,
  verify = verifyTurnstile,
  reserve = reserveScanSlot,
  refund = refundScanSlot,
  acquireCapacity = acquireScanCapacity,
  releaseCapacity = releaseScanCapacity,
  run = runExpansion,
  suppressed = isSuppressed,
  getSites = getScanSites,
} = {}) {
  const json = (status, error) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error }));
  };
  if (!recursiveExpansionEnabled()) return json(404, 'Not found.');
  const { DEFAULTS } = require('../recursive-expansion');
  let body = null, limits = { ...DEFAULTS }, invalidBody = false;
  if (req.method === 'POST') {
    try {
      body = JSON.parse(await readBody(req, 32768));
      limits = parseLimits(body?.limits);
    } catch (_) {
      invalidBody = true;
      try { limits = parseLimits(undefined); } catch (_) {}
    }
  }
  let attempt;
  try {
    attempt = await eliteAccess?.beginAttempt({ token: req.headers?.['x-probe-elite-token'],
      lane: 'recursive-expansion', target: typeof body?.username === 'string' ? body.username : null, caps: limits });
  } catch (_) { attempt = { unavailable: true }; }
  if (!attempt || attempt.unavailable) return json(503, 'Elite access is unavailable.');
  if (attempt.denied) return json(403, 'Elite access required.');
  let auditFinished = false;
  const finish = async (outcome, reason, target = typeof body?.username === 'string' ? body.username : null) => {
    if (auditFinished) return { unavailable: true };
    auditFinished = true;
    try { return await attempt.finish(outcome, reason, target, limits); }
    catch (_) { return { unavailable: true }; }
  };
  const deny = async (status, message, reason) => {
    const recorded = await finish('denied', reason);
    return json(recorded?.unavailable ? 503 : recorded?.denied ? 403 : status,
      recorded?.unavailable ? 'Elite access is unavailable.'
        : recorded?.denied ? 'Elite access required.' : message);
  };
  if (req.method !== 'POST') return deny(405, 'Method not allowed.', 'method_not_allowed');
  if (invalidBody) return deny(400, 'Invalid request.', 'invalid_request');
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !isValidUsername(body.username) || !Array.isArray(body.seeds) ||
      body.seeds.length < 1 || body.seeds.length > 100 ||
      body.seeds.some(seed => !seed || typeof seed !== 'object' || Array.isArray(seed) ||
        seed.confirmed !== true || !isValidUsername(seed.value) ||
        (seed.label != null && (typeof seed.label !== 'string' || seed.label.length > 100)) ||
        (seed.provenance != null && (typeof seed.provenance !== 'object' || Array.isArray(seed.provenance))))) {
    return deny(400, 'Invalid request.', 'invalid_request');
  }
  if (res.destroyed) return deny(499, 'Search is temporarily unavailable.', 'client_disconnected');
  try {
    if (suppressed(body.username)) return deny(403, 'This search is unavailable due to a removal request.', 'suppressed');
  } catch (_) { return deny(503, 'Search is temporarily unavailable.', 'suppression_unavailable'); }
  const ip = getClientIp(req);
  if (!reserve(ip)) return deny(429, 'Scan limit reached.', 'scan_rate_limited');
  let unusedReservation = true, holdsCapacity = false, capacity = null;
  const controller = new AbortController();
  const close = () => {
    controller.abort();
    if (capacity) capacity.cancel();
  };
  res.once('close', close);
  try {
    const valid = await verify(body.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true });
    if (controller.signal.aborted) return await deny(499, 'Search is temporarily unavailable.', 'client_disconnected');
    if (!valid) return await deny(403, 'Security check failed.', 'turnstile_denied');
    capacity = acquireCapacity(() => {});
    if (!capacity) return await deny(503, 'PROBE is busy right now.', 'capacity_unavailable');
    const granted = await capacity.ready;
    if (!granted) return await deny(499, 'Search is temporarily unavailable.', 'client_disconnected');
    if (controller.signal.aborted) {
      releaseCapacity();
      return await deny(499, 'Search is temporarily unavailable.', 'client_disconnected');
    }
    holdsCapacity = true;
    const audited = await finish('allowed', 'approved');
    if (audited?.unavailable) return json(503, 'Elite access is unavailable.');
    if (audited?.denied) return json(403, 'Elite access required.');
    const sites = filterNormalSources(getSites());
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = event => {
      if (!controller.signal.aborted && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    await run({ username: body.username, seeds: body.seeds, limits, sites, send,
      signal: controller.signal, reserveNode: () => {
        if (unusedReservation) { unusedReservation = false; return true; }
        return reserve(ip);
      } });
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (_) {
    if (!auditFinished) {
      const recorded = await finish('denied', 'lane_unavailable');
      if (recorded?.unavailable) return json(503, 'Elite access is unavailable.');
    }
    if (!res.headersSent) json(503, 'Search is temporarily unavailable.');
    else if (!res.destroyed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: 'Search is temporarily unavailable.' })}\n\n`);
      res.end();
    }
  } finally {
    if (!auditFinished) await finish('denied', 'client_disconnected');
    if (unusedReservation) refund(ip);
    if (holdsCapacity) releaseCapacity();
    res.removeListener('close', close);
  }
}

module.exports = { recursiveExpansionEnabled, handleRecursiveExpansion };
