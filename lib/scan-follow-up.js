'use strict';

const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');
const profileMetadata = require('../profile-metadata');
const { FIELDS } = require('./enrichment');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { profileCaptureDeniedHost, mergeFollowUpProfile } = require('./probe-engine');
const catalogSites = require('../sites.json');

const MAX_SCAN_REQUESTS = 49;
const MAX_HOST_REQUESTS = 2;
const MAX_BYTES = 64 * 1024;
const MAX_HEAD_ONLY_BYTES = 128 * 1024;
const TIMEOUT_MS = 5000;
const HOST_INTERVAL_MS = 250;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

function stagingEnabled(env) {
  const identities = [env.RENDER_SERVICE_NAME, env.PROBE_SERVICE_NAME].filter(Boolean);
  return env.PROBE_STAGING === '1' && env.PROBE_SCAN_FOLLOW_UPS !== '0' &&
    identities.length > 0 && identities.every(name => name === 'probe-staging');
}

function sourceKey(site) {
  return String(site.name).replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').toUpperCase();
}

function fieldKey(field) {
  return String(field).replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
}

function configuredFields(site, env) {
  const hint = profileMetadata.hintFor(site);
  const fields = hint?.followUp?.fields;
  if (!fields || typeof fields !== 'object') return [];
  const source = sourceKey(site);
  if (env[`PROBE_FOLLOW_UP_${source}`] === '0') return [];
  return Object.keys(fields).filter(field => FIELDS.includes(field) &&
    env[`PROBE_FOLLOW_UP_${source}_${fieldKey(field)}`] !== '0');
}

function safeTarget(raw, origin) {
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.origin !== origin || isBlockedHost(url.hostname) || profileCaptureDeniedHost(url.hostname)) return null;
  return url;
}

