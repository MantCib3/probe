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

const MAX_EVENTS = 100;
const MAX_ITEMS = 25;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const HOST_REQUESTS_PER_HOUR = 12;
const HOST_WINDOW_MS = 60 * 60 * 1000;
const USERNAME = /^[A-Za-z0-9_-]{1,39}$/;
const GITHUB_PROFILE_ORIGIN = 'https://github.com';
const GITHUB_API_ORIGIN = 'https://api.github.com';

function sourceId(site) {
  return site.sourceId || site.id || site.name;
}

function exactProfileSite(input, sites) {
  if (!input || typeof input !== 'object' || !USERNAME.test(input.username || '') ||
      typeof input.sourceId !== 'string' || input.sourceId.length > 100 ||
      typeof input.profileUrl !== 'string') return null;
  const site = sites.find(item => sourceId(item) === input.sourceId);
  if (!site || !/^github$/i.test(site.name || '') ||
      site.url !== `${GITHUB_PROFILE_ORIGIN}/{}` ||
      site.apiUrl !== `${GITHUB_API_ORIGIN}/users/{}`) return null;
  try {
    const profile = new URL(input.profileUrl);
    const expectedProfile = new URL(`/${encodeURIComponent(input.username)}`, GITHUB_PROFILE_ORIGIN);
    if (profile.protocol !== 'https:' || profile.username || profile.password || profile.port ||
        profile.origin !== GITHUB_PROFILE_ORIGIN || profile.search || profile.hash ||
        profile.href !== expectedProfile.href || isBlockedHost(profile.hostname) ||
        isBlockedHost('api.github.com')) return null;
    return {
      site,
      origin: GITHUB_API_ORIGIN,
      host: 'api.github.com',
      profileHost: profile.hostname.toLowerCase(),
      handle: input.username,
      sourceId: sourceId(site),
      profileUrl: profile.href,
      profileApiUrl: `${GITHUB_API_ORIGIN}/users/${encodeURIComponent(input.username)}`,
      eventsUrl: `${GITHUB_API_ORIGIN}/users/${encodeURIComponent(input.username)}/events/public?per_page=${MAX_EVENTS}`,
    };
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
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'PROBE',
      },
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
  try { return JSON.parse(response.body); }
  catch (_) { throw activityError('malformed_body'); }
}

function profileIdentity(body, handle) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.login !== 'string' || body.login.toLowerCase() !== handle.toLowerCase() ||
      !Number.isSafeInteger(body.id) || body.id <= 0 || body.type !== 'User') return null;
  return { id: body.id, login: body.login };
}

function exactActor(actor, identity) {
  return Boolean(actor && typeof actor === 'object' &&
    Number.isSafeInteger(actor.id) && actor.id === identity.id &&
    typeof actor.login === 'string' && actor.login.toLowerCase() === identity.login.toLowerCase());
}

function eventList(body) {
  return Array.isArray(body) ? body.slice(0, MAX_EVENTS) : null;
}

function safeEventUrl(value, type) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== GITHUB_PROFILE_ORIGIN ||
        url.username || url.password || url.port || url.search) return null;
    const paths = {
      issue: /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*$/,
      issue_comment: /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9]\d*#issuecomment-[1-9]\d*$/,
      pull_request: /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/,
      review: /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*#pullrequestreview-[1-9]\d*$/,
      review_comment: /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*#discussion_r[1-9]\d*$/,
      commit_comment: /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/commit\/[a-f0-9]{7,64}#commitcomment-[1-9]\d*$/i,
    };
    return paths[type]?.test(`${url.pathname}${url.hash}`) ? url.href : null;
  } catch (_) { return null; }
}

// The events feed no longer includes pull request titles, authors or web links, only the API URL.
function pullRequestReference(pull) {
  const match = typeof pull?.url === 'string' && pull.url.length <= 2048 &&
    /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pulls\/([1-9]\d*)$/.exec(pull.url);
  return match ? { url: `${GITHUB_PROFILE_ORIGIN}/${match[1]}/pull/${match[2]}`,
    label: `pull request #${match[2]} in ${match[1]}` } : null;
}

function hiddenOrPrivate(value) {
  return Boolean(value.minimized) || value.hidden === true || value.deleted === true || value.private === true ||
    value.public === false;
}

