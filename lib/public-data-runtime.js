'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const { URL } = require('node:url');
const { publicLookup } = require('./net-guard');

const SOURCES = Object.freeze({
  'iana-rdap': {
    url: 'https://data.iana.org/rdap/dns.json',
    enabled: () => true,
    maxBytes: 1024 * 1024,
    maxAgeMs: 24 * 60 * 60 * 1000,
  },
  'acma-numbering': {
    url: 'https://www.thenumberingsystem.com.au/download/EnhancedFullDownload.zip',
    enabled: () => process.env.PROBE_PUBLIC_ACMA_ENABLED === '1',
    maxBytes: 100 * 1024 * 1024,
    maxAgeMs: 45 * 24 * 60 * 60 * 1000,
  },
  'nanpa-numbering': {
    url: null,
    enabled: () => process.env.PROBE_PUBLIC_NANPA_ENABLED === '1',
    maxBytes: 10 * 1024 * 1024,
    maxAgeMs: 45 * 24 * 60 * 60 * 1000,
    reason: 'The exact fixed report download URL and reuse terms have not been verified.',
  },
});

const cache = new Map();
const pending = new Map();

function fixedSourceUrl(source) {
  return SOURCES[source]?.url || null;
}

function fetchFixedUrl(source, { timeoutMs = 120000 } = {}) {
  const config = SOURCES[source];
  if (!config?.url) return Promise.reject(new Error(config?.reason || 'No fixed source URL.'));
  const parsed = new URL(config.url);
  if (parsed.protocol !== 'https:' || !['data.iana.org', 'www.thenumberingsystem.com.au'].includes(parsed.hostname)) {
    return Promise.reject(new Error('Source URL is not on the fixed HTTPS allowlist.'));
  }
  return new Promise((resolve, reject) => {
    const request = https.get(parsed, {
      agent: false,
      lookup: publicLookup,
      headers: { 'User-Agent': 'PROBE public-data lookup (contact: maintainers)' },
    }, response => {
      if (response.statusCode !== 200 || response.headers.location) {
        response.resume();
        reject(new Error('Fixed source did not return a direct successful response.'));
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > config.maxBytes) {
          request.destroy(new Error('Fixed source exceeded its size limit.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('Fixed source timed out.')));
    request.on('error', reject);
  });
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeIanaBootstrap(buffer) {
  let parsed;
  try { parsed = JSON.parse(buffer.toString('utf8')); } catch (_) { return null; }
  if (!parsed || !Array.isArray(parsed.services)) return null;
  const services = [];
  for (const entry of parsed.services) {
    if (!Array.isArray(entry) || !Array.isArray(entry[0]) || !Array.isArray(entry[1])) continue;
    for (const tld of entry[0]) {
      if (typeof tld !== 'string' || !/^[a-z0-9-]{1,63}$/i.test(tld)) continue;
      const endpoints = entry[1].filter(url => {
        try {
          const parsedUrl = new URL(url);
          return parsedUrl.protocol === 'https:' && !parsedUrl.username && !parsedUrl.password;
        } catch (_) { return false; }
      });
      if (endpoints.length) services.push({ tld: tld.toLowerCase(), endpoints });
    }
  }
  return services.length ? services : null;
}

function sourceEnabled(source) {
  return Boolean(SOURCES[source]?.enabled());
}

function refreshFixedSource(source, { fetcher = fetchFixedUrl, parser, now = Date.now() } = {}) {
  const config = SOURCES[source];
  if (!config) return Promise.reject(new TypeError('Unknown fixed data source.'));
  if (!sourceEnabled(source)) return Promise.resolve(null);
  if (pending.has(source)) return pending.get(source);
  const operation = Promise.resolve().then(() => fetcher(source, {
    url: config.url, maxBytes: config.maxBytes,
  })).then(buffer => {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer));
    if (bytes.length > config.maxBytes) throw new Error('Fixed source exceeded its size limit.');
    const rows = parser ? parser(bytes) : source === 'iana-rdap' ? normalizeIanaBootstrap(bytes) : null;
    if (!Array.isArray(rows) || !rows.length) throw new Error('Fixed source returned unusable data.');
    const value = {
      source,
      sourceUrl: config.url,
      fetchedAt: new Date(now).toISOString(),
      sha256: digest(bytes),
      rowCount: rows.length,
      rows,
      status: 'ready',
    };
    cache.set(source, value);
    return value;
  }).finally(() => pending.delete(source));
  pending.set(source, operation);
  return operation;
}

function readFixedSource(source, { parser, now = Date.now(), fetcher = fetchFixedUrl } = {}) {
  const config = SOURCES[source];
  if (!config) return { status: 'not_wired', reason: 'Unknown fixed data source.' };
  if (!sourceEnabled(source)) return {
    status: 'not_wired',
    reason: config.reason || 'This source is disabled by configuration.',
    sourceUrl: config.url,
  };
  const current = cache.get(source);
  if (!current || now - Date.parse(current.fetchedAt) >= config.maxAgeMs) {
    refreshFixedSource(source, { fetcher, parser, now }).catch(() => {});
  }
  if (!current) return { status: 'unknown', reason: 'No cached data is available; a background refresh was started.', sourceUrl: config.url };
  return {
    status: 'ready',
    stale: now - Date.parse(current.fetchedAt) >= config.maxAgeMs,
    ...current,
  };
}

function resolveRdapEndpoint(domain, bootstrap) {
  const tld = String(domain || '').toLowerCase().split('.').at(-1);
  if (!tld || !Array.isArray(bootstrap?.rows)) return {
    status: 'unknown',
    reason: 'No RDAP bootstrap data is available.',
  };
  const entry = bootstrap.rows.find(row => row.tld === tld);
  if (!entry) return {
    status: 'unknown',
    reason: 'No RDAP service is listed for this TLD; this does not mean the domain is unregistered.',
    coverage: { covered: bootstrap.rowCount, total: 'IANA bootstrap TLD rows' },
  };
  return { status: 'ready', endpoints: entry.endpoints, tld };
}

function clearFixedSourceCache() {
  cache.clear();
}

module.exports = {
  SOURCES, fixedSourceUrl, fetchFixedUrl, normalizeIanaBootstrap, refreshFixedSource,
  readFixedSource, resolveRdapEndpoint, clearFixedSourceCache,
};
