'use strict';

// Credit-pack capture (metadata + screenshot), backend only.
//
// One credit per action. Charging is injected: the billing store does
// not yet have a credit-pack balance (it is a postpaid reservation
// model), so the endpoint refuses before any fetch unless a charger
// is configured. Paid execution stays behind the PAID_* flags in
// lib/billing/config.js; nothing here enables it.

const http = require('node:http');
const https = require('node:https');
const { publicLookup, isPrivateHost } = require('./net-guard');
const sourceRequestAdapter = require('../source-request-adapter');

const CAPTURE_COST_CREDITS = 1;
const MAX_HTML_BYTES = 512 * 1024;

function extractMetadata(html, url) {
  const body = String(html || '');
  const gm = name => {
    const a = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i').exec(body);
    const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, 'i').exec(body);
    return ((a || b)?.[1] || '').trim();
  };
  const title = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(body);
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

// Default regular-source fetch. Pairs lookup: publicLookup with
// agent: false so the DNS-time guard actually runs on Node 24.
function fetchHtml(url) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (_) { return reject(new Error('invalid_url')); }
    if (!['http:', 'https:'].includes(target.protocol) || isPrivateHost(target.hostname)) {
      return reject(new Error('forbidden_url'));
    }
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.get(target, {
      headers: {
        'User-Agent': sourceRequestAdapter.HONEST_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      lookup: publicLookup,
      agent: false,
      timeout: 8000,
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`upstream_${res.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_HTML_BYTES) { req.destroy(); reject(new Error('body_too_large')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// charge(credits) must reserve/refuse before any fetch and return a
// handle with settle() (keep the charge) and refund() (release it).
// No charge is kept on failure.
async function runCreditCapture(options) {
  const { action, url, hard, charge, fetchHtml: fetchImpl = fetchHtml, zyteFetch, screenshot } = options;
  if (!['metadata', 'screenshot'].includes(action)) throw new Error('invalid_action');
  if (typeof charge !== 'function') throw new Error('capture_charging_not_configured');
  if (action === 'screenshot' && typeof screenshot !== 'function') {
    // No browser is configured (chromiumStealth is null); refuse
    // before charging rather than charging for an empty image.
    throw new Error('screenshot_unavailable');
  }
  if (action === 'metadata' && hard && typeof zyteFetch !== 'function') {
    throw new Error('zyte_path_not_configured');
  }
  const reservation = await charge(CAPTURE_COST_CREDITS);
  try {
    let result;
    if (action === 'screenshot') {
      const shot = await screenshot(url);
      if (!shot || !shot.screenshot) throw new Error('screenshot_unavailable');
      result = { ok: true, screenshot: shot.screenshot, mimeType: shot.mimeType || 'image/jpeg' };
    } else {
      const html = hard ? await zyteFetch(url) : await fetchImpl(url);
      result = { ok: true, metadata: extractMetadata(html, url), path: hard ? 'zyte' : 'page-tools' };
    }
    await reservation.settle();
    return { ...result, creditsCharged: CAPTURE_COST_CREDITS };
  } catch (error) {
    await reservation.refund().catch(() => {});
    throw error;
  }
}

module.exports = { CAPTURE_COST_CREDITS, extractMetadata, fetchHtml, runCreditCapture };
