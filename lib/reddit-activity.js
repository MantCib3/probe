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

const MAX_ITEMS = 25;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const HOST_REQUESTS_PER_HOUR = 12;
const HOST_WINDOW_MS = 60 * 60 * 1000;
const USERNAME = /^[A-Za-z0-9_-]{1,20}$/;

function sourceId(site) {
  return site.sourceId || site.id || site.name;
}

function exactProfileSite(input, sites) {
  if (!input || typeof input !== 'object' || !USERNAME.test(input.username || '') ||
      typeof input.sourceId !== 'string' || input.sourceId.length > 100 ||
      typeof input.profileUrl !== 'string') return null;
  const site = sites.find(item => sourceId(item) === input.sourceId);
  if (!site || !/^reddit$/i.test(site.name || '') || typeof site.url !== 'string' ||
      site.url.split('{}').length !== 2) return null;
  try {
    const template = new URL(site.url.replace('{}', 'probe'));
    const profile = new URL(input.profileUrl);
    if (template.protocol !== 'https:' || template.username || template.password || template.port ||
        template.origin !== 'https://www.reddit.com' || isBlockedHost(template.hostname) ||
        profile.protocol !== 'https:' || profile.username ||
        profile.password || profile.port || profile.origin !== template.origin ||
        profile.href !== new URL(site.url.replace('{}', input.username)).href) return null;
    const about = new URL((site.apiUrl || '').replace('{}', 'probe'));
    if (about.protocol !== 'https:' || about.origin !== template.origin || about.username ||
        about.password || about.port ||
        about.href !== new URL('/user/probe/about.json', template.origin).href) return null;
    return { site, origin: template.origin, host: template.hostname.toLowerCase(),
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
  const account = body?.data;
  if (!account || typeof account.name !== 'string' ||
      account.name.toLowerCase() !== handle.toLowerCase() ||
      typeof account.id !== 'string' || !/^[a-z0-9]+$/i.test(account.id) ||
      account.is_suspended === true || account.is_deleted === true) return null;
  return { id: account.id.toLowerCase(), username: account.name,
    fullname: `t2_${account.id.toLowerCase()}` };
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function listingItems(body) {
  if (body?.kind !== 'Listing' || !body.data || !Array.isArray(body.data.children)) return null;
  return body.data.children.slice(0, MAX_ITEMS);
}

function authoredItem(child, identity) {
  if (!child || !['t1', 't3'].includes(child.kind)) return null;
  const data = child.data;
  if (!data || typeof data !== 'object' || typeof data.author !== 'string' ||
      data.author === '[deleted]' || data.author.toLowerCase() !== identity.username.toLowerCase() ||
      data.author_fullname !== identity.fullname || data.over_18 === true ||
      data.removed_by_category || data.banned_by || data.spam === true) return null;
  const epoch = data.created_utc;
  if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch <= 0 ||
      epoch > 8640000000) return null;
  if (data.body === '[deleted]' || data.body === '[removed]' ||
      data.selftext === '[deleted]' || data.selftext === '[removed]') return null;
  let permalink;
  try {
    const url = new URL(data.permalink, 'https://www.reddit.com');
    if (url.origin !== 'https://www.reddit.com' || url.protocol !== 'https:' ||
        url.username || url.password || url.port || url.search || url.hash ||
        !/^\/r\/[A-Za-z0-9_+-]+\/comments\/[A-Za-z0-9]+(?:\/|$)/.test(url.pathname)) return null;
    permalink = url.href;
  } catch (_) { return null; }
  const createdAt = new Date(epoch * 1000);
  if (!Number.isFinite(createdAt.getTime())) return null;
  return { data, permalink, timestamp: createdAt.toISOString() };
}

function makeOverviewUrl(origin, handle) {
  const url = new URL(`/user/${encodeURIComponent(handle)}/overview.json`, origin);
  url.searchParams.set('limit', String(MAX_ITEMS));
  url.searchParams.set('raw_json', '1');
  url.searchParams.set('sort', 'new');
  url.searchParams.set('t', 'all');
  return url.href;
}

function createRedditActivityFetcher({
  sites = SITES,
  request = requestPublic,
  suppression = isSuppressed,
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
    if (budget.count >= 2 || !reserveHostRequest(target.host)) throw activityError('budget_exhausted');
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
    const about = new URL(`/user/${encodeURIComponent(target.handle)}/about.json`, target.origin);
    const overview = new URL(makeOverviewUrl(target.origin, target.handle));
    return policy.allows(`${about.pathname}${about.search}`) &&
      policy.allows(`${overview.pathname}${overview.search}`);
  }

  return async function fetchRedditActivity(input, { signal } = {}) {
    const target = exactProfileSite(input, sites);
    if (!input || !USERNAME.test(input.username || '')) throw activityError('missing_identity');
    if (!target || isProfileCaptureDeniedHost(target.host)) throw activityError('denied_host');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const budget = { count: 0 };
    if (!(await robotsAllows(target, signal, budget))) throw activityError('robots_disallowed');
    // A cold robots lookup consumes one of the two allowed requests. Do not
    // return partial identity data; let the caller retry after caching policy.
    if (budget.count + 2 > 2) {
      const error = new Error('Robots policy is ready; retry activity request.');
      error.code = 'ROBOTS_READY';
      throw error;
    }

    const aboutUrl = `${target.origin}/user/${encodeURIComponent(target.handle)}/about.json`;
    const about = parseJson(await requestHost(target, aboutUrl, { signal }, budget));
    const identity = profileIdentity(about, target.handle);
    if (!identity) throw activityError('missing_identity');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');

    const overview = parseJson(await requestHost(target,
      makeOverviewUrl(target.origin, target.handle), { signal }, budget));
    const children = listingItems(overview);
    if (!children) throw activityError('malformed_body');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const observedAt = new Date(now()).toISOString();
    const coverage = { label: 'Public/indexed only, never all', returned: children.length,
      total: null, denominator: 'unknown' };
    const items = [];
    for (const child of children) {
      const authored = authoredItem(child, identity);
      if (!authored) continue;
      const { data, permalink, timestamp } = authored;
      const isPost = child.kind === 't3';
      const title = cleanText(data.title, 160);
      const excerpt = cleanText(isPost ? data.selftext : data.body, 280);
      const clue = createClue({
        kind: 'activity_trace',
        epistemicState: 'extracted',
        target: { handle: target.handle, sourceId: target.sourceId },
        payload: { activity: 'authored', authorMarker: target.handle, timestamp,
          corroborationUrl: permalink },
        provenance: { sourceUrl: aboutUrl, observedAt, extractionMethod: 'reddit_public_overview' },
      });
      if (!clue) continue;
      clue.verdictContribution = 'none';
      items.push({
        clue,
        tier: 'B',
        source: target.site.name,
        type: isPost ? 'post' : 'comment',
        permalink,
        context: title || cleanText(data.subreddit_name_prefixed || data.subreddit, 80),
        excerpt,
        timestamp,
        acquisitionClass: 'first-party',
        provenance: { source: target.site.name, url: permalink, observedAt, tier: 'B',
          epistemicState: 'extracted', acquisitionClass: 'first-party', coverage },
      });
      if (items.length >= MAX_ITEMS) break;
    }
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    return { schemaVersion: 1, sourceId: target.sourceId, handle: target.handle,
      observedAt, coverage, items };
  };
}

const fetchRedditActivity = createRedditActivityFetcher();

module.exports = {
  MAX_ITEMS, HOST_REQUESTS_PER_HOUR, exactProfileSite, profileIdentity,
  listingItems, authoredItem, requestPublic, createRedditActivityFetcher, fetchRedditActivity,
};
