'use strict';

const https = require('node:https');
const { publicLookup } = require('../net-guard');
const { publicProfileUrl, parseCdx, MAX_CAPTURES } = require('../trace-clues');
const { traceCheckMessage } = require('../trace-presentation');
const { profileCaptureDeniedHost } = require('../probe-engine');
const { isSuppressedUrl, isSuppressed } = require('../suppression');
const { SITES } = require('../config');
const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');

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

async function handleTraceArchive(req, res) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const send = (status, data) => {
    if (!res.destroyed && !res.writableEnded) { res.writeHead(status, headers); res.end(JSON.stringify(data)); }
  };
  if (process.env.PROBE_STAGING !== '1') return send(404, { error: 'Unavailable.' });
  const ip = getClientIp(req);
  const reservation = reservePublicAux(ip, '/api/trace-archive');
  if (!reservation.ok) return send(429, { error: 'Request limit reached.' });
  res.once('finish', reservation.release);
  res.once('close', reservation.release);
  let body;
  try { body = JSON.parse(await readBody(req, 8192)); }
  catch (_) { return send(400, { error: 'Invalid request.' }); }
  const valid = await verifyTurnstile(body?.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true });
  if (!valid) { reservation.refund(); return send(403, { error: 'Security check failed.' }); }
  const profileUrl = publicProfileUrl(body?.profileUrl);
  const handle = body?.handle;
  const sourceId = body?.sourceId;
  const parsedProfile = profileUrl && new URL(profileUrl);
  const host = parsedProfile?.hostname.toLowerCase().replace(/\.$/, '');
  const overrideHost = typeof body?.overrideHost === 'string' ? body.overrideHost.toLowerCase() : null;
  if (!profileUrl || typeof handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(handle) ||
      typeof sourceId !== 'string' || !sourceId.trim() || sourceId.length > 100 ||
      (overrideHost && (overrideHost !== host || !SENSITIVE_OVERRIDE_HOSTS.has(host)))) {
    return send(400, { error: 'Invalid request.' });
  }
  try {
    if ((profileCaptureDeniedHost(host) && overrideHost !== host) ||
        isSuppressed(handle, sourceId) || isSuppressedUrl(profileUrl, SITES)) {
      return send(403, { error: 'Lookup suppressed.' });
    }
  } catch (_) { return send(503, { error: 'Lookup unavailable.' }); }
  if (res.destroyed || res.writableEnded) return;
  if (active || Date.now() - lastStarted < 1000) return send(429, { error: 'Archive capacity reached.' });
  active = true;
  lastStarted = Date.now();
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const queryDate = new Date().toISOString();
  try {
    const rows = await fetchCdx(cdxUrl(profileUrl), controller.signal);
    const clues = parseCdx(rows, { profileUrl, handle, sourceId, observedAt: queryDate, overrideHost });
    const checks = [{ source: 'Wayback CDX', status: 'complete', queryDate }];
    const items = clues.map(clue => clue.payload.presentation);
    const archiveTrace = { checks, items, message: traceCheckMessage(checks, items.length > 0) };
    return send(200, { clues, archiveTrace, requestCount: 1, requestCap: 1, captureCap: MAX_CAPTURES });
  } catch (_) { return send(502, { error: 'Archive index unavailable.' }); }
  finally { active = false; }
}

module.exports = { cdxUrl, fetchCdx, handleTraceArchive };
