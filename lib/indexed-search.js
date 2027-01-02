'use strict';

const https = require('node:https');
const { publicLookup } = require('./net-guard');
const { isProfileCaptureDeniedHost } = require('./privacy-hosts');
const { parseIndexedResults } = require('./trace-clues');
const { createClue } = require('./clues');
const { safeUrl } = require('./indexed-activity');
const { validIso } = require('./enrichment');

const PROVIDERS = Object.freeze({
  brave: { origin: 'https://api.search.brave.com', path: '/res/v1/web/search' },
  exa: { origin: 'https://api.exa.ai', path: '/search' },
});
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5000;
const HOUR = 60 * 60 * 1000;
const HOST_LIMIT = 12;

function indexedTarget(params) {
  const handle = params.get('target');
  const sourceId = params.get('sourceId');
  const site = params.get('site');
  const spec = site === 'x.com' ? { source: 'X', id: 'X (Twitter)', host: 'x.com', re: /^[A-Za-z0-9_]{1,15}$/ }
    : site === 'instagram.com' ? { source: 'Instagram', id: 'Instagram', host: 'www.instagram.com', re: /^[A-Za-z0-9._]{1,30}$/ } : null;
  if (!spec || sourceId !== spec.id || !spec.re.test(handle || '') ||
      !['found', 'manual'].includes(params.get('pinStatus'))) return null;
  try {
    const raw = params.get('profileUrl');
    const url = safeUrl(raw);
    if (!url || ![spec.host, spec.host.startsWith('www.') ? spec.host.slice(4) : `www.${spec.host}`].includes(url.hostname) ||
        raw.includes('?') || isProfileCaptureDeniedHost(url.hostname) ||
        ![`/${handle}`.toLowerCase(), `/${handle}/`.toLowerCase()].includes(url.pathname.toLowerCase())) return null;
    url.hostname = spec.host;
    return { handle, sourceId, site, source: spec.source, profileUrl: url.href };
  } catch (_) { return null; }
}

function indexedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function requestIndex(url, { signal, check, provider, key, query }) {
  const parsed = new URL(url);
  const spec = PROVIDERS[provider];
  if (!spec || parsed.origin !== spec.origin || parsed.pathname !== spec.path || parsed.username || parsed.password || parsed.port) {
    return Promise.reject(new Error('Invalid indexed authority'));
  }
  return new Promise((resolve, reject) => {
    let request, response, timer, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { response?.destroy(); request?.destroy(); finish(indexedError('upstream_error')); };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, TIMEOUT_MS);
    const headers = { 'User-Agent': 'PROBE (+https://usernameprobe.com)', Accept: 'application/json',
      [provider === 'brave' ? 'X-Subscription-Token' : 'x-api-key']: key };
    if (provider === 'exa') headers['Content-Type'] = 'application/json';
    request = https.request(parsed, { method: provider === 'exa' ? 'POST' : 'GET', agent: false, lookup: publicLookup, headers }, res => {
      if (settled) { res.destroy(); return; }
      response = res;
      if (res.statusCode >= 300 && res.statusCode < 400) return abort();
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        try { check(); } catch (_) { return abort(); }
        bytes += chunk.length;
        if (bytes > MAX_BYTES) return abort();
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return abort();
        try { check(); } catch (_) { return abort(); }
        finish(null, { status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', abort);
      res.on('aborted', abort);
    });
    request.on('error', abort);
    request.end(provider === 'exa' ? JSON.stringify({ query, numResults: 8, contents: { highlights: { maxCharacters: 1000 } } }) : undefined);
  });
}

function createIndexedSearch({ suppression, request = requestIndex, now = () => Date.now(),
  config = () => ({ enabled: process.env.PROBE_INDEXED_SEARCH_ENABLED === '1',
    provider: process.env.PROBE_INDEXED_SEARCH_PROVIDER || 'brave',
    braveKey: process.env.BRAVE_SEARCH_API_KEY, exaKey: process.env.EXA_API_KEY }) }) {
  let active = false;
  let windowStart = null;
  let count = 0;
  function reserve() {
    const time = now();
    if (windowStart === null || time >= windowStart + HOUR) { windowStart = time; count = 0; }
    if (count >= HOST_LIMIT) throw indexedError('quota');
    count++;
  }
  return async function search(target, signal, metadata) {
    if (metadata) Object.assign(metadata, { engine: null, attempted: 0, completed: 0, failed: 0 });
    const validated = target && indexedTarget(new URLSearchParams({
      target: target.handle, sourceId: target.sourceId, site: target.site,
      profileUrl: target.profileUrl, pinStatus: 'found',
    }));
    if (!validated) throw indexedError('upstream_error');
    target = validated;
    const settings = config();
    const provider = settings.provider;
    const spec = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : null;
    if (metadata && spec) metadata.engine = provider;
    const check = () => {
      try { if (!suppression(target.handle, target.sourceId)) return; } catch (_) { /* Fail closed. */ }
      throw indexedError('upstream_error');
    };
    check();
    const key = provider === 'brave' ? settings.braveKey : settings.exaKey;
    if (!settings.enabled || !spec || typeof key !== 'string' || !key.trim()) throw indexedError('not_configured');
    if (active) throw indexedError('upstream_error');
    active = true;
    try {
      const query = `site:${target.site} "${target.handle}"`;
      const searchUrl = new URL(spec.path, spec.origin);
      if (provider === 'brave') { searchUrl.searchParams.set('q', query); searchUrl.searchParams.set('count', '8'); }
      check(); reserve();
      if (metadata) metadata.attempted++;
      const page = await request(searchUrl.href, { signal, check, provider, key, query });
      check();
      if (page.status === 429 || page.status === 402) throw indexedError('quota');
      if (page.status === 403) throw indexedError('access_denied');
      if (page.status !== 200) throw indexedError('upstream_error');
      let payload;
      try { payload = JSON.parse(page.body); } catch (_) { throw indexedError('upstream_error'); }
      const results = provider === 'brave' ? payload?.web?.results : payload?.results;
      if (!Array.isArray(results)) throw indexedError('upstream_error');
      const rows = results.slice(0, 8).map(item => ({ url: item?.url,
        title: typeof item?.title === 'string' ? item.title.slice(0, 1000) : '',
        timestamp: validIso(provider === 'brave' ? item?.page_age : item?.publishedDate),
        snippet: (provider === 'brave' ? (typeof item?.description === 'string' ? item.description : '')
          : Array.isArray(item?.highlights) ? item.highlights.filter(s => typeof s === 'string').slice(0, 8).join(' ') : '').slice(0, 1000) }));
      const escaped = target.handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mention = new RegExp(`(^|[^A-Za-z0-9._-])@?${escaped}(?![A-Za-z0-9._-])`, 'i');
      const author = new RegExp(`(?:^|\\b)(?:author|posted|published|by)\\s*[:\\-]?\\s*@?${escaped}(?![A-Za-z0-9._-])`, 'i');
      const seen = new Set();
      const eligible = rows.filter(row => {
        if (typeof row.snippet !== 'string' || !mention.test(row.snippet) || /\b(?:deleted|removed|private|hidden)\b/i.test(row.snippet)) return false;
        try {
          const url = safeUrl(row.url);
          if (!url || row.url.includes('?') || !author.test(row.snippet)) return false;
          if (target.site === 'x.com') {
            if (!/^(?:www\.)?(?:x|twitter)\.com$/.test(url.hostname) ||
                !new RegExp(`^/${escaped}/status/[0-9]{1,25}/?$`, 'i').test(url.pathname)) return false;
            url.hostname = 'x.com';
          } else {
            if (!/^(?:www\.)?instagram\.com$/.test(url.hostname) ||
                !/^\/(?:p|reel)\/[A-Za-z0-9_-]{1,64}\/?$/.test(url.pathname)) return false;
            url.hostname = 'www.instagram.com';
          }
          const path = url.pathname.replace(/\/$/, '');
          const key = target.site === 'x.com' ? path.toLowerCase() : path;
          if (seen.has(key)) return false;
          seen.add(key);
          row.url = url.href;
          return true;
        } catch (_) { return false; }
      });
      const clues = parseIndexedResults(eligible, { handle: target.handle, sourceId: target.sourceId,
        observedAt: new Date(now()).toISOString(), source: target.source,
        sourceUrl: `${spec.origin}${spec.path}`, sourceDomain: target.site,
        engine: provider, profileUrl: target.profileUrl });
      check();
      const authored = clues.filter(clue => clue.kind === 'indexed_authored');
      const coverage = `${authored.length} results returned; denominator unknown; public/indexed only, never all`;
      const output = authored.map(clue => createClue({ ...clue, payload: { ...clue.payload, coverage } }))
        .filter(Boolean).map(clue => ({ ...clue, tier: 'B', acquisitionClass: 'indexed' }));
      if (metadata) metadata.completed++;
      return output;
    } finally {
      if (metadata) metadata.failed = metadata.attempted - metadata.completed;
      active = false;
    }
  };
}

module.exports = { indexedTarget, requestIndex, createIndexedSearch, MAX_BYTES, TIMEOUT_MS, HOST_LIMIT };
