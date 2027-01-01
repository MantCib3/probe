'use strict';

const https = require('node:https');
const zlib = require('node:zlib');
const { ROOT_DIR } = require('./config');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { parseRobotsTxt } = require('./engine-robots');
const { isSuppressed } = require('./suppression');
const { isProfileCaptureDeniedHost } = require('./privacy-hosts');
const { activityError } = require('./activity-error');
const { cleanActivityText } = require('./activity-text');
const { createClue } = require('./clues');

const API = 'https://api.stackexchange.com';
const PROFILE = 'https://stackoverflow.com';
const MAX_ITEMS = 25;
const MAX_BYTES = 512 * 1024;
const HOUR = 60 * 60 * 1000;
const HOST_REQUESTS_PER_HOUR = 12;
const HANDLE = /^[A-Za-z0-9._-]{1,50}$/;
const catalogue = require(`${ROOT_DIR}/sites.json`);

function unknownResult(input) {
  return { schemaVersion: 1, sourceId: input?.sourceId === 'StackOverflow' ? 'StackOverflow' : 'Stack Overflow',
    handle: typeof input?.username === 'string' && HANDLE.test(input.username) ? input.username : '',
    status: 'unknown', observedAt: null,
    coverage: { label: 'Public/indexed only, never all', returned: 0, total: null,
      denominator: 'unknown', usersAttempted: null, usersMatched: null,
      scanned: null, shown: 0, truncated: null },
    quota: { remaining: null, backoffUntil: null, state: 'unknown' }, items: [] };
}

function exactProfileSite(input, sites) {
  if (!input || !['Stack Overflow', 'StackOverflow'].includes(input.sourceId) || !HANDLE.test(input.username || '') ||
      typeof input.profileUrl !== 'string' || input.profileUrl.length > 2048) return null;
  const site = sites.find(s => (s.sourceId || s.id || s.name) === input.sourceId);
  const expectedTemplate = input.sourceId === 'StackOverflow'
    ? `${API}/2.3/users?order=desc&sort=name&inname={}&site=stackoverflow`
    : `${PROFILE}/users/{}`;
  if (!site || site.name !== input.sourceId || site.url !== expectedTemplate) return null;
  try {
    const url = new URL(input.profileUrl);
    if (url.username || url.password || url.port || url.hash ||
        isBlockedHost(url.hostname) || isBlockedHost('api.stackexchange.com')) return null;
    if (url.origin === PROFILE && !url.search) {
      const numeric = /^\/users\/([1-9]\d*)(?:\/[A-Za-z0-9_-]+)?\/?$/.exec(url.pathname);
      if (numeric) return Number.isSafeInteger(Number(numeric[1]))
        ? { site, handle: input.username, sourceId: input.sourceId, id: Number(numeric[1]) } : null;
    }
    if (url.href !== new URL(expectedTemplate.replace('{}', encodeURIComponent(input.username))).href) return null;
    return { site, handle: input.username, sourceId: input.sourceId, id: null };
  } catch (_) { return null; }
}

