'use strict';

// Credit-pack metadata capture (Part B). One credit per action,
// reserved before any fetch, settled only after the response is fully
// written, refunded on every failure. Nothing captured is stored
// server-side; it returns to the caller's own pin/note.

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { publicLookup, isPrivateHost } = require('./net-guard');
const { classify } = require('./classifier');
const { paidTargetTemplate } = require('./billing/config');
const sourceRequestAdapter = require('../source-request-adapter');

// Tiered pricing: regular capture 1 credit, hard (Zyte) capture 2.
// Reserve the maximum up front; refund 1 if it resolves as regular;
// a failed capture refunds both.
const CAPTURE_COST_CREDITS = 1;
const CAPTURE_HARD_COST_CREDITS = 2;
const CAPTURE_RESERVE_CREDITS = 2;
// Free capture tier cap (operator, 12 Dec 2026): free capture for the
// basic catalogue's automatic sources reads at most 512 KiB. Paid
// capture reads until the metadata is found, with an operator/user
// editable limit (512 KiB / 1 MiB / 5 MiB / read-until-decision).
const MAX_HTML_BYTES = 512 * 1024;
const PAID_READ_LIMITS = Object.freeze({
  '512k': 512 * 1024, '1m': 1024 * 1024, '5m': 5 * 1024 * 1024,
  'until-decision': null,
});
// Safety ceiling only (not a functional cap): paid capture reads until
// the metadata is found; this merely stops a runaway read.
const CAPTURE_READ_SAFETY_CEILING = 10 * 1024 * 1024;
// Floor for Zyte metadata path: metadata tags live in head; 512 KiB is
// proven bound (free cap / smallest paid option), prevents tiny limit
// truncating before head into guaranteed no-metadata refund.
const CAPTURE_METADATA_FLOOR_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const DEADLINE_MS = 15000;

function captureError(code, status = 502) {
  const error = new Error(code);
  error.publicCode = code;
  error.status = status;
  return error;
}

function extractMetadata(html, url) {
  const body = String(html || '');
  const gm = name => {
    const a = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i').exec(body);
    const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, 'i').exec(body);
    return ((a || b)?.[1] || '').trim();
  };
  const title = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(body);
  return {
    title: title ? title[1].trim() : '',
    url,
    description: gm('description') || gm('og:description'),
    ogTitle: gm('og:title'),
    ogSiteName: gm('og:site_name'),
    author: gm('author') || gm('article:author'),
    keywords: gm('keywords'),
    publishedTime: gm('article:published_time'),
    twitterCard: gm('twitter:card'),
    capturedAt: new Date().toISOString(),
  };
}

// Path table: Zyte only for a catalogue pin in the loaded rate card
// whose paid target is the profile page itself. API-endpoint targets
// (for example Diigo), other catalogue pins and URL pins are regular.
function chooseCapturePath(site, rate) {
  if (site && rate && paidTargetTemplate(site) && paidTargetTemplate(site) === site.url) return 'zyte';
  return 'regular';
}

function assertFetchable(url) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      isPrivateHost(url.hostname)) {
    throw captureError('capture_forbidden_url', 400);
  }
}

// One HTTP hop. Pairs lookup: publicLookup with agent: false so the
// DNS-time guard runs; isPrivateHost is checked by the caller on the
// first URL and every redirect (the hook does not run for IP literals).
function httpHop(url, deadline, options = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.get(url, {
      headers: {
        'User-Agent': sourceRequestAdapter.HONEST_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      lookup: publicLookup,
      agent: false,
      timeout: Math.max(1, deadline - Date.now()),
    }, res => {
      const chunks = [];
      let size = 0;
      let truncated = false;
      const limit = options.paid ? (options.limitBytes || CAPTURE_READ_SAFETY_CEILING) : MAX_HTML_BYTES;
      res.on('data', chunk => {
        if (size >= limit) { truncated = true; res.destroy(); return; }
        const room = limit - size;
        chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        size += Math.min(chunk.length, room);
        if (chunk.length > room) truncated = true;
        if (options.paid) {
          const meta = extractMetadata(Buffer.concat(chunks).toString('utf8'), url.href);
          if (meta.title && (meta.description || meta.ogTitle)) res.destroy();
        }
      });
      let done = false;
      const finish = () => { if (!done) { done = true; resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        truncated,
        bytesRead: size,
      }); } };
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(captureError('capture_timeout', 504)));
    req.on('error', error => reject(error.publicCode ? error : captureError('capture_fetch_failed')));
  });
}

