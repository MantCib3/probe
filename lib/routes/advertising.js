'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { ROOT_DIR, isStagingDeployment } = require('../config');
const { getClientIp, readBody } = require('../request');
const { isValidDomain } = require('../advertising/fetch');

const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT = 10;
const MAX_CLIENTS = 4096;
const MAX_ACTIVE = 4;
const rates = new Map();
let active = 0;

function reserve(ip) {
  if (active >= MAX_ACTIVE) return 'busy';
  const now = Date.now();
  let entry = rates.get(ip);
  if (!entry || entry.expiresAt <= now) entry = { count: 0, expiresAt: now + RATE_WINDOW_MS };
  if (entry.count >= RATE_LIMIT) return 'rate';
  entry.count++;
  rates.delete(ip);
  rates.set(ip, entry);
  while (rates.size > MAX_CLIENTS) rates.delete(rates.keys().next().value);
  active++;
  return null;
}

const assets = new Map([
  ['/advertising-infrastructure', 'advertising-infrastructure.html'],
  ['/advertising-infrastructure.html', 'advertising-infrastructure.html'],
  ['/advertising-infrastructure.js', 'advertising-infrastructure.js'],
]);

async function handleAdvertisingAsset(req, res, pathname) {
  const file = assets.get(pathname);
  if (!file) return false;
  const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };
  if (!isStagingDeployment()) {
    res.writeHead(404, headers); res.end(); return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...headers, Allow: 'GET, HEAD' }); res.end(); return true;
  }
  try {
    const data = await fs.readFile(path.join(ROOT_DIR, file));
    res.writeHead(200, { ...headers, 'Content-Type': file.endsWith('.html')
      ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (_) { res.writeHead(404, headers); res.end(); }
  return true;
}

function createAdvertisingHandler({ lookup } = {}) {
  return async function handleAdvertising(req, res, url) {
    const send = (status, data, extra = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', ...extra });
      res.end(JSON.stringify(data));
    };
    if (!isStagingDeployment()) return send(404, { error: 'Unavailable.' });
    if (req.method !== 'POST') return send(405, { error: 'Method not allowed.' }, { Allow: 'POST' });
    if (url && url.search) return send(400, { error: 'Invalid request.' });
    if (Number(req.headers['content-length']) > 4096) return send(413, { error: 'Request too large.' });
    let body;
    let timer;
    try {
      const input = await Promise.race([
        readBody(req, 4096),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 5000); }),
      ]);
      body = JSON.parse(input);
      if (!body || Array.isArray(body) || typeof body !== 'object' ||
          Object.keys(body).some(key => key !== 'domain' && key !== 'developerDomain') ||
          !isValidDomain(body.domain) ||
          (body.developerDomain !== undefined && !isValidDomain(body.developerDomain))) throw new Error('invalid');
    } catch (error) {
      return send(error.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: 'Invalid request.' });
    } finally { clearTimeout(timer); }
    if (res.destroyed) return;
    const denied = reserve(getClientIp(req));
    if (denied) return send(denied === 'rate' ? 429 : 503,
      { error: denied === 'rate' ? 'Rate limit reached.' : 'Service busy.' });
    try {
      const run = lookup || require('../advertising/service').lookupAdvertising;
      const result = await run(body.domain.toLowerCase(), body.developerDomain?.toLowerCase());
      send(200, result);
    } catch (_) { send(503, { error: 'Service unavailable.' }); }
    finally { active--; }
  };
}

module.exports = { createAdvertisingHandler, handleAdvertisingAsset };
