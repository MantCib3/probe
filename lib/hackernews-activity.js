'use strict';

const https = require('node:https');
const { URL } = require('node:url');
const { SITES } = require('./config');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { parseRobotsTxt } = require('./engine-robots');
const { createClue } = require('./clues');
const { isSuppressed } = require('./suppression');
const { isProfileCaptureDeniedHost } = require('./privacy-hosts');
const { activityError } = require('./activity-error');
const { cleanActivityText: cleanText } = require('./activity-text');

const MAX_ITEMS = 10;
const ITEM_CONCURRENCY = 5;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const REQUESTS_PER_ACTION = MAX_ITEMS + 1;
const HOST_REQUESTS_PER_HOUR = 120;
const HOST_WINDOW_MS = 60 * 60 * 1000;
const USERNAME = /^[A-Za-z0-9_-]{1,20}$/;
const API_ORIGIN = 'https://hacker-news.firebaseio.com';
const PROFILE_ORIGIN = 'https://news.ycombinator.com';

function sourceId(site) {
  return site.sourceId || site.id || site.name;
}

function exactProfileSite(input, sites) {
  if (!input || typeof input !== 'object' || !USERNAME.test(input.username || '') ||
      typeof input.sourceId !== 'string' || input.sourceId.length > 100 ||
      typeof input.profileUrl !== 'string') return null;
  const site = sites.find(item => sourceId(item) === input.sourceId);
  if (!site || !/^hacker news$/i.test(site.name || '') ||
      typeof site.url !== 'string' || typeof site.apiUrl !== 'string') return null;
  try {
    const profileTemplate = new URL(site.url.replace('{}', 'probe'));
    const profile = new URL(input.profileUrl);
    if (profileTemplate.protocol !== 'https:' || profileTemplate.origin !== PROFILE_ORIGIN ||
        profileTemplate.pathname !== '/user' || profileTemplate.search !== '?id=probe' ||
        profileTemplate.username || profileTemplate.password || profileTemplate.port ||
        isBlockedHost(profileTemplate.hostname) || profile.protocol !== 'https:' ||
        profile.username || profile.password || profile.port ||
        profile.origin !== PROFILE_ORIGIN ||
        profile.href !== new URL(site.url.replace('{}', input.username)).href) return null;

    const apiTemplate = new URL(site.apiUrl.replace('{}', 'probe'));
    if (apiTemplate.protocol !== 'https:' || apiTemplate.origin !== API_ORIGIN ||
        apiTemplate.pathname !== '/v0/user/probe.json' || apiTemplate.username ||
        apiTemplate.password || apiTemplate.port || isBlockedHost(apiTemplate.hostname) ||
        apiTemplate.searchParams.size !== 3 ||
        apiTemplate.searchParams.get('orderBy') !== '"$key"' ||
        apiTemplate.searchParams.get('startAt') !== '"about"' ||
        apiTemplate.searchParams.get('endAt') !== '"id"') return null;

    return { site, origin: API_ORIGIN, host: 'hacker-news.firebaseio.com',
      profileHost: 'news.ycombinator.com',
      handle: input.username, sourceId: sourceId(site), profileUrl: profile.href };
  } catch (_) { return null; }
}

function requestPublic(urlValue, { signal, maxBytes = MAX_JSON_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(urlValue); } catch (_) { return reject(new Error('Invalid target')); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        isBlockedHost(url.hostname)) return reject(new Error('Target is not allowed'));
    let settled = false;
    let request;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => {
      request?.destroy();
      finish(new Error('Request aborted'));
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
    request = https.get(url, {
      agent: false,
      lookup: publicLookup,
      headers: { Accept: 'application/json, text/plain;q=0.5', 'User-Agent': 'PROBE' },
    }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          response.destroy();
          finish(new Error('Response exceeds size limit'));
        } else chunks.push(chunk);
      });
      response.on('end', () => {
        if (!response.complete) return finish(new Error('Incomplete response'));
        finish(null, { statusCode: response.statusCode || 0,
          contentType: String(response.headers['content-type'] || '').split(';', 1)[0].toLowerCase(),
          body: Buffer.concat(chunks).toString('utf8') });
      });
      response.on('error', error => finish(error));
      response.on('aborted', () => finish(new Error('Incomplete response')));
    });
    request.on('error', error => finish(error));
    request.end();
  });
}