function authoredEvent(event, identity) {
  if (!event || event.public !== true || hiddenOrPrivate(event) || !exactActor(event.actor, identity) ||
      typeof event.created_at !== 'string' || !Number.isFinite(Date.parse(event.created_at))) return null;
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  let record;
  let type;
  let context;
  let excerpt;
  let url;
  const pull = pullRequestReference(payload.pull_request);
  switch (event.type) {
    case 'IssuesEvent':
      if (payload.action !== 'opened' || !exactActor(payload.issue?.user, identity)) return null;
      record = payload.issue;
      type = 'issue';
      context = record.title;
      excerpt = record.body;
      break;
    case 'IssueCommentEvent':
      if (payload.action !== 'created' || !exactActor(payload.comment?.user, identity)) return null;
      record = payload.comment;
      type = 'issue_comment';
      context = payload.issue?.title;
      excerpt = record.body;
      break;
    case 'PullRequestEvent':
      record = payload.pull_request;
      // Opening a pull request makes the event actor its author, so a missing user is not a mismatch.
      if (payload.action !== 'opened' || !record || typeof record !== 'object' ||
          (record.user !== undefined && !exactActor(record.user, identity))) return null;
      type = 'pull_request';
      url = record.html_url === undefined ? pull?.url : record.html_url;
      context = record.title || (pull ? `Opened ${pull.label}` : '');
      excerpt = record.body;
      break;
    case 'PullRequestReviewEvent':
      if (!['created', 'submitted'].includes(payload.action) || !exactActor(payload.review?.user, identity)) return null;
      record = payload.review;
      type = 'review';
      context = payload.pull_request?.title || (pull ? `Review of ${pull.label}` : '');
      excerpt = record.body;
      break;
    case 'PullRequestReviewCommentEvent':
      if (payload.action !== 'created' || !exactActor(payload.comment?.user, identity)) return null;
      record = payload.comment;
      type = 'review_comment';
      context = payload.pull_request?.title || (pull ? `Comment on ${pull.label}` : '');
      excerpt = record.body;
      break;
    case 'CommitCommentEvent':
      if (payload.action !== 'created' || !exactActor(payload.comment?.user, identity)) return null;
      record = payload.comment;
      type = 'commit_comment';
      context = payload.comment?.commit_id;
      excerpt = record.body;
      break;
    default:
      return null;
  }
  if (hiddenOrPrivate(record)) return null;
  const permalink = safeEventUrl(url ?? record.html_url, type);
  const timestamp = new Date(event.created_at);
  if (!permalink || !Number.isFinite(timestamp.getTime())) return null;
  return { permalink, timestamp: timestamp.toISOString(), type,
    context: cleanText(context, 160), excerpt: cleanText(excerpt, 280) };
}

function createGithubActivityFetcher({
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
    return policy.allows('/users/') &&
      policy.allows(`/users/${encodeURIComponent(target.handle)}`) &&
      policy.allows(`/users/${encodeURIComponent(target.handle)}/events/public?per_page=${MAX_EVENTS}`);
  }

  return async function fetchGithubActivity(input, { signal } = {}) {
    const target = exactProfileSite(input, sites);
    if (!input || !USERNAME.test(input.username || '')) throw activityError('missing_identity');
    if (!target || isProfileCaptureDeniedHost(target.host) ||
        isProfileCaptureDeniedHost(target.profileHost)) throw activityError('denied_host');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const budget = { count: 0 };
    if (!(await robotsAllows(target, signal, budget))) throw activityError('robots_disallowed');
    if (budget.count) {
      const error = new Error('Robots policy is ready; retry activity request.');
      error.code = 'ROBOTS_READY';
      throw error;
    }

    const profile = parseJson(await requestHost(target, target.profileApiUrl, { signal }, budget));
    const identity = profileIdentity(profile, target.handle);
    if (!identity) throw activityError('missing_identity');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');

    const body = parseJson(await requestHost(target, target.eventsUrl, { signal }, budget));
    const events = eventList(body);
    if (!events) throw activityError('malformed_body');
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    const observedAt = new Date(now()).toISOString();
    const coverage = { label: 'Public/indexed only, never all', returned: 0, inspected: 0,
      total: null, denominator: 'unknown' };
    const items = [];
    for (const event of events) {
      coverage.inspected++;
      const authored = authoredEvent(event, identity);
      if (!authored) continue;
      const clue = createClue({
        kind: 'activity_trace',
        epistemicState: 'extracted',
        target: { handle: target.handle, sourceId: target.sourceId },
        payload: { activity: 'authored', authorMarker: target.handle,
          timestamp: authored.timestamp, corroborationUrl: authored.permalink },
        provenance: { sourceUrl: target.eventsUrl, observedAt,
          extractionMethod: 'github_public_events' },
      });
      if (!clue) continue;
      clue.verdictContribution = 'none';
      items.push({
        clue,
        tier: 'B',
        source: target.site.name,
        type: authored.type,
        permalink: authored.permalink,
        context: authored.context,
        excerpt: authored.excerpt,
        timestamp: authored.timestamp,
        acquisitionClass: 'first-party',
        provenance: { source: target.site.name, url: authored.permalink, observedAt, tier: 'B',
          epistemicState: 'extracted', acquisitionClass: 'first-party', coverage },
      });
      if (items.length >= MAX_ITEMS) break;
    }
    coverage.returned = items.length;
    if (suppression(target.handle, target.sourceId)) throw activityError('suppressed');
    return { schemaVersion: 1, sourceId: target.sourceId, handle: target.handle,
      observedAt, coverage, items };
  };
}

const fetchGithubActivity = createGithubActivityFetcher();

module.exports = {
  MAX_EVENTS, MAX_ITEMS, HOST_REQUESTS_PER_HOUR, exactProfileSite, profileIdentity,
  exactActor, eventList, safeEventUrl, authoredEvent, requestPublic,
  createGithubActivityFetcher, fetchGithubActivity,
};
