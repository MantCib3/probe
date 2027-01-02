'use strict';

// Free capture tier (operator, 12 Dec 2026): metadata capture for the
// basic catalogue's automatic sources, capped at 512 KiB, direct HTTP
// only (never Zyte), no credits. Paid capture reads until found with
// an editable limit. Nothing is stored server-side.

const { SITES, isStagingDeployment } = require('../config');
const { fetchRegular, evaluateCapture, MAX_HTML_BYTES } = require('../credit-capture');
const { isValidUsername } = require('../validation');
const { getClientIp } = require('../request');
const { currentSuppression } = require('../suppression');
const { unavailableOutsideStaging } = require('./staging-gate');
const { captureEmptyReason, withArchiveTrace } = require('../capture-honesty');

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 30;
const MAX_TRACKED_IPS = 10000;
const hits = new Map();

function evictHits(now = Date.now()) {
  for (const [ip, list] of hits) {
    const fresh = list.filter(t => now - t < WINDOW_MS);
    if (fresh.length) hits.set(ip, fresh);
    else hits.delete(ip);
  }
  // Bound memory under address churn: drop least-recently-seen first.
  while (hits.size > MAX_TRACKED_IPS) hits.delete(hits.keys().next().value);
}
function rateLimited(ip, now = Date.now()) {
  if (hits.size > MAX_TRACKED_IPS) evictHits(now);
  const list = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (list.length >= MAX_PER_WINDOW) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  hits.delete(ip);
  hits.set(ip, list);
  return false;
}

async function handleFreeCapture(req, res, options = {}) {
  if (unavailableOutsideStaging(res)) return;
  const staging = isStagingDeployment();
  const send = (status, body) => {
    if (staging && body.ok === false && !body.captureEmptyReason) {
      body = { ...body, captureEmptyReason: captureEmptyReason({
        captureAttempt: { attempted: false, reason: body.error === 'suppressed' ? 'suppressed' : 'request_rejected' },
      }) };
    }
    if (staging) body = withArchiveTrace(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'POST') return send(405, { ok: false, error: 'method_not_allowed' });
  // Same trusted-proxy-aware client IP as every other route; the raw
  // socket address would bucket all proxied clients together.
  let ip;
  try { ip = (options.getClientIp || getClientIp)(req); }
  catch (_) { ip = req.socket?.remoteAddress || 'unknown'; }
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
  // Suppression applies to free capture too (Brief G). Unlike paid
  // surfaces, an unconfigured list only warns here; a configured
  // list that is unavailable fails closed.
  const suppression = options.suppression || currentSuppression();
  if (!suppression.suppressionConfigured()) {
    if (!handleFreeCapture.warnedUnconfigured) {
      handleFreeCapture.warnedUnconfigured = true;
      (options.logger || console).warn('[suppression] free capture proceeding without a configured suppression list');
    }
  } else {
    let suppressed;
    try { suppressed = suppression.isSuppressed(parsed.username, site.sourceId); }
    catch (error) {
      if (error && error.code === 'SUPPRESSION_LIST_UNAVAILABLE') {
        return send(503, { ok: false, error: 'suppression_unavailable' });
      }
      throw error;
    }
    if (suppressed) return send(403, { ok: false, error: 'suppressed' });
  }
  const target = String(site.url || '').replaceAll('{}', encodeURIComponent(parsed.username));
  let fetched;
  try {
    fetched = await fetchRegular(target, { transport: options.transport, paid: false });
    const metadata = evaluateCapture({ ...fetched, site: null, username: null });
    const reason = staging ? captureEmptyReason({
      profile: metadata.profile,
      captureAttempt: { attempted: false, reason: 'metadata_only', truncated: fetched.truncated === true },
    }) : undefined;
    return send(200, { ok: true, metadata, tier: 'free',
      readLimitBytes: MAX_HTML_BYTES, truncated: fetched.truncated === true,
      ...(reason ? { captureEmptyReason: reason } : {}) });
  } catch (error) {
    const code = error.publicCode || 'capture_failed';
    const captureAttempt = !fetched || code === 'capture_upstream_status'
      ? { fetchError: true }
      : code === 'capture_not_html'
        ? { attempted: false, reason: 'unsupported_content' }
        : { attempted: true, truncated: fetched.truncated === true };
    return send(error.status || 502, { ok: false, error: code,
      ...(staging ? { captureEmptyReason: captureEmptyReason({
        error: code, statusCode: fetched?.status, captureAttempt,
      }) } : {}) });
  }
}

module.exports = { handleFreeCapture, rateLimited, evictHits, hits, MAX_TRACKED_IPS };