function parseJson(response) {
  if (!response || response.statusCode !== 200) throw activityError('upstream_unavailable');
  if (response.contentType !== 'application/json') throw activityError('malformed_body');
  try {
    const body = JSON.parse(response.body);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch (_) { /* Invalid JSON is unavailable. */ }
  throw activityError('malformed_body');
}

function profileIdentity(body, handle) {
  const submitted = body?.submitted;
  if (!body || body.id !== handle || !Array.isArray(submitted) ||
      submitted.some(id => !Number.isSafeInteger(id) || id <= 0)) return null;
  return { username: body.id, submitted };
}

function authoredItem(body, identity, expectedId) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      body.id !== expectedId || !['story', 'comment'].includes(body.type) ||
      body.by !== identity.username || body.deleted === true || body.dead === true ||
      body.hidden === true || body.private === true ||
      typeof body.time !== 'number' || !Number.isFinite(body.time) ||
      body.time <= 0 || body.time > 8640000000) return null;
  const createdAt = new Date(body.time * 1000);
  if (!Number.isFinite(createdAt.getTime())) return null;
  const permalink = new URL('/item', PROFILE_ORIGIN);
  permalink.searchParams.set('id', String(expectedId));
  return { data: body, permalink: permalink.href, timestamp: createdAt.toISOString() };
}

