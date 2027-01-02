'use strict';

const { URL } = require('url');
const cheerio = require('../html-query');
const { fetchText } = require('../http-fetch');
const { isSuppressed } = require('../suppression');
const { SITES, isStagingDeployment } = require('../config');
const { parseIndexedResults } = require('../trace-clues');
const { indexedTarget, createIndexedSearch } = require('../indexed-search');
const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');

const NAV_HOST_PATTERNS = [
  'duckduckgo.com', 'bing.com', 'google.com', 'yandex.com', 'yandex.ru',
  'passport.yandex', 'translate.yandex', 'challenges.cloudflare.com',
  'r.jina.ai',
];
function isNavLink(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return NAV_HOST_PATTERNS.some(p => h.includes(p));
  } catch (_) { return true; }
}

function unwrapUrl(rawUrl, key) {
  if (key === 'bing') {
    const bm = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(rawUrl);
    if (bm) {
      try {
        const b64 = bm[1].replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
        return Buffer.from(b64 + pad, 'base64').toString('utf8');
      } catch (_) { /* fall through */ }
    }
    return rawUrl;
  }
  const dm = /duckduckgo\.com\/l\/\?uddg=((?:[^&\s()]|\([^()]*\))+)/.exec(rawUrl);
  if (dm) { try { return decodeURIComponent(dm[1]); } catch (_) { /* fall through */ } }
  return rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
}

