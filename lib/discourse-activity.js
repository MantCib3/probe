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

const MAX_ACTIONS = 20;
const MAX_CLUES = 10;
const MAX_JSON_BYTES = 192 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const HOST_REQUESTS_PER_HOUR = 12;
const HOST_WINDOW_MS = 60 * 60 * 1000;
const USERNAME = /^[A-Za-z0-9._-]{1,50}$/;

function sourceId(site) {
  return site.sourceId || site.id || site.name;
}

function exactProfileSite(input, sites) {
  if (!input || typeof input !== 'object' || !USERNAME.test(input.username || '') ||
      typeof input.sourceId !== 'string' || input.sourceId.length > 100 ||
      typeof input.profileUrl !== 'string') return null;
  const site = sites.find(item => sourceId(item) === input.sourceId);
  if (!site || !/discourse/i.test(site.name || '') || typeof site.url !== 'string' ||
      !site.url.includes('{}')) return null;
  try {
    const template = new URL(site.url.replace('{}', 'probe'));
    const profile = new URL(input.profileUrl);
    if (template.protocol !== 'https:' || template.username || template.password || template.port ||
        isBlockedHost(template.hostname) || profile.protocol !== 'https:' || profile.username ||
        profile.password || profile.port || profile.origin !== template.origin ||
        profile.href !== new URL(site.url.replace('{}', input.username)).href) return null;
    const api = new URL(site.apiUrl || '');
    if (api.protocol !== 'https:' || api.origin !== template.origin || api.username ||
        api.password || api.port) return null;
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

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, maxLength);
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
  const user = body && body.user;
  if (!user || typeof user.username !== 'string' ||
      user.username.toLowerCase() !== handle.toLowerCase() ||
      !(Number.isSafeInteger(user.id) && user.id > 0)) return null;
  return { id: user.id, username: user.username };
}

function actionList(body, identity) {
  const container = body.user_action_list;
  if (container && ((container.username &&
      container.username.toLowerCase() !== identity.username.toLowerCase()) ||
      (container.user_id !== undefined && container.user_id !== identity.id))) return [];
  const list = Array.isArray(container?.actions) ? container.actions : body.user_actions;
  return Array.isArray(list) ? list.slice(0, MAX_ACTIONS) : [];
}

function authoredAction(action, identity) {
  if (!action || typeof action !== 'object' || ![4, 5].includes(Number(action.action_type)) ||
      action.deleted === true || action.hidden === true || action.archived === true ||
      action.topic?.deleted === true || action.topic?.hidden === true || action.topic?.archived === true ||
      action.post?.deleted === true || action.post?.hidden === true || action.post?.archived === true) return false;
  const ids = [action.acting_user_id, action.user_id, action.post?.user_id]
    .filter(value => value !== undefined && value !== null);
  const authors = [action.acting_username, action.username, action.post?.username]
    .filter(value => value !== undefined && value !== null);
  if (!ids.length || ids.some(id => id !== identity.id) || !authors.length ||
      authors.some(name => typeof name !== 'string' ||
        name.toLowerCase() !== identity.username.toLowerCase())) return false;
  return true;
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function topicPermalink(origin, action) {
  const slug = action.slug || action.topic?.slug;
  const topicId = positiveInt(action.topic_id ?? action.topic?.id);
  const postNumber = positiveInt(action.post_number ?? action.post?.post_number);
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,150}$/i.test(slug) || !topicId || !postNumber) return null;
  return `${origin}/t/${encodeURIComponent(slug)}/${topicId}/${postNumber}`;
}

