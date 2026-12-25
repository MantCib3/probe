'use strict';

const https = require('node:https');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { mergeFollowUpProfile } = require('./probe-engine');

const SOURCES = Object.freeze({
  Mastodon: {
    siteUrl: 'https://mastodon.social/@{}',
    endpoint: 'https://mastodon.social/api/v1/accounts/lookup?acct=',
    switchName: 'MASTODON',
    fields: { mastodonFields: 'FIELDS' },
  },
  'Dev.to': {
    siteUrl: 'https://dev.to/{}',
    endpoint: 'https://dev.to/api/users/by_username?url=',
    switchName: 'DEVTO',
    fields: { twitterUsername: 'TWITTER_USERNAME', githubUsername: 'GITHUB_USERNAME' },
  },
});
const MAX_SCAN_REQUESTS = 4;
const MAX_HOST_REQUESTS = 2;
const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;
const HOST_INTERVAL_MS = 250;

function stagingEnabled(env) {
  const identities = [env.RENDER_SERVICE_NAME, env.PROBE_SERVICE_NAME].filter(Boolean);
  return env.PROBE_STAGING === '1' && env.PROBE_SCAN_FOLLOW_UPS !== '0' &&
    identities.length > 0 && identities.every(name => name === 'probe-staging');
}

function enabledFields(source, env) {
  if (env[`PROBE_FOLLOW_UP_${source.switchName}`] === '0') return [];
  return Object.entries(source.fields).filter(([, suffix]) =>
    env[`PROBE_FOLLOW_UP_${source.switchName}_${suffix}`] !== '0').map(([field]) => field);
}

function safeTarget(raw, origin) {
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.origin !== origin || isBlockedHost(url.hostname)) return null;
  return url;
}

function createHostLimiter(intervalMs = HOST_INTERVAL_MS) {
  const states = new Map();
  return {
    reserve(host) {
      const state = states.get(host) || { active: false, lastStarted: 0 };
      if (state.active) return null;
      state.active = true;
      states.set(host, state);
      return {
        delay: Math.max(0, state.lastStarted + intervalMs - Date.now()),
        start() { state.lastStarted = Date.now(); },
        release() { state.active = false; },
      };
    },
  };
}
const sharedHostLimiter = createHostLimiter();

function createScanFollowUp({ env = process.env, isSuppressed, request = https.request, hostLimiter = sharedHostLimiter } = {}) {
  let requests = 0;
  const hosts = new Map();
  const permitted = (site, username) => {
    try { return typeof isSuppressed === 'function' && !isSuppressed(username) && !isSuppressed(username, site.sourceId); }
    catch (_) { return false; }
  };
  const fetchPage = (initial, site, username, signal) => new Promise(resolve => {
    let finished = false;
    let active;
    let reservation;
    let waitTimer;
    const finish = value => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(waitTimer);
      signal?.removeEventListener('abort', abort);
      if (active) active.destroy();
      if (reservation) reservation.release();
      resolve(value);
    };
    const abort = () => finish(null);
    const timer = setTimeout(abort, TIMEOUT_MS);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    const origin = new URL(initial).origin;
    const get = raw => {
      const url = safeTarget(raw, origin);
      if (finished || !url || !stagingEnabled(env) ||
          !enabledFields(SOURCES[site.name], env).length || !permitted(site, username) ||
          requests >= MAX_SCAN_REQUESTS || (hosts.get(url.hostname) || 0) >= MAX_HOST_REQUESTS) return finish(null);
      reservation = hostLimiter.reserve(url.hostname);
      if (!reservation) return finish(null);
      requests++;
      hosts.set(url.hostname, (hosts.get(url.hostname) || 0) + 1);
      const start = () => {
      if (finished || !stagingEnabled(env) || !enabledFields(SOURCES[site.name], env).length ||
          !permitted(site, username)) return finish(null);
      reservation.start();
      try {
        active = request(url, {
          method: 'GET', agent: false, lookup: publicLookup, signal,
          headers: { 'User-Agent': 'PROBE', Accept: 'application/json' },
        }, res => {
          const status = res.statusCode || 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            let next;
            try { next = new URL(res.headers.location, url).href; } catch (_) { return finish(null); }
            reservation.release();
            reservation = null;
            return get(next);
          }
          if (status < 200 || status >= 300 || !/^application\/(?:[\w.+-]*\+)?json(?:\s*;|$)/i.test(res.headers['content-type'] || '')) {
            res.resume();
            return finish(null);
          }
          const chunks = [];
          let size = 0;
          res.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BYTES) return finish(null);
            chunks.push(chunk);
          });
          res.on('end', () => finish(res.complete ? {
            body: Buffer.concat(chunks).toString('utf8'),
            contentType: res.headers['content-type'], url: url.href,
          } : null));
          res.on('error', () => finish(null));
          res.on('close', () => { if (!res.complete) finish(null); });
        });
        active.on('error', () => finish(null));
        active.end();
      } catch (_) { finish(null); }
      };
      if (reservation.delay) waitTimer = setTimeout(start, reservation.delay);
      else start();
    };
    get(initial);
  });

  return async function collect(result, site, username, signal) {
    try {
      const source = SOURCES[site.name];
      if (!source || site.engineId || site.url !== source.siteUrl || result?.status !== 'found' ||
          result.resolvedBy === 'browser' || !stagingEnabled(env) || !permitted(site, username)) return result;
      const wanted = enabledFields(source, env).filter(field => result.profile?.[field] === undefined);
      if (!wanted.length || signal?.aborted) return result;
      const page = await fetchPage(source.endpoint + encodeURIComponent(username), site, username, signal);
      if (!page || signal?.aborted || !stagingEnabled(env) || !permitted(site, username)) return result;
      const account = JSON.parse(page.body);
      if (!account || Array.isArray(account) || typeof account !== 'object' ||
          typeof account.username !== 'string' || account.username.toLowerCase() !== username.toLowerCase() ||
          (site.name === 'Mastodon' && (account.suspended === true ||
            (account.acct !== undefined && (typeof account.acct !== 'string' || account.acct.toLowerCase() !== username.toLowerCase()))))) return result;
      const merged = mergeFollowUpProfile(result, site, username, page);
      const fields = enabledFields(source, env);
      const additions = Object.fromEntries(wanted.filter(field => fields.includes(field) &&
        merged.enrichment?.fields?.[field] && merged.profile?.[field] !== undefined)
        .map(field => [field, {
          ...merged.enrichment.fields[field],
          provenance: { ...merged.enrichment.fields[field].provenance, fetchedUrl: page.url, tier: 'follow_up' },
        }]));
      if (!Object.keys(additions).length) return result;
      return {
        ...result,
        profile: { ...result.profile, ...Object.fromEntries(Object.keys(additions).map(field => [field, merged.profile[field]])) },
        enrichment: { ...merged.enrichment, fields: { ...result.enrichment?.fields, ...additions } },
      };
    } catch (_) { return result; }
  };
}

module.exports = { createScanFollowUp, createHostLimiter, stagingEnabled, safeTarget };