function safeProvenanceUrl(raw) {
  const url = new URL(raw);
  for (const key of [...url.searchParams.keys()]) {
    if (/key|token|secret|auth|password|signature|credential/i.test(key)) {
      url.searchParams.set(key, '[redacted]');
    }
  }
  url.hash = '';
  return url.href;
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

function verificationFor(site, field) {
  const followUp = profileMetadata.hintFor(site)?.followUp;
  const identity = followUp?.accountObject?.identityKey || followUp?.page?.identity
    ? 'verified-identity' : 'unverified-identity';
  const visibility = site.name === 'Gravatar' && field === 'contactEmail'
    ? 'verified-public' : 'unverified-visibility';
  return { identity, visibility };
}

function catalogSite(site) {
  return catalogSites.find(candidate => candidate.name === site?.name && candidate.url === site.url) || null;
}

function pathValue(value, path) {
  return path.reduce((current, part) => current && typeof current === 'object'
    ? current[part] : undefined, value);
}

function publicGravatarEmail(body, username) {
  let root;
  try { root = JSON.parse(body); } catch (_) { return null; }
  const rule = profileMetadata.hintFor({ name: 'Gravatar' })?.followUp?.accountObject;
  if (!rule?.path || !rule.identityKey) return null;
  const candidates = pathValue(root, rule.path);
  if (!Array.isArray(candidates)) return null;
  const account = candidates.find(item => item && typeof item === 'object' &&
    typeof item[rule.identityKey] === 'string' &&
    item[rule.identityKey].toLowerCase() === username.toLowerCase());
  if (!account || !Array.isArray(account.emails)) return null;
  const email = account.emails.find(item => item && typeof item.value === 'string' &&
    (item.public === true || item.isPublic === true || item.visibility === 'public') &&
    EMAIL.test(item.value));
  return email ? email.value.toLowerCase() : null;
}

function mastodonLocalAccount(body, username) {
  try {
    const account = JSON.parse(body);
    if (!account || typeof account.acct !== 'string') return false;
    const acct = account.acct.replace(/^@/, '');
    return !acct.includes('@') && acct.toLowerCase() === username.toLowerCase();
  } catch (_) { return false; }
}

function createScanFollowUp({ env = process.env, isSuppressed, request = https.request, hostLimiter = sharedHostLimiter } = {}) {
  let requests = 0;
  const hosts = new Map();
  const permitted = (site, username) => {
    try { return typeof isSuppressed === 'function' && !isSuppressed(username) && !isSuppressed(username, site.sourceId); }
    catch (_) { return false; }
  };
  const fetchPage = (initial, site, username, signal, plan) => new Promise(resolve => {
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
          !configuredFields(site, env).length || !permitted(site, username) ||
          requests >= MAX_SCAN_REQUESTS || (hosts.get(url.hostname) || 0) >= MAX_HOST_REQUESTS) return finish(null);
      reservation = hostLimiter.reserve(url.hostname);
      if (!reservation) return finish(null);
      requests++;
      hosts.set(url.hostname, (hosts.get(url.hostname) || 0) + 1);
      const start = () => {
        if (finished || !stagingEnabled(env) || !configuredFields(site, env).length ||
            !permitted(site, username)) return finish(null);
        reservation.start();
        try {
          active = request(url, {
            method: 'GET', agent: false, lookup: publicLookup, signal,
            headers: { 'User-Agent': 'PROBE', Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' },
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
            const contentType = res.headers['content-type'] || '';
            const jsonResponse = /^application\/(?:[\w.+-]*\+)?json(?:\s*;|$)/i.test(contentType);
            const htmlResponse = /^text\/html(?:\s*;|$)/i.test(contentType);
            const hint = profileMetadata.hintFor(site)?.followUp;
            if (status < 200 || status >= 300 || (!jsonResponse && !htmlResponse) ||
                (hint?.accountObject && !jsonResponse) || (hint?.page && !htmlResponse)) {
              res.resume();
              return finish(null);
            }
            const byteLimit = Math.min(plan.maxBytes, plan.headOnly ? MAX_HEAD_ONLY_BYTES : MAX_BYTES);
            const decoder = new StringDecoder('utf8');
            let body = '';
            let size = 0;
            res.on('data', chunk => {
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              const kept = bytes.subarray(0, Math.max(0, byteLimit - size));
              size += kept.length;
              body += decoder.write(kept);
              const headEnd = plan.headOnly ? /<\/head\s*>/i.exec(body) : null;
              if (headEnd) {
                body = body.slice(0, headEnd.index + headEnd[0].length);
                return finish({ body, contentType, url: safeProvenanceUrl(url.href),
                  requestUrl: safeProvenanceUrl(initial) });
              }
              if (plan.headOnly && size >= byteLimit) {
                body += decoder.end();
                return finish({ body, contentType, url: safeProvenanceUrl(url.href),
                  requestUrl: safeProvenanceUrl(initial) });
              }
              if (kept.length < bytes.length) return finish(null);
            });
            res.on('end', () => finish(res.complete ? {
              body: body + decoder.end(), contentType, url: safeProvenanceUrl(url.href),
              requestUrl: safeProvenanceUrl(initial),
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
      const catalogEntry = catalogSite(site);
      if (!catalogEntry) return result;
      const fields = configuredFields(site, env);
      const plan = profileMetadata.followUpPlan(site, username, result?.profile || null);
      if (!plan || !fields.length || site.engineId || result?.status !== 'found' ||
          result.resolvedBy === 'browser' || !stagingEnabled(env) || !permitted(site, username) ||
          signal?.aborted || profileCaptureDeniedHost(new URL(plan.url).hostname)) return result;
      const wanted = fields.filter(field => result.profile?.[field] === undefined);
      if (!wanted.length || requests >= MAX_SCAN_REQUESTS) return result;
      const page = await fetchPage(plan.url, site, username, signal, plan);
      if (!page || signal?.aborted || !stagingEnabled(env) || !permitted(site, username)) return result;
      if (site.name === 'Mastodon' && !mastodonLocalAccount(page.body, username)) return result;
      const merged = mergeFollowUpProfile(result, site, username, page);
      const additions = {};
      for (const field of wanted) {
        let value = merged.profile?.[field];
        let meta = merged.enrichment?.fields?.[field];
        if (site.name === 'Gravatar' && field === 'contactEmail') {
          value = publicGravatarEmail(page.body, username);
          meta = value ? {
            schema: 'account_json', epistemicState: 'observed',
            provenance: {
              source: { sourceId: site.sourceId || null, name: site.name, host: new URL(page.url).hostname },
              observedAt: new Date().toISOString(),
              fetchedAt: new Date().toISOString(),
            },
          } : null;
        }
        if (value === undefined || value === null || !meta) continue;
        const verification = verificationFor(site, field);
        additions[field] = {
          value,
          provenance: {
            ...(meta.provenance || {}),
            fetchedUrl: page.url,
            tier: 'follow_up',
            identityVerification: verification.identity,
            visibilityVerification: verification.visibility,
          },
        };
      }
      if (!Object.keys(additions).length) return result;
      const profile = { ...result.profile, ...Object.fromEntries(
        Object.entries(additions).map(([field, entry]) => [field, entry.value])) };
      const fetchedAt = new Date().toISOString();
      const prior = result.enrichment || merged.enrichment;
      const source = prior?.source || {};
      return {
        ...result,
        profile,
        enrichment: {
          ...(prior || {}),
          schemaVersion: 1,
          kind: 'profile_enrichment',
          verdictContribution: 'none',
          observedAt: prior?.observedAt || fetchedAt,
          fetchedAt: prior?.fetchedAt || fetchedAt,
          source: { ...source, sourceId: site.sourceId || source.sourceId || null,
            name: site.name, host: source.host || new URL(page.url).hostname,
            profileUrl: safeProvenanceUrl(catalogEntry.url.replace(/\{\}/g, encodeURIComponent(username))),
            fetchedUrl: page.url },
          fields: { ...prior?.fields, ...additions },
        },
      };
    } catch (_) { return result; }
  };
}

module.exports = {
  createScanFollowUp, createHostLimiter, stagingEnabled, safeTarget, configuredFields, sourceKey,
  fieldKey, verificationFor, publicGravatarEmail, catalogSite, safeProvenanceUrl,
  mastodonLocalAccount,
  MAX_SCAN_REQUESTS, MAX_HOST_REQUESTS, MAX_BYTES, TIMEOUT_MS,
};
