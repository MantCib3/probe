'use strict';

const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { publicLookup, isBlockedHost } = require('../net-guard');

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const DEADLINE_MS = 15000;
const MAX_SELLERS = 25;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_CAPACITY = 32;
const sellersCache = new Map();

function isValidDomain(value) {
  if (typeof value !== 'string' || value.length > 253 || value !== value.trim() ||
      !/^[a-z0-9.-]+$/i.test(value) || net.isIP(value) || !value.includes('.')) return false;
  return value.split('.').every(label => label.length > 0 && label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)) &&
    !isBlockedHost(value);
}

function safeUrl(input) {
  let url;
  try { url = new URL(input); } catch (_) { return null; }
  if (url.protocol !== 'https:' || url.username || url.password ||
      (url.port && url.port !== '443') || !isValidDomain(url.hostname) || url.hash) return null;
  return url;
}

function clearSellersCache() { sellersCache.clear(); }

function createCollector(options = {}) {
  const maxFile = Math.min(MAX_FILE_BYTES, Math.max(1, options.maxFileBytes || MAX_FILE_BYTES));
  const maxTotal = Math.min(MAX_TOTAL_BYTES, Math.max(1, options.maxTotalBytes || MAX_TOTAL_BYTES));
  const deadline = Date.now() + Math.min(DEADLINE_MS, Math.max(1, options.deadlineMs || DEADLINE_MS));
  const request = options.request || https.request;
  let used = 0;
  let sellersUsed = 0;
  const seenSellers = new Set();

  async function fetchArtifact(input, { parserVersion = null } = {}) {
    let url = safeUrl(input);
    const provenance = { url: url ? url.href : null, fetchedAt: new Date().toISOString(),
      status: null, bytes: 0, sha256: null, parserVersion };
    const unavailable = reason => ({ state: 'unavailable', body: null, reason, provenance });
    if (!url) return unavailable('blocked');
    if (Date.now() >= deadline) return unavailable('timeout');
    if (used >= maxTotal) return unavailable('total-limit');
    const originHost = url.hostname;
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (Date.now() >= deadline) return unavailable('timeout');
      if (used >= maxTotal) return unavailable('total-limit');
      const result = await new Promise(resolve => {
        let settled = false;
        let req;
        const done = result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          done({ reason: 'timeout' });
          if (req) req.destroy();
        }, Math.max(1, deadline - Date.now()));
        try {
          req = request(url, { method: 'GET', lookup: publicLookup, agent: false,
            headers: { 'User-Agent': 'Probe-Advertising-Evidence/1.0', 'Accept-Encoding': 'identity' } }, res => {
            const status = res.statusCode || 0;
            provenance.status = status;
            provenance.url = url.href;
            if ([301, 302, 303, 307, 308].includes(status)) {
              const location = res.headers.location;
              res.destroy();
              return done({ redirect: location });
            }
            if ((status < 200 || status >= 300) && status !== 404 && status !== 410) {
              res.destroy();
              return done({ reason: 'http-status' });
            }
            if (res.headers['content-encoding'] && res.headers['content-encoding'].toLowerCase() !== 'identity') {
              res.destroy();
              return done({ reason: 'encoding' });
            }
            if (Number(res.headers['content-length']) > Math.min(maxFile, maxTotal - used)) {
              res.destroy();
              return done({ reason: 'oversize' });
            }
            const chunks = [];
            let size = 0;
            res.on('data', chunk => {
              size += chunk.length;
              used += chunk.length;
              provenance.bytes = size;
              if (size > maxFile || used > maxTotal) {
                res.destroy();
                return done({ reason: size > maxFile ? 'oversize' : 'total-limit' });
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              const buffer = Buffer.concat(chunks);
              provenance.sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
              const missing = status === 404 || status === 410;
              done({ state: missing || !buffer.length ? 'checked-empty' : 'ok',
                body: missing ? '' : buffer.toString('utf8') });
            });
            res.on('error', () => done({ reason: 'network' }));
            res.on('aborted', () => done({ reason: 'network' }));
          });
          req.on('error', error => done({ reason: error.message === 'Private or non-routable address blocked'
            ? 'blocked' : 'network' }));
          req.end();
        } catch (_) { done({ reason: 'network' }); }
      });
      if (result.reason) return unavailable(result.reason);
      if (!Object.hasOwn(result, 'redirect')) return { ...result, provenance };
      if (!result.redirect || redirects === 3) return unavailable('redirect');
      let next;
      try { next = safeUrl(new URL(result.redirect, url).href); } catch (_) { return unavailable('redirect'); }
      if (!next || next.hostname !== originHost) return unavailable('blocked');
      url = next;
    }
    return unavailable('redirect');
  }

  async function fetchSellers(domains, options = {}) {
    const results = [];
    if (!Array.isArray(domains)) return results;
    for (const raw of domains) {
      if (sellersUsed >= MAX_SELLERS) break;
      if (!isValidDomain(raw)) continue;
      const domain = raw.toLowerCase();
      if (seenSellers.has(domain)) continue;
      seenSellers.add(domain);
      sellersUsed++;
      let artifact;
      const cached = sellersCache.get(domain);
      if (cached && cached.expiresAt > Date.now() && Date.now() < deadline &&
          cached.bytes <= maxFile && used + cached.bytes <= maxTotal) {
        used += cached.bytes;
        artifact = { ...cached.artifact, provenance: { ...cached.artifact.provenance,
          parserVersion: options.parserVersion || null } };
        sellersCache.delete(domain);
        sellersCache.set(domain, cached);
      } else {
        sellersCache.delete(domain);
        artifact = await fetchArtifact(`https://${domain}/sellers.json`, options);
        if (artifact.state !== 'unavailable') {
          sellersCache.set(domain, { artifact: { ...artifact, provenance: { ...artifact.provenance } },
            bytes: artifact.provenance.bytes, expiresAt: Date.now() + CACHE_TTL_MS });
          while (sellersCache.size > CACHE_CAPACITY) sellersCache.delete(sellersCache.keys().next().value);
        }
      }
      results.push({ domain, ...artifact });
    }
    return results;
  }
  return { fetchArtifact, fetchSellers };
}

module.exports = { createCollector, isValidDomain, clearSellersCache, MAX_SELLERS };
