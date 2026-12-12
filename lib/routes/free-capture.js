'use strict';

// Free capture tier (operator, 12 Dec 2026): metadata capture for the
// basic catalogue's automatic sources, capped at 512 KiB, direct HTTP
// only (never Zyte), no credits. Paid capture reads until found with
// an editable limit. Nothing is stored server-side.

const { SITES } = require('../config');
const { fetchRegular, evaluateCapture, MAX_HTML_BYTES } = require('../credit-capture');
const { isValidUsername } = require('../validation');

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 30;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (list.length >= MAX_PER_WINDOW) return true;
  list.push(now);
  hits.set(ip, list);
  return false;
}

async function handleFreeCapture(req, res, options = {}) {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'POST') return send(405, { ok: false, error: 'method_not_allowed' });
  const ip = req.socket?.remoteAddress || 'unknown';
  if (!options.skipRateLimit && rateLimited(ip)) {
    return send(429, { ok: false, error: 'free_capture_rate_limited' });
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) return send(413, { ok: false, error: 'invalid_capture_request' });
  }
  let parsed;
  try { parsed = JSON.parse(body || '{}'); } catch (_) {
    return send(400, { ok: false, error: 'invalid_capture_request' });
  }
  const site = SITES.find(s => !s.defunct && !s.undetectable &&
    (s.name === parsed.name || (parsed.sourceId && s.sourceId === parsed.sourceId)));
  if (!site || !isValidUsername(parsed.username || '')) {
    return send(400, { ok: false, error: 'free_capture_automatic_sources_only' });
  }
  const target = String(site.url || '').replaceAll('{}', encodeURIComponent(parsed.username));
  try {
    const fetched = await fetchRegular(target, { transport: options.transport, paid: false });
    const metadata = evaluateCapture({ ...fetched, site: null, username: null });
    return send(200, { ok: true, metadata, tier: 'free',
      readLimitBytes: MAX_HTML_BYTES, truncated: fetched.truncated === true });
  } catch (error) {
    return send(error.status || 502, { ok: false, error: error.publicCode || 'capture_failed' });
  }
}

module.exports = { handleFreeCapture };
