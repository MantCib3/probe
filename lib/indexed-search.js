'use strict';

const https = require('node:https');
const { publicLookup } = require('./net-guard');
const { isProfileCaptureDeniedHost } = require('./privacy-hosts');
const { parseRobotsTxt } = require('./engine-robots');
const { parseIndexedResults } = require('./trace-clues');

const ORIGIN = 'https://www.bing.com';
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
      params.get('pinStatus') !== 'found') return null;
  try {
    const url = new URL(params.get('profileUrl'));
    if (url.protocol !== 'https:' || url.hostname !== spec.host || url.username || url.password ||
        url.port || url.search || url.hash || isProfileCaptureDeniedHost(url.hostname) ||
        ![`/${handle}`.toLowerCase(), `/${handle}/`.toLowerCase()].includes(url.pathname.toLowerCase())) return null;
    return { handle, sourceId, site, source: spec.source, profileUrl: url.href };
  } catch (_) { return null; }
}

function requestIndex(url, { signal, check }) {
  const parsed = new URL(url);
  if (parsed.origin !== ORIGIN || parsed.username || parsed.password || parsed.port) {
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
    const abort = () => { response?.destroy(); request?.destroy(); finish(new Error('Unavailable')); };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, TIMEOUT_MS);
    request = https.get(parsed, { agent: false, lookup: publicLookup,
      headers: { 'User-Agent': 'PROBE', Accept: 'text/html, text/plain;q=0.9' } }, res => {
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
        finish(null, { status: res.statusCode, contentType: String(res.headers['content-type'] || '').split(';')[0].toLowerCase(),
          body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', abort);
      res.on('aborted', abort);
    });
    request.on('error', abort);
  });
}

function createIndexedSearch({ extract, failureBody, suppression, request = requestIndex, now = () => Date.now() }) {
  let active = false;
  let windowStart = 0;
  let count = 0;
  let policy;
  function reserve() {
    const time = now();
    if (!windowStart || time >= windowStart + HOUR) { windowStart = time; count = 0; }
    if (count >= HOST_LIMIT) throw new Error('Unavailable');
    count++;
  }
  return async function search(target, signal) {
    const check = () => { if (suppression(target.handle, target.sourceId)) throw new Error('Unavailable'); };
    check();
    if (active) throw new Error('Unavailable');
    active = true;
    try {
      const searchUrl = new URL('/search', ORIGIN);
      searchUrl.searchParams.set('q', `site:${target.site} "${target.handle}"`);
      if (!policy || policy.expires <= now()) {
        check(); reserve();
        const robots = await request(`${ORIGIN}/robots.txt`, { signal, check });
        check();
        if (robots.status === 404 || robots.status === 410) {
          policy = { allows: () => true, expires: now() + 24 * HOUR };
        } else {
          if (robots.status !== 200 || !['', 'text/plain'].includes(robots.contentType) ||
              /^\s*</.test(robots.body)) throw new Error('Unavailable');
          policy = { allows: parseRobotsTxt(robots.body, 'PROBE').allows, expires: now() + 24 * HOUR };
        }
      }
      if (!policy.allows(`${searchUrl.pathname}${searchUrl.search}`)) throw new Error('Unavailable');
      check(); reserve();
      const page = await request(searchUrl.href, { signal, check });
      check();
      if (page.status !== 200 || !['text/html', ''].includes(page.contentType) || failureBody(page.body)) throw new Error('Unavailable');
      const rows = extract(page.body);
      if (!rows.length && !/\b(?:no results (?:found|for)|did not match any|no more results|nothing found)\b/i.test(page.body)) throw new Error('Unavailable');
      const escaped = target.handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mention = new RegExp(`(^|[^A-Za-z0-9._-])@?${escaped}(?![A-Za-z0-9._-])`, 'i');
      const author = new RegExp(`(?:^|\\b)(?:author|posted|published|by)\\s*[:\\-]?\\s*@?${escaped}(?![A-Za-z0-9._-])`, 'i');
      const eligible = rows.filter(row => {
        if (!row.snippet || !mention.test(row.snippet) || /\b(?:deleted|removed|private|hidden)\b/i.test(row.snippet)) return false;
        try {
          const url = new URL(row.url);
          if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return false;
          if (target.site === 'x.com') return author.test(row.snippet) && /^(?:www\.)?(?:x|twitter)\.com$/.test(url.hostname) &&
            new RegExp(`^/${escaped}/status/[0-9]+/?$`, 'i').test(url.pathname);
          return /^(?:www\.)?instagram\.com$/.test(url.hostname) &&
            /^\/(?:p|reel)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) && author.test(row.snippet);
        } catch (_) { return false; }
      });
      const clues = parseIndexedResults(eligible, { handle: target.handle, sourceId: target.sourceId,
        observedAt: new Date(now()).toISOString(), source: target.source, sourceUrl: searchUrl.href, sourceDomain: target.site,
        engine: 'bing', profileUrl: target.profileUrl });
      check();
      return clues.filter(clue => clue.kind === 'indexed_authored')
        .map(clue => ({ ...clue, tier: 'B', acquisitionClass: 'indexed' }));
    } finally { active = false; }
  };
}

module.exports = { indexedTarget, requestIndex, createIndexedSearch, MAX_BYTES, TIMEOUT_MS, HOST_LIMIT };
