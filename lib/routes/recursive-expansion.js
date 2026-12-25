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
    limits = parseLimits(body?.limits);
    if (!isValidUsername(body?.username) || !Array.isArray(body.seeds) ||
        body.seeds.length < 1 || body.seeds.length > 100 ||
        body.seeds.some(seed => !seed || seed.confirmed !== true || !isValidUsername(seed.value) ||
          (seed.label != null && (typeof seed.label !== 'string' || seed.label.length > 100)) ||
          (seed.provenance != null && (typeof seed.provenance !== 'object' || Array.isArray(seed.provenance))))) {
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

module.exports = { recursiveExpansionEnabled, handleRecursiveExpansion };
