'use strict';

const https = require('node:https');
const { publicLookup } = require('../net-guard');
const { publicProfileUrl, parseCdx, MAX_CAPTURES } = require('../trace-clues');
const { profileCaptureDeniedHost } = require('../probe-engine');
const { isSuppressedUrl, isSuppressed } = require('../suppression');
const { SITES } = require('../config');
const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { eliteSurfaceEnabled } = require('./elite-access');

const HOST = 'web.archive.org';
const SENSITIVE_OVERRIDE_HOSTS = new Set(['forum.breastcancernow.org', 'www.sextfun.com']);
const MAX_BYTES = 256 * 1024;
let active = false;
let lastStarted = 0;

function cdxUrl(profileUrl) {
  const url = new URL(`https://${HOST}/cdx/search/cdx`);
  url.searchParams.set('url', profileUrl);
  url.searchParams.set('matchType', 'exact');
  url.searchParams.set('output', 'json');
  url.searchParams.set('fl', 'timestamp,original,statuscode');
  url.searchParams.set('limit', String(MAX_CAPTURES));
  return url.href;
}

function fetchCdx(url, signal) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.host !== HOST || parsed.username || parsed.password ||
      parsed.pathname !== '/cdx/search/cdx') return Promise.reject(new Error('Invalid archive authority'));
  return new Promise((resolve, reject) => {
    let response;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { response?.destroy(); req.destroy(); finish(new Error('Unavailable')); };
    const req = https.get(parsed, { agent: false, lookup: publicLookup, headers: { Accept: 'application/json' } }, res => {
      response = res;
      if (res.statusCode !== 200) { res.destroy(); return finish(new Error('Unavailable')); }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) { res.destroy(); finish(new Error('Unavailable')); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return finish(new Error('Unavailable'));
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (_) { finish(new Error('Unavailable')); }
      });
      res.on('error', () => finish(new Error('Unavailable')));
      res.on('aborted', () => finish(new Error('Unavailable')));
    });
    const timer = setTimeout(abort, 5000);
    req.on('error', () => finish(new Error('Unavailable')));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

async function handleTraceArchive(req, res, {
  eliteAccess = null, reserve = reservePublicAux, verify = verifyTurnstile,
  fetchArchive = fetchCdx,
} = {}) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const send = (status, data) => {
    if (!res.destroyed && !res.writableEnded) { res.writeHead(status, headers); res.end(JSON.stringify(data)); }
  };
  if (!eliteSurfaceEnabled()) return send(404, { error: 'Unavailable.' });
  const ip = getClientIp(req);
  let body = null, invalidBody = false;
  const caps = { requests: 1, captures: MAX_CAPTURES };
  const token = req.headers?.['x-probe-elite-token'];
  const begin = async (target, effectiveCaps) => {
    try { return await eliteAccess?.beginAttempt({ token, lane: 'trace-archive', target, caps: effectiveCaps }); }
    catch (_) { return { unavailable: true }; }
  };
  const reservation = reserve(ip, '/api/trace-archive');
  if (!reservation.ok) {
    const attempt = await begin(null, {});
    if (!attempt || attempt.unavailable) return send(503, { error: 'Elite access is unavailable.' });
    if (attempt.denied) return send(403, { error: 'Elite access required.' });
    let recorded;
    try { recorded = await attempt.finish('denied', 'rate_limited', null, {}); }
    catch (_) { recorded = { unavailable: true }; }
    return send(recorded?.unavailable ? 503 : recorded?.denied ? 403 : 429,
      { error: recorded?.unavailable ? 'Elite access is unavailable.'
        : recorded?.denied ? 'Elite access required.' : 'Request limit reached.' });
  }
  res.once('finish', reservation.release);
  res.once('close', reservation.release);
  try { body = JSON.parse(await readBody(req, 8192)); }
  catch (_) { invalidBody = true; }
  const target = typeof body?.handle === 'string' ? body.handle : null;
  const attempt = await begin(target, caps);
  if (!attempt || attempt.unavailable) {
    reservation.refund();
    return send(503, { error: 'Elite access is unavailable.' });
  }
  if (attempt.denied) {
    reservation.refund();
    return send(403, { error: 'Elite access required.' });
  }
  const finish = async (outcome, reason, finalTarget = target) => {
    try { return await attempt.finish(outcome, reason, finalTarget, caps); }
    catch (_) { return { unavailable: true }; }
  };
  const deny = async (status, error, reason, finalTarget = target) => {
    const recorded = await finish('denied', reason, finalTarget);
    return send(recorded?.unavailable ? 503 : recorded?.denied ? 403 : status,
      { error: recorded?.unavailable ? 'Elite access is unavailable.'
        : recorded?.denied ? 'Elite access required.' : error });
  };
  if (invalidBody) return deny(400, 'Invalid request.', 'invalid_request');
  let valid = false;
  try { valid = await verify(body?.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true }); }
  catch (_) {}
  if (!valid) { reservation.refund(); return deny(403, 'Security check failed.', 'turnstile_denied'); }
  const profileUrl = publicProfileUrl(body?.profileUrl);
  const handle = body?.handle;
  const sourceId = body?.sourceId;
  const parsedProfile = profileUrl && new URL(profileUrl);
  const host = parsedProfile?.hostname.toLowerCase().replace(/\.$/, '');
  const overrideHost = typeof body?.overrideHost === 'string' ? body.overrideHost.toLowerCase() : null;
  if (!profileUrl || typeof handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(handle) ||
      typeof sourceId !== 'string' || !sourceId.trim() || sourceId.length > 100 ||
      (overrideHost && (overrideHost !== host || !SENSITIVE_OVERRIDE_HOSTS.has(host)))) {
    return deny(400, 'Invalid request.', 'invalid_request', handle);
  }
  try {
    if ((profileCaptureDeniedHost(host) && overrideHost !== host) ||
        isSuppressed(handle, sourceId) || isSuppressedUrl(profileUrl, SITES)) {
      return deny(403, 'Lookup suppressed.', 'suppressed', handle);
    }
  } catch (_) { return deny(503, 'Lookup unavailable.', 'suppression_unavailable', handle); }
  if (res.destroyed || res.writableEnded) return deny(499, 'Lookup unavailable.', 'client_disconnected', handle);
  if (active || Date.now() - lastStarted < 1000) return deny(429, 'Archive capacity reached.', 'capacity_limited', handle);
  active = true;
  lastStarted = Date.now();
  try {
    const audited = await finish('allowed', 'approved', handle);
    if (audited?.unavailable) return send(503, { error: 'Elite access is unavailable.' });
    if (audited?.denied) return send(403, { error: 'Elite access required.' });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const rows = await fetchArchive(cdxUrl(profileUrl), controller.signal);
    const clues = parseCdx(rows, { profileUrl, handle, sourceId, observedAt: new Date().toISOString(), overrideHost });
    return send(200, { clues, requestCount: 1, requestCap: 1, captureCap: MAX_CAPTURES });
  } catch (_) { return send(502, { error: 'Archive index unavailable.' }); }
  finally { active = false; }
}

module.exports = { cdxUrl, fetchCdx, handleTraceArchive };