function requestPublic(value, { signal, maxBytes = MAX_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(value); } catch (_) { return reject(new Error('Invalid URL')); }
    if (url.origin !== API || url.username || url.password || url.port || isBlockedHost(url.hostname)) {
      return reject(new Error('Target is not allowed'));
    }
    let req;
    let timer;
    let finished = false;
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(result);
    };
    const abort = () => { req?.destroy(); finish(new Error('Request aborted')); };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, 5000);
    req = https.get(url, { agent: false, lookup: publicLookup,
      headers: { Accept: 'application/json, text/plain;q=0.5', 'User-Agent': 'PROBE' } }, response => {
      const encoding = String(response.headers['content-encoding'] || '').toLowerCase();
      const decoder = encoding === 'gzip' ? zlib.createGunzip() :
        encoding === 'deflate' ? zlib.createInflate() : encoding === 'br' ? zlib.createBrotliDecompress() : null;
      if (encoding && encoding !== 'identity' && !decoder) {
        response.destroy();
        return finish(new Error('Unsupported encoding'));
      }
      let wireBytes = 0;
      response.on('data', chunk => {
        wireBytes += chunk.length;
        if (wireBytes > maxBytes) { response.destroy(); decoder?.destroy(); finish(new Error('Response too large')); }
      });
      response.on('error', finish);
      response.on('aborted', () => finish(new Error('Incomplete response')));
      const stream = decoder ? response.pipe(decoder) : response;
      const chunks = [];
      let bytes = 0;
      stream.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) { response.destroy(); decoder?.destroy(); finish(new Error('Response too large')); }
        else chunks.push(chunk);
      });
      stream.on('error', finish);
      stream.on('end', () => {
        if (!response.complete) return finish(new Error('Incomplete response'));
        finish(null, { statusCode: response.statusCode || 0,
          contentType: String(response.headers['content-type'] || '').split(';', 1)[0].toLowerCase(),
          body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', finish);
    req.end();
  });
}

function apiUrl(path, params = {}) {
  const url = new URL(`/2.3${path}`, API);
  url.searchParams.set('site', 'stackoverflow');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.href;
}

function createStackOverflowActivityFetcher({
  sites = catalogue, request = requestPublic, suppression = isSuppressed,
  isCaptureDeniedHost = isProfileCaptureDeniedHost, now = () => Date.now(),
} = {}) {
  let requests = 0;
  let windowEnd = 0;
  let backoffUntil = 0;
  let quotaUntil = 0;
  let quotaRemaining = null;
  let busy = false;
  let robots;

  async function get(url, signal, budget, api = false) {
    if (new URL(url).origin !== API) throw activityError('denied_host');
    const time = now();
    if (time >= windowEnd) { requests = 0; windowEnd = time + HOUR; }
    if (busy || time < backoffUntil || time < quotaUntil || requests >= HOST_REQUESTS_PER_HOUR ||
        budget.count >= 3 || signal?.aborted) throw activityError('budget_exhausted');
    busy = true;
    requests++;
    budget.count++;
    try {
      let response;
      try { response = await request(url, { signal, maxBytes: MAX_BYTES }); }
      catch (_) { throw activityError('upstream_unavailable'); }
      let body;
      if (api && response?.contentType === 'application/json') {
        try { body = JSON.parse(response.body); } catch (_) { /* rejected below */ }
        if (body && Number.isSafeInteger(body.backoff) && body.backoff > 0) {
          backoffUntil = Math.max(backoffUntil, Math.min(8640000000000000, now() + body.backoff * 1000));
        }
        if (body?.quota_remaining === 0) {
          quotaUntil = Math.floor(now() / 86400000 + 1) * 86400000;
        }
        if (Number.isSafeInteger(body?.quota_remaining) && body.quota_remaining >= 0) {
          quotaRemaining = body.quota_remaining;
        }
      }
      if (response?.statusCode === 429) backoffUntil = Math.max(backoffUntil, now() + 60000);
      if (!response || (response.statusCode !== 200 &&
          !(!api && [404, 410].includes(response.statusCode)))) throw activityError('upstream_unavailable');
      if (!api) return response;
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          body.error_id != null || !Array.isArray(body.items) ||
          typeof body.has_more !== 'boolean' || !Number.isSafeInteger(body.quota_remaining) ||
          body.quota_remaining < 0) throw activityError('malformed_body');
      return body;
    } finally { busy = false; }
  }

  return async function fetchStackOverflowActivity(input, { signal } = {}) {
    const target = exactProfileSite(input, sites);
    if (!input || !HANDLE.test(input.username || '')) throw activityError('missing_identity');
    if (!target || isCaptureDeniedHost('stackoverflow.com') ||
        isCaptureDeniedHost('api.stackexchange.com')) throw activityError('denied_host');
    const checkSuppression = () => {
      if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    };
    checkSuppression();
    const budget = { count: 0 };
    if (!robots || robots.expiresAt <= now()) {
      const response = await get(`${API}/robots.txt`, signal, budget);
      if (response.statusCode === 200 && (!['text/plain', ''].includes(response.contentType) ||
          /^\s*</.test(response.body))) throw activityError('upstream_unavailable');
      robots = { allows: response.statusCode === 200 ? parseRobotsTxt(response.body, 'PROBE').allows : () => true,
        expiresAt: now() + 24 * HOUR };
      const error = activityError('ROBOTS_READY');
      throw error;
    }
    const userUrl = target.id
      ? apiUrl(`/users/${target.id}`)
      : apiUrl('/users', { inname: target.handle, pagesize: 100, page: 1 });
    if (!robots.allows(new URL(userUrl).pathname + new URL(userUrl).search)) throw activityError('robots_disallowed');
    const users = await get(userUrl, signal, budget, true);
    if (users.has_more) throw activityError('missing_identity');
    const matches = users.items.filter(user => user && Number.isSafeInteger(user.user_id) &&
      user.user_id > 0 && (target.id ? user.user_id === target.id : user.display_name === target.handle));
    if (matches.length !== 1 || (target.id && users.items.length !== 1)) throw activityError('missing_identity');
    const id = matches[0].user_id;
    checkSuppression();
    const postsUrl = apiUrl(`/users/${id}/posts`, { pagesize: MAX_ITEMS, page: 1,
      order: 'desc', sort: 'creation', filter: 'withbody' });
    if (!robots.allows(new URL(postsUrl).pathname + new URL(postsUrl).search)) throw activityError('robots_disallowed');
    const posts = await get(postsUrl, signal, budget, true);
    checkSuppression();
    const commentsUrl = apiUrl(`/users/${id}/comments`, { pagesize: MAX_ITEMS, page: 1,
      order: 'desc', sort: 'creation', filter: 'withbody' });
    if (!robots.allows(new URL(commentsUrl).pathname + new URL(commentsUrl).search)) {
      throw activityError('robots_disallowed');
    }
    const comments = await get(commentsUrl, signal, budget, true);
    checkSuppression();
    const observedAt = new Date(now()).toISOString();
    const coverage = { label: 'Public/indexed only, never all', returned: 0, total: null,
      denominator: 'unknown', usersAttempted: 1, usersMatched: 1,
      scanned: Math.min(posts.items.length, MAX_ITEMS) + Math.min(comments.items.length, MAX_ITEMS),
      shown: 0, truncated: posts.has_more || comments.has_more ||
        posts.items.length > MAX_ITEMS || comments.items.length > MAX_ITEMS };
    const candidates = [];
    for (const post of posts.items.slice(0, MAX_ITEMS)) {
      if (!post || !['question', 'answer'].includes(post.post_type) ||
          !Number.isSafeInteger(post.post_id) || post.post_id <= 0 ||
          post.owner?.user_id !== id || post.deleted === true || post.hidden === true ||
          post.private === true || !Number.isSafeInteger(post.creation_date) ||
          post.creation_date <= 0 || post.creation_date > 8640000000) continue;
      const timestamp = new Date(post.creation_date * 1000).toISOString();
      const permalink = `${PROFILE}/${post.post_type === 'question' ? 'questions' : 'a'}/${post.post_id}`;
      const clue = createClue({ kind: 'activity_trace', epistemicState: 'extracted',
        target: { handle: target.handle, sourceId: target.sourceId },
        payload: { activity: 'authored', authorMarker: target.handle, timestamp, corroborationUrl: permalink },
        provenance: { sourceUrl: postsUrl, observedAt, extractionMethod: 'stack_exchange_user_posts' } });
      if (!clue) continue;
      clue.verdictContribution = 'none';
      candidates.push({ clue, tier: 'B', source: 'Stack Overflow',
        type: 'post', permalink,
        ...(Number.isSafeInteger(post.score) ? { score: post.score } : {}),
        context: cleanActivityText(post.title, 160) || `Stack Overflow ${post.post_type}`,
        excerpt: cleanActivityText(post.body, 280), timestamp, acquisitionClass: 'first-party',
        provenance: { source: 'Stack Overflow', url: permalink, observedAt, tier: 'B',
          epistemicState: 'extracted', acquisitionClass: 'first-party', coverage } });
    }
    for (const comment of comments.items.slice(0, MAX_ITEMS)) {
      if (!comment || !Number.isSafeInteger(comment.comment_id) || comment.comment_id <= 0 ||
          !Number.isSafeInteger(comment.post_id) || comment.post_id <= 0 ||
          comment.owner?.user_id !== id || comment.deleted === true || comment.hidden === true ||
          comment.private === true || !Number.isSafeInteger(comment.creation_date) ||
          comment.creation_date <= 0 || comment.creation_date > 8640000000) continue;
      let permalink;
      try {
        const url = new URL(comment.link);
        if (url.origin !== PROFILE || url.username || url.password || url.port || url.search ||
            !/^\/questions\/[1-9]\d*(?:\/[A-Za-z0-9_-]+)?(?:\/[1-9]\d*)?\/?$/.test(url.pathname) ||
            url.hash !== `#comment${comment.comment_id}_${comment.post_id}`) continue;
        permalink = url.href;
      } catch (_) { continue; }
      const timestamp = new Date(comment.creation_date * 1000).toISOString();
      const clue = createClue({ kind: 'activity_trace', epistemicState: 'extracted',
        target: { handle: target.handle, sourceId: target.sourceId },
        payload: { activity: 'authored', authorMarker: target.handle, timestamp, corroborationUrl: permalink },
        provenance: { sourceUrl: commentsUrl, observedAt, extractionMethod: 'stack_exchange_user_comments' } });
      if (!clue) continue;
      clue.verdictContribution = 'none';
      candidates.push({ clue, tier: 'B', source: 'Stack Overflow', type: 'comment', permalink,
        ...(Number.isSafeInteger(comment.score) ? { score: comment.score } : {}),
        context: 'Stack Overflow comment', excerpt: cleanActivityText(comment.body, 280), timestamp,
        acquisitionClass: 'first-party',
        provenance: { source: 'Stack Overflow', url: permalink, observedAt, tier: 'B',
          epistemicState: 'extracted', acquisitionClass: 'first-party', coverage } });
    }
    candidates.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    if (candidates.length > MAX_ITEMS) coverage.truncated = true;
    const items = candidates.slice(0, MAX_ITEMS);
    coverage.returned = items.length;
    coverage.shown = items.length;
    checkSuppression();
    return { schemaVersion: 1, sourceId: target.sourceId, handle: target.handle, status: 'ok',
      observedAt, coverage, quota: { remaining: quotaRemaining,
        backoffUntil: backoffUntil > now() ? new Date(backoffUntil).toISOString() : null,
        state: quotaUntil > now() ? 'exhausted' : backoffUntil > now() ? 'backoff' : 'available' }, items };
  };
}

const fetchStackOverflowActivity = createStackOverflowActivityFetcher();
module.exports = { MAX_ITEMS, HOST_REQUESTS_PER_HOUR, exactProfileSite, requestPublic, unknownResult,
  createStackOverflowActivityFetcher, fetchStackOverflowActivity };