function extractLiteEntries(text) {
  const $ = cheerio.load(text);
  const entries = [];
  const seen = new Set();
  $('a.result-link').each((_, anchor) => {
    if (entries.length >= 8) return false;
    const link = $(anchor);
    const url = unwrapUrl(link.attr('href') || '', 'ddg');
    if (!/^https?:\/\//i.test(url) || isNavLink(url) || seen.has(url)) return;
    seen.add(url);
    const row = link.closest('tr');
    const snippet = row.nextUntil('tr:has(a.result-link)').find('.result-snippet').first();
    const clean = value => value.replace(/\s+/g, ' ').trim();
    entries.push({
      title: (clean(link.text()) || url).slice(0, 160),
      url,
      snippet: clean(snippet.text()).slice(0, 280),
    });
  });
  return entries;
}

function matchesTarget(entry, target) {
  const needle = target.toLowerCase();
  let url = entry.url;
  try { url = decodeURIComponent(url); } catch (_) { /* Keep the original URL. */ }
  return [entry.title, entry.snippet, url].some(value => value.toLowerCase().includes(needle));
}

function extractBingEntries(text, target) {
  const $ = cheerio.load(text);
  const entries = [];
  const seen = new Set();
  $('li.b_algo').each((_, row) => {
    if (entries.length >= 8) return false;
    const item = $(row);
    const link = item.find('h2 a').first();
    const url = unwrapUrl(link.attr('href') || '', 'bing');
    if (!/^https?:\/\//i.test(url) || isNavLink(url) || seen.has(url)) return;
    const snippet = item.find('.b_caption p').first();
    const clean = value => value.replace(/\s+/g, ' ').trim();
    const entry = {
      title: (clean(link.text()) || url).slice(0, 160),
      url,
      snippet: clean((snippet.length ? snippet : item.find('p').first()).text()).slice(0, 280),
    };
    if (target && !matchesTarget(entry, target)) return;
    seen.add(url);
    entries.push(entry);
  });
  return entries;
}

function isUpstreamFailureBody(text) {
  return !text || !text.trim()
    || /RateLimitTriggeredError|["'](?:code)["']\s*:\s*429\b|["'](?:status)["']\s*:\s*42903\b/i.test(text)
    || /anomaly\.js|id\s*=\s*["']img-form["']/i.test(text)
    || /<title>\s*(?:verify you are human|unusual traffic)\s*<\/title>/i.test(text);
}

const searchIndexed = createIndexedSearch({
  suppression: (target, sourceId) => isSuppressed(target, sourceId) ||
    SITES.some(site => site.sourceId && isSuppressed(target, site.sourceId)),
});

async function handleSelectedIndexedSearch(req, res, { reserve = reservePublicAux,
  verify = verifyTurnstile, search = searchIndexed } = {}) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  const send = (status, data) => {
    if (!res.destroyed && !res.writableEnded) { res.writeHead(status, headers); res.end(JSON.stringify(data)); }
  };
  if (!isStagingDeployment(process.env)) return send(404, { error: 'Unavailable.' });
  const noAttempt = () => ({ engine: null, attempted: 0, completed: 0, failed: 0 });
  const ip = getClientIp(req);
  // Share the authored-activity auxiliary budget rather than creating a second allowance.
  const reservation = reserve(ip, '/api/discourse-activity');
  if (!reservation.ok) return send(429, { error: 'Request limit reached.', search: noAttempt() });
  res.once('finish', reservation.release);
  res.once('close', reservation.release);
  let body;
  try { body = JSON.parse(await readBody(req, 8192)); }
  catch (_) { reservation.refund(); return send(400, { error: 'Invalid request.', search: noAttempt() }); }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.cfToken !== 'string' || typeof body.target !== 'string' ||
      typeof body.sourceId !== 'string' || typeof body.profileUrl !== 'string' ||
      typeof body.site !== 'string' || !['found', 'manual'].includes(body.pinStatus)) {
    reservation.refund();
    return send(400, { error: 'Invalid request.', search: noAttempt() });
  }
  let valid = false;
  try { valid = await verify(body.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true }); }
  catch (_) { /* Fail closed. */ }
  if (!valid || res.destroyed || res.writableEnded) {
    reservation.refund();
    return send(403, { error: 'Security check failed.', search: noAttempt() });
  }
  const target = indexedTarget(new URLSearchParams(body));
  if (!target) {
    reservation.refund();
    return send(400, { error: 'Invalid indexed-trace request.', search: noAttempt() });
  }
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const searchMetadata = { engine: null, attempted: null, completed: null, failed: null };
  try {
    const clues = await search(target, controller.signal, searchMetadata);
    return send(200, { ok: true, site: target.site, clues, search: searchMetadata });
  } catch (error) {
    const reason = ['not_configured', 'quota', 'access_denied'].includes(error.code) ? error.code : 'upstream_error';
    const message = reason === 'not_configured' ? 'Indexed lookup is not configured: a permitted search API must be enabled and its key provided.'
      : reason === 'quota' ? 'Indexed search quota or rate limit reached; no result was checked.'
        : reason === 'access_denied' ? 'Indexed search provider denied access; no result was checked.'
          : 'Indexed search provider unavailable; no result was checked.';
    // Generic failures also cover suppression; request counts would reveal when it occurred.
    const search = reason === 'upstream_error'
      ? { engine: searchMetadata.engine, attempted: null, completed: null, failed: null }
      : searchMetadata;
    return send(reason === 'quota' ? 429 : 503, { ok: false, reason, error: message, search });
  }
}

/* ── Dork proxy endpoint ──────────────────────────────────────────── */
function handleDorkSearch(res, urlObj) {
  if (urlObj.searchParams.get('mode') === 'selected-indexed') {
    res.writeHead(isStagingDeployment(process.env) ? 405 : 404, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  const target = (urlObj.searchParams.get('target') || '').trim();
  const engine = (urlObj.searchParams.get('engine') || 'google').toLowerCase();
  const site = (urlObj.searchParams.get('site') || '').toLowerCase();
  const sourceId = urlObj.searchParams.get('sourceId') || '';
  if (!['google', 'bing', 'ddg', 'yandex'].includes(engine)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: 'Unsupported search engine.' }));
  }
  if (site && process.env.PROBE_STAGING !== '1') {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'Unavailable.' }));
  }
  const siteSources = Object.freeze({
    'instagram.com': 'Instagram', 'x.com': 'X', 'twitter.com': 'X',
    'reddit.com': 'Reddit', 'tiktok.com': 'TikTok', 'threads.net': 'Threads',
    'bsky.app': 'Bluesky', 'tumblr.com': 'Tumblr', 'medium.com': 'Medium',
  });
  if (site && (!Object.hasOwn(siteSources, site) || !/^[A-Za-z0-9._-]{1,50}$/.test(target) ||
      !sourceId.trim() || sourceId.length > 100)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: 'Invalid indexed-trace request.' }));
  }
  if (!target) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Missing target.' }));
  }

  let suppressed;
  try { suppressed = isSuppressed(target) || SITES.some(site => site.sourceId && isSuppressed(target, site.sourceId)); }
  catch (error) {
    if (error.code !== 'SUPPRESSION_LIST_UNAVAILABLE') throw error;
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: 'Dork lookup temporarily unavailable.' }));
  }
  if (suppressed) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, results: [] }));
  }

  const engineKey = engine;
  const queryText = `${site ? `site:${site} ` : ''}"${target}"`;
  const q = encodeURIComponent(queryText);
  const searchUrl = {
    google: `https://r.jina.ai/https://www.google.com/search?q=${q}`,
    bing: `https://r.jina.ai/http://www.bing.com/search?q=${q}`,
    ddg: `https://r.jina.ai/https://duckduckgo.com/html/?q=${q}`,
    yandex: `https://r.jina.ai/http://yandex.com/search/?text=${q}`,
  }[engineKey];

  // DuckDuckGo's HTML results wrap every organic link in a redirector:
  //   https://duckduckgo.com/l/?uddg=<url-encoded target>&rut=...
  function extractDdgUrls(text) {
    const out = [];
    const re = /duckduckgo\.com\/l\/\?uddg=((?:[^&\s()]|\([^()]*\))+)/gi;
    let m;
    while ((m = re.exec(text))) {
      try { out.push(decodeURIComponent(m[1])); } catch (_) { /* skip malformed */ }
    }
    return out;
  }
  // Yandex's reader-mode markdown contains plain, unwrapped result URLs
  // alongside its own nav/chrome links (login, translate, images, etc.)
  // — extract all URLs generically and filter those out below.
  function extractGenericUrls(text) {
    return (text.match(/https?:\/\/[^\s"'<>()]+/gi) || []).map(u => u.replace(/[),.]+$/, ''));
  }

  function extractByEngine(text, key) {
    let urls;
    if (key === 'ddg') urls = extractDdgUrls(text);
    else urls = extractGenericUrls(text);
    const seen = new Set();
    const out = [];
    for (const u of urls) {
      if (!u || !/^https?:\/\//i.test(u) || isNavLink(u) || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
    }
    return out;
  }

  // r.jina.ai's reader-mode markdown renders organic results for DDG,
  // Bing, and Yandex the same way: a "## [title](url)" header line
  // followed by a paragraph of snippet text before the next result.
  // Parsing that structure gets us a real SERP (title + URL + snippet)
  // instead of a bare list of links.
  function stripMarkdown(s) {
    return String(s || '')
      // Same balanced-paren issue as headerRe/unwrapUrl above: link/image
      // hrefs inside the snippet body (e.g. a secondary breadcrumb link
      // pointing at the same redirector) can contain literal parens
      // (Wikipedia disambiguation URLs), so a naive "stop at first )"
      // class truncates the href and leaks the remainder as raw text.
      .replace(/!\[[^\]]*\]\(((?:[^()\s]|\([^()]*\))+)\)/g, '')       // images
      .replace(/\[([^\]]*)\]\(((?:[^()\s]|\([^()]*\))+)\)/g, '$1')     // links → link text
      .replace(/\*\*/g, '')                        // bold
      .replace(/\s+/g, ' ')
      .trim();
  }
  function extractSerpEntries(text, key) {
    // Some destination URLs (e.g. Wikipedia disambiguation pages like
    // "Cerberus_(mythology)") contain literal, non-percent-encoded
    // parentheses. A naive "stop at the first )" regex truncates those
    // URLs and leaks the remainder into the snippet, so allow one level
    // of balanced (...) nesting inside the URL capture group.
    const headerRe = /##\s*\[([^\]]+)\]\(((?:[^()\s]|\([^()]*\))+)\)/g;
    const headers = [];
    let m;
    while ((m = headerRe.exec(text))) {
      headers.push({ rawTitle: m[1], rawUrl: m[2], start: m.index, end: m.index + m[0].length });
    }
    const entries = [];
    for (let i = 0; i < headers.length; i++) {
      const cur = headers[i];
      const url = unwrapUrl(cur.rawUrl, key);
      if (!url || !/^https?:\/\//i.test(url) || isNavLink(url)) continue;
      const chunkEnd = headers[i + 1] ? headers[i + 1].start : Math.min(text.length, cur.end + 700);
      const body = text.slice(cur.end, chunkEnd);
      const snippet = stripMarkdown(key === 'bing' ? body.split(/\n\s*\n/)[0] : body).slice(0, 280);
      entries.push({ title: stripMarkdown(cur.rawTitle).slice(0, 160) || url, url, snippet, engine: key });
    }
    // De-dupe by resolved URL, keep first occurrence
    const seen = new Set();
    return entries.filter(e => (seen.has(e.url) ? false : (seen.add(e.url), true)));
  }

  function parseSearchResults(text, parserKey) {
    let results = extractSerpEntries(text, parserKey);
    if (!results.length && parserKey !== 'bing') {
      results = extractByEngine(text, parserKey).slice(0, 8).map(url => ({
        title: url, url, snippet: '',
      }));
    }
    return results;
  }

  (async () => {
    const proxyAttempt = { url: searchUrl, parserKey: engineKey, provider: `proxy-${engineKey}` };
    const liteAttempt = { url: `https://lite.duckduckgo.com/lite/?q=${q}`, parserKey: 'lite', provider: 'lite-ddg' };
    const bingAttempt = { url: `https://www.bing.com/search?q=${q}&setlang=en-US&cc=US`, parserKey: 'bing-html', provider: 'bing-html' };
    const attempts = engineKey === 'ddg' ? [liteAttempt, proxyAttempt]
      : engineKey === 'bing' ? [bingAttempt, proxyAttempt] : [proxyAttempt];

    let lastError = null;
    let receivedPage = false;
    let emptyProvider = null;
    for (const attempt of attempts) {
      try {
        const text = await fetchText(attempt.url, 6500, 4, {});
        if (isUpstreamFailureBody(text)) throw new Error('Search provider unavailable.');
        const parsed = attempt.parserKey === 'lite' ? extractLiteEntries(text)
          : attempt.parserKey === 'bing-html' ? extractBingEntries(text)
          : parseSearchResults(text, attempt.parserKey);
        const results = engineKey === 'bing'
          ? (attempt.parserKey === 'bing-html' ? extractBingEntries(text, target) : parsed.filter(entry => matchesTarget(entry, target))).slice(0, 8)
          : parsed.slice(0, 8);
        if (results.length) return { provider: attempt.provider, results: results.map(result => ({
          ...result, engine: engineKey, requestedEngine: engineKey, provider: attempt.provider,
        })) };
        if (engineKey === 'bing' && parsed.length) throw new Error('Search provider returned unrelated results.');
        if (!/\b(?:no results (?:found|for)|did not match any|no more results|nothing found)\b/i.test(text)) {
          throw new Error('Search provider returned an unrecognized page.');
        }
        receivedPage = true;
        emptyProvider = attempt.provider;
      } catch (error) {
        lastError = error;
      }
    }
    if (!receivedPage && lastError) throw lastError;
    return { provider: emptyProvider, results: [] };
  })()
    .then(({ provider, results, attemptUrl }) => {
      const observedAt = new Date().toISOString();
      const indexUrl = {
        google: `https://www.google.com/search?q=${q}`,
        bing: `https://www.bing.com/search?q=${q}`,
        ddg: `https://duckduckgo.com/?q=${q}`,
        yandex: `https://yandex.com/search/?text=${q}`,
      }[engineKey];
      const clues = site && results.length ? parseIndexedResults(results, {
        handle: target, sourceId, observedAt, source: siteSources[site], sourceUrl: indexUrl, sourceDomain: site, engine: engineKey,
      }) : [];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(results.length
        ? { ok: true, target, engine: engineKey, requestedEngine: engineKey, provider, results,
          ...(site ? { site, clues } : {}) }
        : { ok: true, target, engine: engineKey, requestedEngine: engineKey, provider, results: [],
          ...(site ? { site, clues: [] } : {}) }));
    })
    .catch(err => {
      console.error('[dork-search] failed; details withheld.');
      if (res.writableEnded) return;
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: false,
        error: 'Search engine temporarily unavailable.',
        engine: engineKey,
        requestedEngine: engineKey,
        unavailable: true,
      }));
    });
  return;
}

module.exports = { handleDorkSearch, handleSelectedIndexedSearch, extractLiteEntries, extractBingEntries, isUpstreamFailureBody };