// Regular path: direct HTTP, up to 5 redirects, HTML only, first
// 512 KiB (larger pages are truncated, not rejected), one deadline.
async function fetchRegular(rawUrl, options = {}) {
  const hop = options.transport || httpHop;
  const deadline = Date.now() + (options.deadlineMs || DEADLINE_MS);
  let url = new URL(rawUrl);
  for (let redirects = 0; ; redirects++) {
    assertFetchable(url);
    if (Date.now() >= deadline) throw captureError('capture_timeout', 504);
    const res = await hop(url, deadline, { paid: options.paid === true, limitBytes: options.limitBytes });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers?.location;
      if (!location) throw captureError('capture_redirect_invalid');
      if (redirects >= MAX_REDIRECTS) throw captureError('capture_redirect_limit');
      let next;
      try { next = new URL(location, url); } catch (_) { throw captureError('capture_redirect_invalid'); }
      assertFetchable(next);
      url = next;
      continue;
    }
    return { ...res, url: url.href };
  }
}

// Success means a 2xx HTML response that is not a challenge, block or
// not-found page, with at least one of title/description/ogTitle.
function evaluateCapture({ status, headers, body, url, site, username, truncated = false }) {
  if (status < 200 || status >= 300) throw captureError('capture_upstream_status');
  const contentType = String(headers?.['content-type'] || '').toLowerCase();
  if (contentType && !/text\/html|application\/xhtml/.test(contentType)) {
    throw captureError('capture_not_html');
  }
  if (site && username) {
    // Pass the real truncation state (Brief D §4): a capture cut at its cap
    // must abstain on absence evidence instead of founding by absence.
    const result = classify(site, username, url, status, headers || {}, body || '',
      'http', Boolean(truncated), site.expectedStatus);
    if (result.status !== 'found') throw captureError('capture_not_profile');
  }
  const metadata = extractMetadata(body, url);
  if (!metadata.title && !metadata.description && !metadata.ogTitle) {
    throw captureError('capture_no_metadata');
  }
  return metadata;
}

// Duplicate guard: HMAC(server secret, guest + action + target) held
// in memory for 5 minutes; refused while in flight or after success,
// removed on failure. Never written to the database or logs.
class DuplicateGuard {
  constructor(secret, ttlMs = 5 * 60 * 1000) {
    this.secret = secret;
    this.ttlMs = ttlMs;
    this.held = new Map();
  }
  key(guestId, action, target) {
    return crypto.createHmac('sha256', this.secret)
      .update(`${guestId}\n${action}\n${target}`).digest('hex');
  }
  claim(guestId, action, target) {
    const key = this.key(guestId, action, target);
    const now = Date.now();
    for (const [held, expires] of this.held) if (expires <= now) this.held.delete(held);
    if (this.held.has(key)) return null;
    this.held.set(key, now + this.ttlMs);
    return {
      succeed: () => { this.held.set(key, Date.now() + this.ttlMs); },
      fail: () => { this.held.delete(key); },
    };
  }
}

module.exports = { CAPTURE_COST_CREDITS, CAPTURE_HARD_COST_CREDITS, CAPTURE_RESERVE_CREDITS, MAX_HTML_BYTES, CAPTURE_READ_SAFETY_CEILING, CAPTURE_METADATA_FLOOR_BYTES, PAID_READ_LIMITS, httpHop, extractMetadata, chooseCapturePath,
  fetchRegular, evaluateCapture, DuplicateGuard, captureError };