function createDiscourseActivityFetcher({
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

  async function requestHost(target, url, options) {
    if (new URL(url).hostname.toLowerCase() !== target.host) throw activityError('denied_host');
    if (!reserveHostRequest(target.host)) throw activityError('budget_exhausted');
    try { return await request(url, options); }
    catch (_) { throw activityError('upstream_unavailable'); }
  }

  async function robotsAllows(target, signal) {
    let policy = robotsCache.get(target.host);
    let fetched = false;
    if (!policy || policy.expiresAt <= now()) {
      const response = await requestHost(target, `${target.origin}/robots.txt`, { signal, maxBytes: MAX_ROBOTS_BYTES });
      fetched = true;
      if (!response) throw activityError('upstream_unavailable');
      if (response.statusCode === 404 || response.statusCode === 410) {
        policy = { allows: () => true, expiresAt: now() + 24 * HOST_WINDOW_MS };
      } else {
        if (response.statusCode < 200 || response.statusCode >= 300 ||
            !['text/plain', ''].includes(response.contentType) ||
            /^\s*</.test(response.body)) throw activityError('upstream_unavailable');
        const parsed = parseRobotsTxt(response.body, 'PROBE');
        policy = { allows: parsed.allows, expiresAt: now() + 24 * HOST_WINDOW_MS };
      }
      robotsCache.set(target.host, policy);
    }
    const user = new URL(`${target.origin}/u/${encodeURIComponent(target.handle)}.json`);
    const actions = new URL(`${target.origin}/user_actions.json`);
    actions.searchParams.set('username', target.handle);
    actions.searchParams.set('filter', '4,5');
    actions.searchParams.set('limit', String(MAX_ACTIONS));
    return { allowed: policy.allows(`${user.pathname}${user.search}`) &&
      policy.allows(`${actions.pathname}${actions.search}`), fetched };
  }

  return async function fetchDiscourseActivity(input, { signal } = {}) {
    const target = exactProfileSite(input, sites);
    if (!input || !USERNAME.test(input.username || '')) throw activityError('missing_identity');
    if (!target || isProfileCaptureDeniedHost(target.host)) throw activityError('denied_host');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const robots = await robotsAllows(target, signal);
    if (!robots.allowed) throw activityError('robots_disallowed');
    if (robots.fetched) {
      const error = new Error('Robots policy checked; request activity again.');
      error.code = 'ROBOTS_READY';
      throw error;
    }

    const profileUrl = `${target.origin}/u/${encodeURIComponent(target.handle)}.json`;
    const profile = parseJson(await requestHost(target, profileUrl, { signal }));
    const identity = profileIdentity(profile, target.handle);
    if (!identity) throw activityError('missing_identity');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');

    const actionUrl = new URL(`${target.origin}/user_actions.json`);
    actionUrl.searchParams.set('username', target.handle);
    actionUrl.searchParams.set('filter', '4,5');
    actionUrl.searchParams.set('limit', String(MAX_ACTIONS));
    const actionsBody = parseJson(await requestHost(target, actionUrl.href, { signal }));
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const actions = actionList(actionsBody, identity);
    const observedAt = new Date(now()).toISOString();
    const total = [actionsBody.user_action_list?.total_rows, actionsBody.total_rows]
      .find(value => Number.isSafeInteger(value) && value >= 0) ?? null;
    const coverage = { label: 'Public/indexed only, never all', returned: actions.length,
      total, denominator: total === null ? 'unknown' : 'endpoint total' };
    const items = [];
    for (const action of actions) {
      if (!authoredAction(action, identity)) continue;
      const permalink = topicPermalink(target.origin, action);
      const timestamp = action.created_at || action.post?.created_at;
      if (!permalink || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) continue;
      const clue = createClue({ kind: 'activity_trace', epistemicState: 'extracted',
        target: { handle: target.handle, sourceId: target.sourceId },
        payload: { activity: 'authored', authorMarker: target.handle, timestamp: new Date(timestamp).toISOString(),
          corroborationUrl: permalink },
        provenance: { sourceUrl: profileUrl, observedAt, extractionMethod: 'discourse_user_actions' } });
      if (!clue) continue;
      clue.verdictContribution = 'none';
      items.push({ clue, tier: 'B', source: target.site.name, permalink, acquisitionClass: 'first-party',
        context: cleanText(action.title || action.topic_title || action.topic?.title, 160),
        excerpt: cleanText(action.excerpt || action.post?.excerpt, 280),
        timestamp: new Date(timestamp).toISOString(),
        provenance: { source: target.site.name, url: permalink, observedAt,
          tier: 'B', epistemicState: 'extracted', acquisitionClass: 'first-party', coverage } });
      if (items.length >= MAX_CLUES) break;
    }
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    return { schemaVersion: 1, sourceId: target.sourceId, handle: target.handle, observedAt, coverage, items };
  };
}

const fetchDiscourseActivity = createDiscourseActivityFetcher();

module.exports = {
  MAX_ACTIONS, MAX_CLUES, HOST_REQUESTS_PER_HOUR, exactProfileSite,
  profileIdentity, actionList, authoredAction, topicPermalink, requestPublic, createDiscourseActivityFetcher,
  fetchDiscourseActivity,
};