function createHackerNewsActivityFetcher({
  sites = SITES,
  request = requestPublic,
  suppression = isSuppressed,
  isCaptureDeniedHost = isProfileCaptureDeniedHost,
  now = () => Date.now(),
} = {}) {
  const hostWindows = new Map();
  const robotsCache = new Map();

  function reserveHostRequest(host) {
    const currentTime = now();
    let entry = hostWindows.get(host);
    if (!entry || currentTime >= entry.resetAt) entry = { count: 0, resetAt: currentTime + HOST_WINDOW_MS };
    if (entry.count >= HOST_REQUESTS_PER_HOUR) return false;
    entry.count++;
    hostWindows.delete(host);
    hostWindows.set(host, entry);
    while (hostWindows.size > 2000) hostWindows.delete(hostWindows.keys().next().value);
    return true;
  }

  async function requestHost(target, url, options, budget) {
    const parsed = new URL(url);
    if (parsed.origin !== target.origin || parsed.hostname.toLowerCase() !== target.host) {
      throw activityError('denied_host');
    }
    if (budget.count >= REQUESTS_PER_ACTION || !reserveHostRequest(target.host)) throw activityError('budget_exhausted');
    budget.count++;
    try { return await request(url, options); }
    catch (_) { throw activityError('upstream_unavailable'); }
  }

  async function robotsAllows(target, signal, budget) {
    let policy = robotsCache.get(target.host);
    if (!policy || policy.expiresAt <= now()) {
      const response = await requestHost(target, `${target.origin}/robots.txt`,
        { signal, maxBytes: MAX_ROBOTS_BYTES }, budget);
      if (!response) throw activityError('upstream_unavailable');
      if (response.statusCode === 404 || response.statusCode === 410) {
        policy = { allows: () => true, expiresAt: now() + 24 * HOST_WINDOW_MS };
      } else {
        if (response.statusCode < 200 || response.statusCode >= 300 ||
            !['text/plain', ''].includes(response.contentType) || /^\s*</.test(response.body)) {
          throw activityError('upstream_unavailable');
        }
        const parsed = parseRobotsTxt(response.body, 'PROBE');
        policy = { allows: parsed.allows, expiresAt: now() + 24 * HOST_WINDOW_MS };
      }
      robotsCache.set(target.host, policy);
    }
    return policy;
  }

  return async function fetchHackerNewsActivity(input, { signal } = {}) {
    const target = exactProfileSite(input, sites);
    if (!input || !USERNAME.test(input.username || '')) throw activityError('missing_identity');
    if (!target || isCaptureDeniedHost(target.profileHost) ||
        isCaptureDeniedHost(target.host)) throw activityError('denied_host');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const budget = { count: 0 };
    const robots = await robotsAllows(target, signal, budget);
    const userUrl = `${target.origin}/v0/user/${encodeURIComponent(target.handle)}.json`;
    const userPath = new URL(userUrl).pathname;
    if (!robots.allows(userPath)) throw activityError('robots_disallowed');
    if (budget.count > 0) {
      const error = new Error('Robots policy is ready; retry activity request.');
      error.code = 'ROBOTS_READY';
      throw error;
    }

    const profile = parseJson(await requestHost(target, userUrl, { signal }, budget));
    const identity = profileIdentity(profile, target.handle);
    if (!identity) throw activityError('missing_identity');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');

    const submitted = identity.submitted.slice(0, MAX_ITEMS);
    const allowed = submitted.filter(id => robots.allows(`/v0/item/${id}.json`));
    if (submitted.length && !allowed.length) throw activityError('robots_disallowed');
    const authoredItems = [];
    const omitted = { mismatch: 0, deleted: 0, unsupported: 0, fetchFailure: 0,
      robotsDisallowed: submitted.length - allowed.length };
    let attempted = 0;
    let answered = 0;
    let failure = null;
    for (let start = 0; start < allowed.length; start += ITEM_CONCURRENCY) {
      if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
      const batch = await Promise.all(allowed.slice(start, start + ITEM_CONCURRENCY).map(async id => {
        attempted++;
        try {
          const item = parseJson(await requestHost(target, `${target.origin}/v0/item/${id}.json`, { signal }, budget));
          answered++;
          const authored = authoredItem(item, identity, id);
          if (!authored) {
            if (item.deleted === true || item.dead === true || item.hidden === true || item.private === true) omitted.deleted++;
            else if (item.id !== id || item.by !== identity.username) omitted.mismatch++;
            else omitted.unsupported++;
          }
          return authored;
        } catch (error) {
          omitted.fetchFailure++;
          failure = failure || error;
          return null;
        }
      }));
      authoredItems.push(...batch.filter(Boolean));
      // Stop asking once the source fails; anything already verified is still returned.
      if (failure) break;
    }
    if (failure && !answered) throw failure;
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');

    const observedAt = new Date(now()).toISOString();
    const coverage = { label: 'Public/indexed only, never all', returned: authoredItems.length,
      total: identity.submitted.length, denominator: 'endpoint total', attempted, omitted,
      partial: Boolean(failure || omitted.robotsDisallowed) };
    const items = [];
    for (const { data, permalink, timestamp } of authoredItems) {
      const isStory = data.type === 'story';
      const title = cleanText(data.title, 160);
      const excerpt = cleanText(data.text, 280);
      const clue = createClue({
        kind: 'activity_trace',
        epistemicState: 'extracted',
        target: { handle: target.handle, sourceId: target.sourceId },
        payload: { activity: 'authored', authorMarker: target.handle, timestamp,
          corroborationUrl: permalink },
        provenance: { sourceUrl: `${target.origin}/v0/item/${data.id}.json`, observedAt,
          extractionMethod: 'hacker_news_firebase_submitted_item' },
      });
      if (clue) {
        clue.verdictContribution = 'none';
        items.push({
          clue,
          tier: 'B',
          source: target.site.name,
          type: isStory ? 'post' : 'comment',
          permalink,
          context: title || (isStory ? 'Hacker News story' : 'Hacker News comment'),
          excerpt,
          timestamp,
          acquisitionClass: 'first-party',
          provenance: { source: target.site.name, url: permalink, observedAt, tier: 'B',
            epistemicState: 'extracted', acquisitionClass: 'first-party', coverage },
        });
      }
    }
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    return { schemaVersion: 1, sourceId: target.sourceId, handle: target.handle,
      observedAt, coverage, items };
  };
}

const fetchHackerNewsActivity = createHackerNewsActivityFetcher();

module.exports = {
  MAX_ITEMS, HOST_REQUESTS_PER_HOUR, exactProfileSite, profileIdentity,
  authoredItem, requestPublic, createHackerNewsActivityFetcher, fetchHackerNewsActivity,
};
