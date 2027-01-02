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
let cooldownUntil = 0;

function archiveError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function retryAfter(value) {
  if (typeof value !== 'string') return 0;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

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
    const abort = () => { response?.destroy(); req.destroy(); finish(archiveError('upstream_error')); };
    const timeout = () => { response?.destroy(); req.destroy(); finish(archiveError('timeout')); };
    const req = https.get(parsed, { agent: false, lookup: publicLookup, headers: {
      Accept: 'application/json', 'User-Agent': 'PROBE (+https://usernameprobe.com)' } }, res => {
      response = res;
      if (res.statusCode !== 200) {
        const delay = retryAfter(res.headers?.['retry-after']);
        if ((res.statusCode === 429 || res.statusCode === 503) && delay > 0) {
          cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
        }
        res.destroy();
        return finish(archiveError(res.statusCode === 429 ? 'rate_limited' : 'upstream_error'));
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) { res.destroy(); finish(archiveError('upstream_error')); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return finish(archiveError('upstream_error'));
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          const rows = text ? JSON.parse(text) : [];
          if (!Array.isArray(rows) || (rows.length && (!Array.isArray(rows[0]) ||
              !rows[0].includes('timestamp') || !rows[0].includes('original')))) throw new Error();
          finish(null, rows);
        } catch (_) { finish(archiveError('upstream_error')); }
      });
      res.on('error', () => finish(archiveError('upstream_error')));
      res.on('aborted', () => finish(archiveError('upstream_error')));
    });
    const timer = setTimeout(timeout, 5000);
    req.on('error', () => finish(archiveError('upstream_error')));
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
  if (Date.now() < cooldownUntil) return send(429, { reason: 'rate_limited', error: 'Archive index asked us to wait before trying again.' });
  if (active || Date.now() - lastStarted < 1000) return send(429, { reason: 'rate_limited', error: 'Archive lookup is busy; please wait before trying again.' });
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
    return send(200, { clues, archiveTrace, reason: rows.length <= 1 ? 'checked_empty' : 'checked',
      requestCount: 1, requestCap: 1, captureCap: MAX_CAPTURES });
  } catch (error) {
    const reason = ['rate_limited', 'timeout'].includes(error.code) ? error.code : 'upstream_error';
    const message = reason === 'rate_limited' ? 'Archive index rate limit reached; please wait before trying again.'
      : reason === 'timeout' ? 'Archive index timed out; no result was checked.'
        : 'Archive index unavailable due to an upstream error; no result was checked.';
    return send(reason === 'rate_limited' ? 429 : 502, { reason, error: message });
  }
  finally { active = false; }
}

module.exports = { cdxUrl, fetchCdx, handleTraceArchive };
