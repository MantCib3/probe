'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const zlib = require('node:zlib');
const profileMetadata = require('../profile-metadata');
const enrichment = require('./enrichment');
const { normalizeHandle, actorProfile, auditUrl, formerHandleClues } = require('./bluesky-plc');
const usernameRules = require('../username-rules');
const sourceRequestAdapter = require('../source-request-adapter');
const { TIMEOUT_MS, MAX_BODY, PROBE_READ_SAFETY_CEILING, LAB_RUNTIME_FINGERPRINT, isStagingDeployment } = require('./config');
const { delay } = require('./http-fetch');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { robotsAllows } = require('./engine-robots');
const {
  EngineSpacingError, classifyHttpStatus, createLedger, opaqueHostKey, readLedger, reconcileLedger,
} = require('./engine-ledger');
const { createLabBodyCapture } = require('./lab-body-capture');
const lichessLimiter = require('./lichess-limiter');
const { extractMetadata, MAX_HTML_BYTES } = require('./credit-capture');
const { createClue } = require('./clues');
const { captureEmptyReason, withArchiveTrace } = require('./capture-honesty');
const { load } = require('./html-query');
const { PROFILE_CAPTURE_DENIED_HOSTS } = require('./privacy-hosts');
const {
  manualResult, manualDeadlineResult, termsProhibitAutomation, inspectManualResponse,
  manualIdentityMarkerType, shellLoginOrChallenge,
} = require('./manual-attempt');
const { parseRobotsTxt } = require('./engine-robots');
const {
  AUTH_REDIRECT_PATTERNS, makeClassifiedResult, classify, redirectRetainsProfileIdentity,
  redirectIdentityMarkerMatches,
} = require('./classifier');

/* ── Profile details (found results only) ────────────────────────────── */
function profileCaptureDeniedHost(host) {
  const normalized = String(host || '').toLowerCase().replace(/\.$/, '');
  return [...PROFILE_CAPTURE_DENIED_HOSTS].some(denied => normalized === denied || normalized.endsWith(`.${denied}`));
}
const capturedBlueskyDids = new WeakMap();
const BLUESKY_PROFILE_TEMPLATE = 'https://bsky.app/profile/{}';
const BLUESKY_API_TEMPLATE = 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor={}';

function isBlueskySource(site) {
  return site?.name === 'Bluesky' && site.url === BLUESKY_PROFILE_TEMPLATE &&
    site.checkUrl === BLUESKY_API_TEMPLATE;
}

function sourceTemplateUrl(site, template, username) {
  const value = isBlueskySource(site) ? normalizeHandle(username) || username : username;
  return template.replace(/\{\}/g, encodeURIComponent(value));
}

function retainedProfileValue(field, value, profileValue) {
  if (JSON.stringify(value) === JSON.stringify(profileValue)) return true;
  return field === 'links' && Array.isArray(value) && value.length > 0 &&
    Array.isArray(profileValue) && value.every(link => profileValue.includes(link));
}

function instagramStructuredIdentity(site, username, body) {
  const text = Buffer.from(String(body || '')).subarray(0, MAX_BODY).toString('utf8');
  let expected;
  try { expected = new URL(sourceTemplateUrl(site, site.url, username)); } catch (_) { return false; }
  const sameProfile = value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash &&
        url.origin === expected.origin &&
        url.pathname.replace(/\/+$/, '').toLowerCase() === expected.pathname.replace(/\/+$/, '').toLowerCase();
    } catch (_) { return false; }
  };
  const exactHandle = value => typeof value === 'string' &&
    value.trim().replace(/^@/, '').toLowerCase() === String(username).toLowerCase();
  const $ = load(text);
  const tags = $('meta').toArray().map(node => {
    const tag = $(node);
    return [String(tag.attr('property') || tag.attr('name') || '').toLowerCase(), tag.attr('content') || ''];
  });
  const values = name => tags.filter(([key]) => key === name).map(([, value]) => value);
  const urls = values('og:url');
  const types = values('og:type');
  const escaped = String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const handle = new RegExp(`\\(@${escaped}\\)`, 'i');
  if (urls.length && urls.every(sameProfile) && types.length &&
      types.every(type => type.trim().toLowerCase() === 'profile') &&
      [...values('og:title'), ...values('og:description')].some(value => handle.test(value))) return true;

  const matches = node => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const types = [].concat(node['@type'] || []);
    if (!types.some(type => typeof type === 'string' && type.toLowerCase() === 'person')) return false;
    const handles = [node.username, node.handle, node.alternateName].filter(value => typeof value === 'string');
    const urls = [node.url, node.profile_url, node.profileUrl].filter(value => typeof value === 'string');
    return handles.length && handles.every(exactHandle) && urls.length && urls.every(sameProfile);
  };
  for (const script of $('script').toArray().slice(0, 100)) {
    const type = String($(script).attr('type') || '').toLowerCase().split(';')[0].trim();
    if (type !== 'application/ld+json') continue;
    try { if (matches(JSON.parse($(script).text()))) return true; } catch (_) { /* Ignore incomplete JSON. */ }
  }
  return false;
}

function xOembedProfile(site, username, body, fetchedUrl) {
  if (site.name !== 'X (Twitter)') return null;
  let endpoint, expectedEndpoint, data;
  try {
    endpoint = new URL(fetchedUrl);
    expectedEndpoint = new URL(sourceTemplateUrl(site, site.checkUrl, username));
    if (endpoint.href !== expectedEndpoint.href || endpoint.origin !== 'https://publish.x.com') return null;
    data = JSON.parse(body);
  } catch (_) { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.provider_name !== 'X' ||
      typeof data.author_url !== 'string' || typeof data.author_name !== 'string') return null;
  try {
    const author = new URL(data.author_url);
    if (author.protocol !== 'https:' || author.username || author.password || author.port || author.search || author.hash ||
        !['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(author.hostname.toLowerCase()) ||
        !new RegExp(`^/${username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?$`, 'i').test(author.pathname)) return null;
  } catch (_) { return null; }
  const profile = {};
  const fields = {};
  const name = profileMetadata.cleanDisplayName(site, username, data.author_name);
  if (name) {
    profile.name = name;
    fields.name = { schema: 'account_json', epistemicState: 'observed', fieldPath: 'author_name' };
  }
  if (typeof data.thumbnail_url === 'string') {
    try {
      const thumbnail = new URL(data.thumbnail_url);
      if (thumbnail.protocol === 'https:' && !thumbnail.username && !thumbnail.password &&
          !isBlockedHost(thumbnail.hostname) && !profileCaptureDeniedHost(thumbnail.hostname)) {
        profile.picture = thumbnail.href;
        fields.picture = { schema: 'account_json', epistemicState: 'observed', fieldPath: 'thumbnail_url' };
      }
    } catch (_) { /* Unsafe or malformed thumbnails are omitted. */ }
  }
  return Object.keys(profile).length ? { profile, fields } : null;
}

function withProfile(result, site, username, body, contentType, fetchedUrl, truncated = false) {
  const withAttempt = (value, attempt) => isStagingDeployment() && value
    ? { ...value, captureAttempt: attempt } : value;
  if (!result || result.status !== 'found') return result;
  if (!body) return withAttempt(result, { attempted: false, reason: 'no_body' });
  try {
    if ([site.url, site.urlMain, site.apiUrl, site.checkUrl, fetchedUrl].some(url => {
      try { return profileCaptureDeniedHost(new URL(url).hostname); } catch (_) { return false; }
    })) return withAttempt(result, { attempted: false, reason: 'privacy_restricted' });
    let did = null;
    try {
      const url = new URL(fetchedUrl);
      if (isBlueskySource(site) &&
          url.protocol === 'https:' && url.host === 'public.api.bsky.app' &&
          url.pathname === '/xrpc/app.bsky.actor.getProfile' &&
          url.searchParams.get('actor') === normalizeHandle(username)) {
        const json = actorProfile(body, username);
        if (json && auditUrl(json.did)) did = json.did;
      }
    } catch (_) { /* No usable captured DID. */ }
    let details;
    let extracted;
    const xApiResponse = site.name === 'X (Twitter)' && site.checkUrl &&
      fetchedUrl === sourceTemplateUrl(site, site.checkUrl, username);
    const xProfile = xApiResponse ? xOembedProfile(site, username, body, fetchedUrl) : null;
    if (xApiResponse && !xProfile) return result;
    if (site.engineId) {
      if (!result.reasonCodes?.includes('engine_json_identity_match')) {
        return withAttempt(result, { attempted: false, reason: 'engine_resolved' });
      }
      details = profileMetadata.extractEngineProfile(site, username, body, fetchedUrl);
    } else {
      extracted = profileMetadata.extractProfileWithProvenance(site, username, body, contentType, fetchedUrl);
      details = profileMetadata.extractProfileDetails(site, username, body, contentType, fetchedUrl);
    }
    if (xProfile) {
      extracted ||= { profile: {}, fields: {} };
      extracted.profile = { ...(extracted.profile || {}), ...xProfile.profile };
      extracted.fields = { ...(extracted.fields || {}), ...xProfile.fields };
    }
    if (site.name === 'Keybase' && !isStagingDeployment()) {
      if (extracted?.profile) delete extracted.profile.keybaseProofs;
      if (extracted?.fields) delete extracted.fields.keybaseProofs;
      if (details?.profile) delete details.profile.keybaseProofs;
      if (details?.provenance) delete details.provenance.keybaseProofs;
    }
    let profile = details?.profile || extracted?.profile
      ? { ...(details?.profile || {}), ...(extracted?.profile || {}) } : null;
    if (details?.provenance?.links) profile.links = details.profile.links;
    const provenance = Object.fromEntries(Object.entries(details?.provenance || {})
      .filter(([field]) => JSON.stringify(profile?.[field]) === JSON.stringify(details.profile[field])));
    if (xProfile?.profile.name && profile.name === xProfile.profile.name) {
      provenance.name = { kind: 'extracted', schema: 'account_json' };
    }
    if (xProfile?.profile.picture && profile.picture === xProfile.profile.picture) {
      provenance.picture = { kind: 'extracted', schema: 'account_json' };
    }
    if (profile && !profile.name && result.displayName) {
      const name = profileMetadata.cleanDisplayName(site, username, result.displayName);
      if (name) { profile.name = name; provenance.name = { kind: 'extracted', schema: 'html_title' }; }
    }
    let captureMetadata;
    // Reuse only the actual profile HTML, not a check endpoint or redirect.
    if (!site.engineId && result.statusCode >= 200 && result.statusCode < 300 &&
        /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType || '')) {
      try {
        const actual = new URL(fetchedUrl);
        const target = new URL(result.url);
        if (!actual.username && !actual.password && actual.href === target.href) {
          const captured = extractMetadata(Buffer.from(body).subarray(0, MAX_HTML_BYTES).toString('utf8'), target.href);
          if (captured.title || captured.description || captured.ogTitle) {
            captureMetadata = Object.fromEntries(Object.entries(captured).map(([key, value]) =>
              [key, typeof value === 'string' && key !== 'url' && key !== 'capturedAt' ? value.slice(0, 1000) : value]));
          }
        }
      } catch (_) { /* A missing or invalid response URL is not reusable. */ }
    }
    const fields = Object.fromEntries(Object.entries(extracted?.fields || {})
      .filter(([field]) => retainedProfileValue(field, extracted.profile[field], profile?.[field])));
    const formerHandleClues = profileMetadata.extractFormerHandles(site, username, body).map(item =>
      createClue({
        kind: 'former_username',
        epistemicState: 'observed',
        target: { handle: username, sourceId: site.sourceId || result.sourceId || site.name },
        payload: {
          formerHandle: item.formerHandle,
          proofLevel: 'snippet_only',
          sourceName: site.name,
          fieldPath: item.fieldPath,
          profileUrl: result.url || fetchedUrl,
          ...(item.firstSeen ? { firstSeen: item.firstSeen } : {}),
          ...(item.superseded ? { superseded: item.superseded } : {}),
          ...(item.changedAt ? { changedAt: item.changedAt } : {}),
          caveat: 'Source-reported previous name; current holder is unknown and may be someone else.',
        },
        provenance: {
          sourceUrl: fetchedUrl,
          observedAt: new Date().toISOString(),
          extractionMethod: `profile_body:${item.fieldPath}`,
          ...(item.firstSeen ? { validFrom: item.firstSeen } : {}),
          ...(item.superseded ? { validTo: item.superseded } : {}),
        },
      })).filter(Boolean);
    const envelope = extracted && enrichment.buildEnrichment({
      site, username, profile: extracted.profile, fields,
      metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
      fetchedUrl, evidence: {
        ...(result.evidence || {}),
        sourceId: result.sourceId ?? (result.provenance?.source?.sourceId ?? null),
      },
    });
    let captured = profile || captureMetadata || formerHandleClues.length ? {
      ...result,
      ...(profile ? { profile } : {}),
      ...(Object.keys(provenance).length ? { profileProvenance: provenance } : {}),
      ...(envelope ? { enrichment: envelope } : {}),
      ...(captureMetadata ? { captureMetadata } : {}),
      ...(formerHandleClues.length ? { clues: [...(result.clues || []), ...formerHandleClues] } : {}),
    } : result;
    if (isStagingDeployment()) {
      const hint = profileMetadata.hintFor(site);
      const html = (!contentType || /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType)) &&
        !/^[\s]*[\[{]/.test(body);
      const discourse = [site.apiUrl, site.checkUrl].some(url =>
        typeof url === 'string' && /\/u\/\{\}\.json(?:[?#]|$)/i.test(url));
      const jsonRules = Object.values(hint?.fields || {}).some(rules =>
        Array.isArray(rules) && rules.some(rule => ['json_api', 'account_json'].includes(rule?.schema)));
      captured = withAttempt(captured, { attempted: true,
        rulesAvailable: Boolean(site.engineId || html || jsonRules ||
          hint?.followUp?.accountObject || discourse), truncated });
    }
    if (did) capturedBlueskyDids.set(captured, did);
    return captured;
  } catch (_) {
    return withAttempt(result, { attempted: false, reason: 'extraction_error' });
  }
}

async function withBlueskyPlcClues(result, site, username, signal, fetch) {
  const did = result && capturedBlueskyDids.get(result);
  if (!did || result.status !== 'found') return result;
  const clues = await formerHandleClues({
    did, username, sourceId: site.sourceId || site.id || 'Bluesky', signal, ...(fetch ? { fetch } : {}),
  });
  return clues.length ? { ...result, clues: [...(result.clues || []), ...clues] } : result;
}

const FOLLOW_UP_TIMEOUT_MS = 5000;
const FOLLOW_UP_MAX_HOPS = 3;

/* One GET for profile details a source's scan page cannot supply (its
 * profile page, or a public data feed). Runs only after a found verdict, never
 * changes that verdict, and gives up quietly on any error, block or timeout. */
function fetchFollowUpPage(site, plan, signal) {
  const crawlerUA = site.engineId ? 'PROBE' : null;
  const cookieJars = new Map();
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      resolve(value);
    };
    const controller = new AbortController();
    const abort = () => { controller.abort(); done(null); };
    const timer = setTimeout(abort, FOLLOW_UP_TIMEOUT_MS);
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
    }
    const get = (url, hops) => {
      let parsed;
      try { parsed = new URL(url); } catch (_) { return done(null); }
      if (parsed.protocol !== 'https:') return done(null);
      // IP literals never reach a DNS lookup, so the guard's lookup alone
      // cannot stop a follow-up to a private address: refuse up front.
      if (isBlockedHost(parsed.hostname)) return done(null);
      scheduleHostRequest(parsed.hostname, () => {
        if (settled) return;
        const req = https.request(makeReqOptions(parsed, crawlerUA, cookieJars, controller.signal), res => {
          updateCookieJar(cookieJarFor(cookieJars, parsed.hostname), res.headers['set-cookie']);
          const sc = res.statusCode;
          if (sc >= 300 && sc < 400 && res.headers.location && hops < FOLLOW_UP_MAX_HOPS) {
            res.resume();
            let next;
            try { next = new URL(res.headers.location, url).href; } catch (_) { return done(null); }
            return get(next, hops + 1);
          }
          if (sc < 200 || sc >= 300) { res.resume(); return done(null); }
          let body = '';
          let bytesRead = 0;
          let bodyFinished = false;
          const decoder = new StringDecoder('utf8');
          const finishBody = () => {
            if (bodyFinished) return;
            body += decoder.end();
            bodyFinished = true;
          };
          res.on('data', chunk => {
            if (bodyFinished) return;
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const remaining = Math.max(0, plan.maxBytes - bytesRead);
            const kept = bytes.subarray(0, remaining);
            bytesRead += kept.length;
            body += decoder.write(kept);
            const headEnd = plan.headOnly ? /<\/head\s*>/i.exec(body) : null;
            if (headEnd) {
              body = body.slice(0, headEnd.index + headEnd[0].length);
              bodyFinished = true;
              res.destroy();
            } else if (bytesRead >= plan.maxBytes || kept.length < bytes.length) {
              finishBody();
              res.destroy();
            }
          });
          res.on('close', () => {
            finishBody();
            done({ body, contentType: res.headers['content-type'] || '', url, requestUrl: plan.url });
          });
          res.on('error', () => done(null));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', () => done(null));
        req.end();
      });
    };
    get(plan.url, 0);
  });
}

async function withFollowUpProfile(result, site, username, signal) {
  if (!result || result.status !== 'found' || result.resolvedBy === 'browser' || site.engineId) return result;
  const plan = profileMetadata.followUpPlan(site, username, result.profile);
  if (!plan) return result;
  const page = await fetchFollowUpPage(site, plan, signal).catch(() => null);
  if (!page) return result;
  return mergeFollowUpProfile(result, site, username, page);
}

function mergeFollowUpProfile(result, site, username, page) {
  const extra = profileMetadata.mergeFollowUpWithProvenance(
    site, username, result.profile || null, page.body, page.contentType, page.url, page.requestUrl || page.url);
  if (!extra) return result;
  if (site.name === 'Keybase' && !isStagingDeployment()) {
    delete extra.profile.keybaseProofs;
    delete extra.fields.keybaseProofs;
  }
  const added = enrichment.buildEnrichment({
    site, username, profile: extra.profile, fields: extra.fields, fetchedUrl: page.url,
    metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
    evidence: { sourceId: result.sourceId ?? result.provenance?.source?.sourceId ?? null },
  });
  let envelope = result.enrichment;
  if (added) {
    envelope = envelope ? { ...envelope, fields: { ...added.fields, ...envelope.fields } } : added;
  }
  if (envelope) {
    envelope = { ...envelope, fields: Object.fromEntries(Object.entries(envelope.fields)
      .filter(([field, entry]) => retainedProfileValue(field, entry.value, extra.profile[field]))) };
  }
  return { ...result, profile: extra.profile, ...(envelope ? { enrichment: envelope } : {}) };
}
/* ── Single-site probe (follows redirects up to MAX_REDIRECT_HOPS) ─────── */
const MAX_REDIRECT_HOPS = 3;
const MAX_TRANSIENT_RETRIES = 1;
const HOST_REQUEST_INTERVAL_MS = 250;
const ENGINE_HOST_REQUEST_INTERVAL_MS = 1100;
const hostNextRequestAt = new Map();
const githubRequestStates = new WeakMap();
let stackExchangeActive = false;
let stackExchangeBackoffUntil = 0;
const GITHUB_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND',
  'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ECONNABORTED']);

function isGithubApiRequest(site, parsed, username) {
  return site.name === 'GitHub' && site.url === 'https://github.com/{}' &&
    site.apiUrl === 'https://api.github.com/users/{}' &&
    parsed.protocol === 'https:' && parsed.host === 'api.github.com' &&
    parsed.pathname === `/users/${encodeURIComponent(username)}`;
}

function scheduleHostRequest(hostname, task, minIntervalMs = HOST_REQUEST_INTERVAL_MS) {
  const now = Date.now();
  const runAt = Math.max(now, hostNextRequestAt.get(hostname) || 0);
  hostNextRequestAt.set(hostname, runAt + minIntervalMs);
  if (runAt === now) task();
  else setTimeout(task, runAt - now);
}

function observeStackExchangeBackoff(site, body, headers) {
  if (site.identityList !== 'stackexchange-users') return;
  let seconds;
  try { seconds = JSON.parse(body).backoff; } catch (_) { /* no usable JSON */ }
  if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0) {
    stackExchangeBackoffUntil = Math.max(stackExchangeBackoffUntil, Date.now() + seconds * 1000);
  }
  const retryMs = requestedRetryDelayMs(headers || {});
  if (retryMs > 0) stackExchangeBackoffUntil = Math.max(stackExchangeBackoffUntil, Date.now() + retryMs);
}

function runStackExchangeProbe(site, username, signal, execute) {
  if (site.identityList !== 'stackexchange-users' || site.undetectable) return execute();
  if (stackExchangeActive || Date.now() < stackExchangeBackoffUntil) {
    return Promise.resolve({
      name: site.name, category: site.category, url: sourceTemplateUrl(site, site.url, username),
      status: 'blocked', statusCode: 0, reasonCodes: ['stackexchange_backoff'],
    });
  }
  stackExchangeActive = true;
  return Promise.resolve().then(() => signal?.aborted ? {
    name: site.name, category: site.category, url: sourceTemplateUrl(site, site.url, username),
    status: 'timeout', statusCode: 0,
  } : execute()).finally(() => { stackExchangeActive = false; });
}

// A source asking for a longer pause gets one: no early retry inside this
// scan (the source cooldown then avoids hammering it across scans).
function requestedRetryDelayMs(headers) {
  const retryAfter = headers['retry-after'];
  if (!retryAfter) return 0;
  const seconds = Number(retryAfter);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

function retryDelayMs(headers, attempt) {
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const retryAt = Date.parse(retryAfter);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : retryAt - Date.now();
    if (Number.isFinite(delay) && delay >= 0) return Math.min(delay, 5000);
  }
  return 750 * (attempt + 1);
}

function updateCookieJar(cookieJar, setCookieHeaders) {
  for (const header of setCookieHeaders || []) {
    const pair = String(header).split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator > 0) cookieJar.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
  }
}

function cookieJarFor(cookieJars, hostname) {
  if (!cookieJars.has(hostname)) cookieJars.set(hostname, new Map());
  return cookieJars.get(hostname);
}

function makeReqOptions(parsed, overrideUA, cookieJars, signal, requestConfig = { method: 'GET', headers: {} }) {
  const reqConfig = requestConfig || { method: 'GET', headers: {} };
  const ua = overrideUA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  const cookies = [...cookieJarFor(cookieJars, parsed.hostname)].map(([name, value]) => `${name}=${value}`).join('; ');
  const headers = {
    'User-Agent'               : ua,
    'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language'          : 'en-US,en;q=0.9',
    'Referer'                  : `${parsed.protocol}//${parsed.host}/`,
    'Cache-Control'            : 'max-age=0',
    'Connection'               : 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest'           : 'document',
    'Sec-Fetch-Mode'           : 'navigate',
    'Sec-Fetch-Site'           : 'same-origin',
    'Sec-Fetch-User'           : '?1',
    'sec-ch-ua'                : '"Chromium";v="126", "Google Chrome";v="126", "Not-A.Brand";v="8"',
    'sec-ch-ua-mobile'         : '?0',
    'sec-ch-ua-platform'       : '"Windows"',
    ...(cookies ? { 'Cookie': cookies } : {}),
  };
  for (const [name, value] of Object.entries(reqConfig.headers || {})) {
    for (const existingName of Object.keys(headers)) {
      if (existingName.toLowerCase() === name) delete headers[existingName];
    }
    headers[name] = value;
  }
  // A non-browser User-Agent must not carry browser-only client hints:
  // that combination is incoherent and itself a bot signal.
  const finalUA = Object.entries(headers).find(([name]) => name.toLowerCase() === 'user-agent')?.[1] || '';
  if (!/^Mozilla\//.test(finalUA)) {
    for (const name of Object.keys(headers)) {
      if (/^(sec-ch-ua|sec-fetch-|upgrade-insecure-requests$)/i.test(name)) delete headers[name];
    }
  }
  // Credentials attach only to their reviewed HTTPS host, so a redirect to
  // any other host can never receive them.
  const credential = reqConfig.credential;
  if (credential && credential.header && parsed.protocol === 'https:' && parsed.hostname === credential.host) {
    headers[credential.header] = credential.scheme ? `${credential.scheme} ${credential.value}` : credential.value;
  }
  return {
    hostname: parsed.hostname,
    port    : parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path    : parsed.pathname + parsed.search,
    method  : reqConfig.method || 'GET',
    headers,
    timeout: TIMEOUT_MS,
    // SSRF guard: resolve through publicLookup, which rejects private or
    // non-routable addresses at DNS time. agent: false is load-bearing
    // here, not a tuning choice — on Node 24 the default global agent
    // never invokes a custom lookup function, so without it the guard
    // would be silently skipped. Each request gets a fresh agent (no
    // connection pooling) in exchange for the guard actually running.
    lookup: publicLookup,
    agent: false,
    ...(signal ? { signal } : {}),
  };
}

function doRequest(site, username, origUrl, url, hops, finish, attempt = 0, cookieJars = new Map(), signal, requestState = null, capture = null, batteryRequest = false, requestGuard = null, manualRequest = null) {
  const deliver = finish;
  let completed = false;
  let engineHostKey = null;
  finish = result => {
    if (completed) return;
    completed = true;
    if (capture) capture.select(result);
    deliver(result);
  };
  if (signal?.aborted) {
    return finish({ name: site.name, category: site.category, url: origUrl, status: 'timeout', statusCode: 0 });
  }
  let parsed;
  try { parsed = new URL(url); }
  catch (_) { return finish({ name: site.name, category: site.category, url: origUrl, status: 'error', statusCode: 0 }); }
  if (site.engineId) engineHostKey = opaqueHostKey(parsed.hostname);

  const mod  = parsed.protocol === 'https:' ? https : http;
  const base = { name: site.name, category: site.category, url: origUrl };
  let continued = false;
  const finishResponse = (result, body, contentType, truncated = false) => {
    if (completed || continued) return;
    observeStackExchangeBackoff(site, body, responseState?.headers);
    if (site.engineId && !batteryRequest) {
      const statusClass = result.status === 'blocked' ? 'challenge'
        : classifyHttpStatus(Number(result.statusCode) || 0);
      if (!finishEngineAttempt(statusClass, Number(result.statusCode) || 0)) {
        return finish({ ...base, status: 'error', statusCode: result.statusCode || 0, reasonCodes: ['engine_ledger_write_failed'] });
      }
    }
    if (!manualRequest && !batteryRequest && !signal?.aborted && responseState?.complete &&
        !responseState.headers['retry-after'] &&
        isGithubApiRequest(site, parsed, username) && result.status === 'unknown' &&
        result.statusCode >= 500 && result.statusCode <= 599 &&
        classify(site, username, origUrl, 200, responseState.headers, body, 'http').status === 'found') {
      continued = true;
      const state = githubRequestStates.get(requestConfig) || { retries: 0 };
      if (state.retries < 1) {
        state.retries++;
        githubRequestStates.set(requestConfig, state);
        return doRequest(site, username, origUrl, url, hops, finish, attempt, cookieJars, signal, requestConfig, capture, batteryRequest, requestGuard, manualRequest);
      }
      return githubProfileFallback();
    }
    // Identity is judged against the URL PROBE actually requested (an API
    // endpoint when configured), not the profile link shown to users.
    const requestedTemplate = site.apiUrl || site.checkUrl || site.url;
    const requestedUrl = sourceTemplateUrl(site, requestedTemplate, username);
    if (site.name === 'Instagram' && result.statusCode >= 200 && result.statusCode < 300 &&
        shellLoginOrChallenge(body)) {
      return finish(makeClassifiedResult({
        ...base, statusCode: result.statusCode, detectionMethod: result.detectionMethod, bodyHash: result.bodyHash,
      }, 'blocked', ['instagram_login_or_challenge'], 0.9));
    }
    const engineIdentityProven = site.engineId &&
      result.reasonCodes && result.reasonCodes.some(reason =>
        ['engine_json_identity_match', 'engine_exact_member_link'].includes(reason));
    if (result.status === 'found' && hops > 0 && !engineIdentityProven &&
        !redirectRetainsProfileIdentity(requestedUrl, url, username)) {
      if (redirectIdentityMarkerMatches(site, username, body, MAX_BODY)) {
        const reasonCodes = [...(result.reasonCodes || []), 'site_redirect_identity_marker'];
        const proven = { ...result, reasonCodes, ...(result.evidence ? { evidence: { ...result.evidence, reasons: reasonCodes } } : {}) };
        return finish(batteryRequest ? proven : withProfile(proven, site, username, body, contentType, url, truncated));
      }
      return finish(makeClassifiedResult({
        ...base,
        statusCode: result.statusCode,
        detectionMethod: result.detectionMethod,
        bodyHash: result.bodyHash,
      }, 'unknown', ['redirect_profile_identity_lost'], 0.3));
    }
    if (site.name === 'Instagram' && result.status === 'found' &&
        result.reasonCodes?.includes('site_expected_status')) {
      if (manualIdentityMarkerType(site, username, body, contentType, url) !== 'profile_username_meta' &&
          !instagramStructuredIdentity(site, username, body)) {
        return finish(makeClassifiedResult({
          ...base, statusCode: result.statusCode, detectionMethod: result.detectionMethod, bodyHash: result.bodyHash,
        }, 'unknown', ['instagram_profile_identity_unconfirmed'], 0.3));
      }
      result = makeClassifiedResult({
        ...base, statusCode: result.statusCode, detectionMethod: result.detectionMethod, bodyHash: result.bodyHash,
      }, 'found', ['instagram_profile_identity_match'], 0.9);
    }
    if (site.name === 'Threads' && result.status === 'found' &&
        typeof site.positiveMsg === 'string' && body.includes(site.positiveMsg)) {
      result = { ...result, evidenceSignal: 'threads_og_type_profile' };
    }
    finish(batteryRequest ? result : withProfile(result, site, username, body, contentType, url, truncated));
  };
  const finishManualResponse = response => {
    try { finish(manualRequest.onResponse(response)); }
    catch (_) { finish({ ...base, status: 'unknown', statusCode: Number(response.statusCode) || 0 }); }
  };
  let requestConfig;
  try {
    requestConfig = requestState || sourceRequestAdapter.buildRequest(site, username);
    if (!requestState && site.resolvedCredential) {
      Object.defineProperty(requestConfig, 'credential', { value: site.resolvedCredential, enumerable: false });
    }
  } catch (error) {
    console.error('[source-request] Invalid request configuration; details withheld.');
    return finish({ ...base, status: 'error', statusCode: 0, reasonCodes: ['invalid_source_request'] });
  }
  const crawlerUA = site.engineId ? 'PROBE' : manualRequest ? 'PROBE/1.0 (+https://usernameprobe.com)' : null;
  let responseState = null;
  let fallbackStarted = false;
  const githubProfileFallback = () => {
    if (completed || fallbackStarted || signal?.aborted) return;
    fallbackStarted = true;
    const fallbackConfig = { method: 'GET', headers: {}, body: null };
    githubRequestStates.set(fallbackConfig, { fallback: true });
    return doRequest(site, username, origUrl, origUrl, 0, finish, 0, new Map(), signal, fallbackConfig, capture, false, requestGuard, manualRequest);
  };
  let reserveGuardedRequest = null;
  let engineLedger = null;
  let engineAttemptId = null;
  let engineAttemptComplete = false;
  const finishEngineAttempt = (statusClass, statusCode) => {
    if (!engineAttemptId || engineAttemptComplete) return true;
    try {
      engineLedger.finishAttempt({
        attemptId: engineAttemptId,
        runId: site.engineRunId,
        instanceId: site.engineInstanceId,
        engineId: site.engineId,
        operation: 'search',
        round: 0,
        controlSlot: 0,
        statusClass,
        statusCode,
        hostKey: engineHostKey,
      });
      engineAttemptComplete = true;
      return true;
    } catch (error) {
      console.error('[engine-egress] Could not persist engine outcome; details withheld.');
      return false;
    }
  };

  const startRequest = (spacingRetried = false) => {
  if (signal?.aborted) return finish({ ...base, status: 'timeout', statusCode: 0 });
  if (reserveGuardedRequest) {
    try { reserveGuardedRequest(); reserveGuardedRequest = null; }
    catch (error) {
      return finish({ ...base, status: 'unknown', statusCode: 0,
        reasonCodes: [error.code || 'staging_guard_failed'] });
    }
  }
  if (site.engineId && !robotsAllows(site.engineRobotsPolicy, url)) {
    return finish({ ...base, status: 'unknown', statusCode: 0, reasonCodes: ['engine_robots_policy_missing_or_disallowed'] });
  }
  // SSRF guard, applied on every hop (each redirect re-enters doRequest):
  // IP literals never reach a DNS lookup, so the guard's lookup alone
  // cannot stop them — refuse up front, before any socket is opened.
  // Hostnames go on to resolve through publicLookup (see makeReqOptions).
  if (isBlockedHost(parsed.hostname)) {
    return finish({ ...base, status: 'error', statusCode: 0, reasonCodes: ['private_address_blocked'] });
  }
  if (site.engineId && !batteryRequest) {
    try {
      engineLedger = createLedger(site.engineLedgerPath, {
        maxPerInstance: 100,
        maxTotalPerDay: site.engineAttemptCap,
        attemptCap: Math.min(4, site.engineAttemptCap),
      });
      engineAttemptId = engineLedger.startAttempt({
        runId: site.engineRunId,
        instanceId: site.engineInstanceId,
        engineId: site.engineId,
        operation: 'search',
        round: 0,
        controlSlot: 0,
        hostKey: engineHostKey,
      });
    } catch (error) {
      if (error instanceof EngineSpacingError && !spacingRetried) {
        const retry = () => {
          signal?.removeEventListener('abort', abortRetry);
          startRequest(true);
        };
        const abortRetry = () => {
          clearTimeout(timer);
          finish({ ...base, status: 'timeout', statusCode: 0 });
        };
        const timer = setTimeout(retry, error.retryAfterMs);
        signal?.addEventListener('abort', abortRetry, { once: true });
        if (signal?.aborted) abortRetry();
        return;
      }
      console.error('[engine-egress] Pausing engine; details withheld.');
      return finish({ ...base, status: 'error', statusCode: 0, reasonCodes: ['engine_egress_paused'] });
    }
  }
  const requestOptions = makeReqOptions(parsed, crawlerUA, cookieJars, signal, requestConfig);
  if (batteryRequest && (requestOptions.method !== 'GET' ||
      Object.entries(requestOptions.headers).some(([name, value]) =>
        /^(authorization|proxy-authorization|cookie)$/i.test(name) ||
        (/^user-agent$/i.test(name) && value !== 'PROBE')))) {
    return finish({ ...base, status: 'error', statusCode: 0, reasonCodes: ['engine_unsafe_request'] });
  }
  if (manualRequest?.onStart) {
    try { manualRequest.onStart(url); } catch (_) { /* Reporting cannot prevent a request. */ }
  }
  const req = mod.request(requestOptions, (res) => {
    const sc      = res.statusCode;
    const headers = res.headers;
    if (site.identityList === 'stackexchange-users') observeStackExchangeBackoff(site, '', headers);
    if (lichessLimiter.isLichess(site) && parsed.hostname === 'lichess.org') {
      lichessLimiter.observe(sc, requestedRetryDelayMs(headers));
    }
    if (site.engineId && sc !== 200 && !finishEngineAttempt(classifyHttpStatus(sc), sc)) {
      res.resume();
      return finish({ ...base, status: 'error', statusCode: sc, reasonCodes: ['engine_ledger_write_failed'] });
    }
    responseState = { statusCode: sc, headers, body: '' };
    if (capture) capture.observe(res);
    updateCookieJar(cookieJarFor(cookieJars, parsed.hostname), headers['set-cookie']);

    if (sc >= 301 && sc <= 308 && site.notFoundStatus !== undefined && sc === site.notFoundStatus) {
      res.resume();
      return finish({ ...base, status: 'not_found', statusCode: sc, reasonCodes: ['site_specific_not_found_status'] });
    }

    if (!site.engineId && site.identityList !== 'stackexchange-users' && !isGithubApiRequest(site, parsed, username) &&
        !manualRequest && !(lichessLimiter.isLichess(site) && sc === 429) &&
        (sc === 429 || sc === 502 || sc === 503 || sc === 504) && attempt < MAX_TRANSIENT_RETRIES &&
        requestedRetryDelayMs(headers) <= 5000) {
      res.resume();
      const retry = () => {
        signal?.removeEventListener('abort', abortRetry);
        doRequest(site, username, origUrl, url, hops, finish, attempt + 1, cookieJars, signal, requestConfig, capture, batteryRequest, requestGuard, manualRequest);
      };
      const abortRetry = () => { clearTimeout(timer); finish({ ...base, status: 'timeout', statusCode: 0 }); };
      const jitter = lichessLimiter.isLichess(site) ? Math.floor(Math.random() * 250) : 0;
      const timer = setTimeout(retry, retryDelayMs(headers, attempt) + jitter);
      signal?.addEventListener('abort', abortRetry, { once: true });
      if (signal?.aborted) abortRetry();
      return;
    }

    // ── Handle redirects ───────────────────────────────────────────────
    if (sc >= 301 && sc <= 308) {
      res.resume(); // drain to free socket

      if (manualRequest) {
        return finishManualResponse({
          statusCode: sc, headers, body: '', complete: true, contentType: headers['content-type'] || '',
          url, redirected: true,
        });
      }

      if (githubRequestStates.get(requestConfig)?.fallback) {
        return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: ['github_profile_redirect_unconfirmed'] });
      }

      if (batteryRequest) {
        return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: ['engine_battery_redirect_held'] });
      }

      // A redirected list API answers nothing about the name.
      if (site.identityList) {
        return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: ['stackexchange_api_error'] });
      }

      const locRaw = headers['location'];
      const redirect = sourceRequestAdapter.inspectRedirectLocation(locRaw, url);
      if (!redirect.valid) {
        return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: [redirect.reason] });
      }
      const absLoc = redirect.url;
      const loc = absLoc.toLowerCase();
      if (requestGuard?.sameOriginRedirects && new URL(absLoc).origin !== new URL(url).origin) {
        return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: ['redirect_authority_refused'] });
      }
      if (site.engineId && new URL(absLoc).origin !== new URL(origUrl).origin) {
        return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: ['engine_cross_origin_redirect_held'] });
      }

      // A challenge destination is explicit blocking evidence, not evidence that the profile exists.
      if (loc.includes('.within.website') || /\/cdn-cgi\/challenge(?:[/?#]|$)/.test(loc) ||
          loc.includes('/_/challenge') || loc.includes('verify-browser') || loc.includes('bot-check') ||
          (site.name === 'Instagram' && /^\/challenge(?:\/|$)/i.test(new URL(absLoc).pathname))) {
        return finish({ ...base, status: 'blocked', statusCode: sc, reasonCodes: ['redirect_bot_challenge'] });
      }

      if (AUTH_REDIRECT_PATTERNS.some(p => loc.includes(p))) {
        const authStatus = site.name === 'Instagram' ? 'blocked' : site.authRedirectMeansFound === true ? 'found'
          : site.authRedirectMeansNotFound === true ? 'not_found' : 'unknown';
        const reasonCode = authStatus === 'found' ? 'site_auth_redirect_found'
          : authStatus === 'not_found' ? 'site_auth_redirect_not_found'
            : authStatus === 'blocked' ? 'instagram_login_or_challenge' : 'redirect_auth_login';
        return finish({
          ...base,
          status: authStatus,
          statusCode: sc,
          reasonCodes: [reasonCode],
        });
      }
      // Reviewed exception: on this source only existing accounts redirect
      // (e.g. a publication moving to its custom domain); missing names 404.
      if (site.redirectMeansFound === true && hops === 0) {
        return finish({ ...base, status: 'found', statusCode: sc, reasonCodes: ['site_redirect_found'],
          confidence: 0.9, confidenceKind: 'uncalibrated_evidence_strength_bucket' });
      }
      // Redirect to domain root (no sub-path) → user doesn't exist, unless
      // the username is encoded in the hostname and only the protocol changed.
      try {
        const absURL = new URL(locRaw, url);
        const profileIsHostBased = parsed.pathname === '/' && !parsed.search;
        if (absURL.pathname === '/' && !absURL.search && !profileIsHostBased) {
          const foundOnly = site.engineMode === 'found-only';
          return finish({
            ...base,
            status: foundOnly ? 'unknown' : 'not_found',
            statusCode: sc,
            reasonCodes: [foundOnly ? 'engine_ambiguous_redirect' : 'redirect_to_site_root'],
          });
        }
        // Redirect to /404 or /not-found path → user doesn't exist
        if (/\/(404|not[-_]?found|account[-_]?deleted|deleted[-_]?account|user[-_]?not[-_]?found|no[-_]?user)(\/|$)/i.test(absURL.pathname)) {
          const foundOnly = site.engineMode === 'found-only';
          return finish({
            ...base,
            status: foundOnly ? 'unknown' : 'not_found',
            statusCode: sc,
            reasonCodes: [foundOnly ? 'engine_ambiguous_redirect' : 'redirect_to_not_found_path'],
          });
        }
      } catch (_) {}

      // Follow redirect if within hop limit
      if (hops < MAX_REDIRECT_HOPS) {
        let nextRequest = requestConfig;
        if (((sc === 301 || sc === 302) && requestConfig.method === 'POST') ||
            (sc === 303 && requestConfig.method !== 'HEAD')) {
          const headers = { ...requestConfig.headers };
          delete headers['content-type'];
          nextRequest = { method: 'GET', headers, body: null };
        }
        return doRequest(site, username, origUrl, absLoc, hops + 1, finish, attempt, cookieJars, signal, nextRequest, capture, batteryRequest, requestGuard, manualRequest);
      }
      return finish({ ...base, status: 'unknown', statusCode: sc, reasonCodes: ['redirect_hop_limit'] });
    }

    // ── Non-redirect: read body and classify ──────────────────────────
    // Read until decided (operator, 12 Dec 2026): first MAX_BODY bytes
    // as before; if undecided, keep streaming and re-classify until a
    // verdict fires or the safety ceiling is hit (then Unknown via the
    // incomplete-body path). Verdicts themselves are unchanged.
    // The Stack Exchange API compresses every response. Inflate the whole body,
    // bounded by the same ceiling, before classifying it.
    if (site.identityList && /^(gzip|deflate)$/i.test(headers['content-encoding'] || '')) {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > PROBE_READ_SAFETY_CEILING) return res.destroy();
        chunks.push(chunk);
      });
      res.on('error', () => {});
      res.on('close', () => {
        zlib.unzip(Buffer.concat(chunks), { maxOutputLength: PROBE_READ_SAFETY_CEILING }, (error, inflated) => {
          const text = error || !res.complete ? '' : inflated.toString('utf8');
          responseState.body = text;
          finishResponse(classify(site, username, origUrl, sc, headers, text, 'http', !text, site.expectedStatus),
            text, headers['content-type']);
        });
      });
      return;
    }

    if (manualRequest) {
      const chunks = [];
      let size = 0;
      let truncated = false;
      let reported = false;
      const report = complete => {
        if (reported) return;
        reported = true;
        let body = '';
        try { body = Buffer.concat(chunks).toString('utf8'); } catch (_) {}
        finishManualResponse({
          statusCode: sc, headers, body, complete: complete && !truncated,
          contentType: headers['content-type'] || '', url, redirected: false,
        });
      };
      res.on('data', chunk => {
        if (truncated) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = MAX_BODY - size;
        const kept = bytes.subarray(0, remaining);
        if (kept.length) chunks.push(kept);
        size += kept.length;
        if (kept.length < bytes.length) {
          truncated = true;
          res.destroy();
        }
      });
      res.on('end', () => report(true));
      res.on('close', () => report(res.complete));
      res.on('error', () => report(false));
      return;
    }

    const readPlan = profileMetadata.readPlan(site);
    let body = '';
    // Byte accounting (F-3c-10): MAX_BODY / PROBE_READ_SAFETY_CEILING name
    // bytes, so compare them against bytes read, not UTF-16 chars — a
    // multibyte body previously read 2-3x past the nominal ceiling.
    // ASCII effective limits are unchanged.
    let bytesRead = 0;
    let classifyBody = null;
    let early = null;
    let stopped = false;
    let ceilingReached = false;
    let lastClassifyBytes = 0;
    const decoder = capture ? new StringDecoder('utf8') : null;
    if (!capture) res.setEncoding('utf8');
    const readChunk = (chunk, chunkBytes) => {
      if (stopped) return;
      body += chunk;
      bytesRead += chunkBytes;
      responseState.body = body;
      const stopAtBaseline = () => {
        stopped = true;
        if (!capture) return res.destroy();
        const result = (early && early.status !== 'unknown') ? early
          : classify(site, username, origUrl, sc, headers, body, 'http', true, site.expectedStatus, ceilingReached);
        finishResponse(result, body, headers['content-type'], true);
        if (!['found', 'unknown'].includes(result.status)) res.destroy();
      };
      if (classifyBody === null && bytesRead >= MAX_BODY) {
        classifyBody = body;
        lastClassifyBytes = bytesRead;
        early = classify(site, username, origUrl, sc, headers, classifyBody, 'http', true, site.expectedStatus);
        if (early.status !== 'unknown') {
          if (!readPlan || early.status !== 'found') return stopAtBaseline();
        } else if (bytesRead >= PROBE_READ_SAFETY_CEILING) {
          ceilingReached = true;
          return stopAtBaseline();
        }
        // Undecided at 32 KiB: keep reading until decided. Absence-based
        // verdicts abstain on incomplete bodies (F-3c-01), so errorMsg-only
        // sources now read to the marker, completion, or the ceiling.
      } else if (classifyBody !== null && early && early.status === 'unknown' &&
                 (bytesRead - lastClassifyBytes >= 65536 || bytesRead >= PROBE_READ_SAFETY_CEILING)) {
        // Throttle re-classification: classify() scans the whole body, so
        // per-chunk calls are O(n^2) and saturate small instances when many
        // absence-based sources read to completion (F-3c-04).
        lastClassifyBytes = bytesRead;
        classifyBody = body;
        early = classify(site, username, origUrl, sc, headers, classifyBody, 'http', true, site.expectedStatus);
        if (early.status !== 'unknown') return stopAtBaseline();
        if (bytesRead >= PROBE_READ_SAFETY_CEILING) {
          ceilingReached = true;
          return stopAtBaseline();
        }
      }
      if (classifyBody !== null && readPlan && (
        bytesRead >= readPlan.maxBytes ||
        (readPlan.headOnly && /<\/head\s*>/i.test(body.slice(-(chunk.length + 8))))
      )) {
        stopAtBaseline();
      }
    };
    res.on('data', chunk => readChunk(
      decoder ? decoder.write(chunk) : chunk,
      decoder ? chunk.length : Buffer.byteLength(chunk)));
    if (decoder) res.on('end', () => { const tail = decoder.end(); if (tail) readChunk(tail, 0); });
    res.on('close', () => {
      // A fully received large body is complete (F-3c-10): size alone no
      // longer labels it incomplete. Only an early stop or a truncated
      // stream does, and then absence verdicts abstain (F-3c-01) rather
      // than resurrecting a cached early found.
      const bodyIncomplete = stopped || !res.complete;
      responseState.complete = !bodyIncomplete;
      const result = (early && early.status !== 'unknown') ? early
        : classify(site, username, origUrl, sc, headers, body, 'http', bodyIncomplete, site.expectedStatus, ceilingReached);
      finishResponse(result, body, headers['content-type'], bodyIncomplete);
    });
    res.on('error', () => {
      const partial = classify(site, username, origUrl, sc, headers, body, 'http', true, site.expectedStatus);
      finishResponse(partial, body, headers['content-type'], true);
    });
  });

  if (capture && typeof capture.observeRequest === 'function') capture.observeRequest(req);
  req.on('timeout', () => { req.destroy(new Error('timeout')); });
  req.on('error', (err) => {
    if (capture && typeof capture.noteError === 'function') capture.noteError(err);
    if (site.engineId) {
      const statusClass = responseState
        ? classifyHttpStatus(responseState.statusCode)
        : err.message === 'timeout' || err.code === 'ABORT_ERR' ? 'timeout' : 'network_error';
      finishEngineAttempt(statusClass, responseState?.statusCode || 0);
    }
    if (err.message === 'timeout' || err.code === 'ABORT_ERR') {
      finish({ ...base, status: 'timeout', statusCode: 0 });
    } else if (responseState && responseState.statusCode) {
      const partial = classify(site, username, origUrl, responseState.statusCode,
        responseState.headers, responseState.body, 'http', true, site.expectedStatus);
      finishResponse(partial, responseState.body, responseState.headers['content-type'], true);
    } else if (!manualRequest && !batteryRequest && isGithubApiRequest(site, parsed, username) &&
        GITHUB_NETWORK_CODES.has(err.code) && !signal?.aborted) {
      const state = githubRequestStates.get(requestConfig) || { retries: 0 };
      console.error(`[github] API network error: ${GITHUB_NETWORK_CODES.has(err.code) ? err.code : 'OTHER'}`);
      if (state.retries < 1) {
        state.retries++;
        githubRequestStates.set(requestConfig, state);
        return doRequest(site, username, origUrl, url, hops, finish, attempt, cookieJars, signal, requestConfig, capture, batteryRequest, requestGuard);
      }
      return githubProfileFallback();
    } else {
      finish({ ...base, status: 'error', statusCode: 0 });
    }
  });

  req.end(requestConfig.body === null ? undefined : requestConfig.body);
  };

  const schedule = () => scheduleHostRequest(parsed.hostname, startRequest,
    site.engineId ? ENGINE_HOST_REQUEST_INTERVAL_MS : HOST_REQUEST_INTERVAL_MS);
  if (!requestGuard) return schedule();
  const requestOptions = makeReqOptions(parsed, crawlerUA, cookieJars, signal, requestConfig);
  Promise.resolve().then(() => requestGuard({ url, method: requestOptions.method, headers: requestOptions.headers, signal }))
    .then(reservation => {
      if (signal?.aborted) return finish({ ...base, status: 'timeout', statusCode: 0 });
      if (reservation !== undefined && typeof reservation !== 'function') {
        return finish({ ...base, status: 'unknown', statusCode: 0, reasonCodes: ['staging_guard_failed'] });
      }
      reserveGuardedRequest = reservation || null;
      schedule();
    }, error => finish({ ...base, status: 'unknown', statusCode: 0,
      reasonCodes: [error.code || 'staging_guard_failed'] }));
}

function usernamePreflight(site, username) {
  const reason = usernameRules.incompatibleReason(site, username);
  if (!reason) return null;
  return makeClassifiedResult({
    name: site.name,
    category: site.category,
    url: sourceTemplateUrl(site, site.url, username),
    statusCode: 0,
    detectionMethod: 'format_check',
    bodyHash: null,
  }, 'skipped', ['username_format_incompatible'], 1, { formatReason: reason });
}

function planUsernameScan(sites, username) {
  const queue = [];
  const skipped = [];
  for (const site of sites) {
    if (site.undetectable) {
      queue.push(site);
      continue;
    }
    const result = usernamePreflight(site, username);
    if (result) skipped.push(result);
    else queue.push(site);
  }
  return { total: sites.length, queue, skipped };
}

function manualOnlyResult(site, username) {
  return {
    name: site.name,
    category: site.category,
    url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
    status: 'manual',
    statusCode: 0,
    reasonCodes: ['manual_check_required'],
    detectionMethod: null,
    bodyHash: null,
  };
}

function probeManualAttempt(site, username, deadlineMs = 8000, options = {}) {
  if (!site || typeof username !== 'string' || !Number.isFinite(deadlineMs) || deadlineMs < 1) {
    throw new TypeError('Invalid manual attempt');
  }
  const profileUrl = sourceTemplateUrl(site, site.url, username);
  const notAttempted = (reason, outcome = 'not_attempted_prohibited') =>
    manualResult(site, username, outcome, { reason });
  if (!isStagingDeployment() || site.undetectable !== true || site.engineId || site.requiresAuth ||
      site.credential || site.resolvedCredential) {
    return Promise.resolve(notAttempted('Manual profile requests are not permitted for this source or deployment.'));
  }
  if (termsProhibitAutomation(site)) {
    return Promise.resolve(notAttempted(site.caveat ||
      'The source terms prohibit automated requests; no manual request was sent.'));
  }

  const requestTemplate = site.name === 'Cameo' ? site.url : site.apiUrl || site.checkUrl || site.url;
  const requestUrl = sourceTemplateUrl(site, requestTemplate, username);
  let parsedRequest;
  try { parsedRequest = new URL(requestUrl); } catch (_) {
    return Promise.resolve(notAttempted('The configured public request URL is invalid.'));
  }
  const localTestHttp = process.env.NODE_ENV === 'test' &&
    (parsedRequest.hostname === '127.0.0.1' || parsedRequest.hostname === '::1' || parsedRequest.hostname === 'localhost');
  if ((!['https:', ...(localTestHttp ? ['http:'] : [])].includes(parsedRequest.protocol)) ||
      parsedRequest.username || parsedRequest.password || parsedRequest.hash) {
    return Promise.resolve(notAttempted('Manual attempts require a public HTTPS source route.'));
  }

  const controller = new AbortController();
  const externalSignal = options.signal;
  if (externalSignal?.aborted) return Promise.resolve(manualDeadlineResult(site, username));

  return new Promise(resolve => {
    let settled = false;
    let attemptedAt = null;
    let lastFetchedUrl = null;
    let currentRequestUrl = requestUrl;
    let timer;
    const relayAbort = () => {
      controller.abort();
      finish(attemptedAt
        ? manualResult(site, username, 'unknown', {
          attempted: true, attemptedAt, statusCode: 0, finalUrl: lastFetchedUrl || currentRequestUrl,
          reason: 'The manual request was cancelled before confirming profile identity.',
        })
        : manualDeadlineResult(site, username));
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', relayAbort);
      resolve(result);
    };
    externalSignal?.addEventListener('abort', relayAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      finish(attemptedAt
        ? manualResult(site, username, 'unknown', {
          attempted: true, attemptedAt, statusCode: 0, finalUrl: requestUrl,
          reason: 'The manual request reached its deadline without confirming profile identity.',
        })
        : manualDeadlineResult(site, username));
    }, deadlineMs);

    const request = (url, kind, robotsTargetUrl = null) => new Promise(done => {
      const manualRequest = {
        onStart: requestedUrl => {
          if (kind === 'profile' && !attemptedAt) attemptedAt = new Date().toISOString();
        },
        onResponse: response => {
          if (kind === 'profile') {
            if (response.redirected) {
              const inspect = inspectManualResponse(site, username, response);
              if (inspect.outcome === 'blocked') {
                return manualResult(site, username, 'blocked', {
                  attempted: true, attemptedAt, statusCode: inspect.statusCode,
                  finalUrl: inspect.finalUrl, reason: inspect.reason,
                });
              }
              const destination = sourceRequestAdapter.inspectRedirectLocation(
                response.headers?.location, response.url);
              if (!destination.valid) {
                return manualResult(site, username, 'unknown', {
                  attempted: true, attemptedAt, statusCode: response.statusCode || 0,
                  finalUrl: response.url, reason: 'The source redirected to an invalid or unsafe location.',
                });
              }
              let parsedDestination;
              try { parsedDestination = new URL(destination.url); } catch (_) {}
              const localRedirectHttp = process.env.NODE_ENV === 'test' &&
                (parsedDestination?.hostname === '127.0.0.1' || parsedDestination?.hostname === '::1' ||
                  parsedDestination?.hostname === 'localhost');
              if (!parsedDestination || !['https:', ...(localRedirectHttp ? ['http:'] : [])]
                .includes(parsedDestination.protocol)) {
                return manualResult(site, username, 'unknown', {
                  attempted: true, attemptedAt, statusCode: response.statusCode || 0,
                  finalUrl: response.url, reason: 'The source redirect did not use an allowed public HTTPS route.',
                });
              }
              parsedDestination.hash = '';
              return {
                manualTransport: 'redirect', statusCode: response.statusCode || 0,
                fromUrl: response.url, nextUrl: parsedDestination.href,
              };
            }
            const inspected = inspectManualResponse(site, username, response);
            let result = manualResult(site, username, inspected.outcome, {
              attempted: true, attemptedAt, statusCode: inspected.statusCode,
              finalUrl: inspected.finalUrl, reason: inspected.reason, marker: inspected.marker,
            });
            if (inspected.outcome === 'found') {
              result = withProfile(result, site, username, response.body, response.contentType, response.url);
            }
            delete result.captureMetadata;
            const metadata = extractMetadata(response.body, response.url);
            const safeMetadata = Object.fromEntries(['title', 'description', 'ogTitle']
              .filter(key => typeof metadata?.[key] === 'string' && metadata[key].trim())
              .map(key => [key, metadata[key].slice(0, 1000)]));
            if (Object.keys(safeMetadata).length) result.captureMetadata = safeMetadata;
            return result;
          }
          let requestedTarget;
          try { requestedTarget = new URL(robotsTargetUrl || response.url); } catch (_) {}
          if (!requestedTarget) return { manualTransport: 'robots', statusCode: response.statusCode || 0, unavailable: true };
          if (response.statusCode === 404) {
            return { manualTransport: 'robots', statusCode: 404, allows: true };
          }
          if (response.statusCode >= 200 && response.statusCode < 300 && response.complete !== false &&
              (!response.contentType || /^text\/plain(?:\s*;|$)/i.test(response.contentType))) {
            try {
              const rules = parseRobotsTxt(response.body, 'PROBE/1.0');
              return {
                manualTransport: 'robots', statusCode: response.statusCode,
                allows: rules.allows(`${requestedTarget.pathname}${requestedTarget.search}`),
              };
            } catch (_) {}
          }
          return {
            manualTransport: 'robots', statusCode: response.statusCode || 0,
            allows: false, unavailable: true,
          };
        },
      };
      doRequest(site, username, profileUrl, url, 0, done, 0, new Map(), controller.signal,
        { method: 'GET', headers: {}, body: null }, null, false,
        options.requestGuard || null, manualRequest);
    });

    const checkRobots = async targetUrl => {
      const target = new URL(targetUrl);
      const robotsUrl = new URL('/robots.txt', target.origin).href;
      const robots = await request(robotsUrl, 'robots', targetUrl);
      if (robots?.manualTransport !== 'robots') {
        return { allowed: false, outcome: 'not_attempted_robots_unverified',
          reason: 'The source robots policy could not be verified.' };
      }
      if (robots.statusCode === 403 || robots.statusCode === 429) {
        return { allowed: false, outcome: 'not_attempted_robots_unverified',
          statusCode: robots.statusCode,
          reason: `The source robots endpoint returned HTTP ${robots.statusCode}; its profile route was not fetched.` };
      }
      if (robots.unavailable) {
        return { allowed: false, outcome: 'not_attempted_robots_unverified',
          statusCode: robots.statusCode,
          reason: 'The source robots policy could not be verified; its profile route was not fetched.' };
      }
      if (!robots.allows) {
        return { allowed: false, outcome: 'not_attempted_prohibited',
          reason: 'The source robots policy prohibits this public profile route.' };
      }
      return { allowed: true };
    };

    const run = async () => {
      if (controller.signal.aborted) return finish(manualDeadlineResult(site, username));
      let targetUrl = requestUrl;
      let lastStatusCode = 0;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        currentRequestUrl = targetUrl;
        const robots = await checkRobots(targetUrl);
        if (settled) return;
        if (!robots.allowed) {
          return finish(manualResult(site, username, attemptedAt ? 'unknown' : robots.outcome, {
            attempted: Boolean(attemptedAt), attemptedAt,
            statusCode: robots.statusCode || lastStatusCode,
            finalUrl: attemptedAt ? lastFetchedUrl : null,
            reason: attemptedAt
              ? 'The redirected route could not be fetched because its robots policy was unavailable or disallowed.'
              : robots.reason,
          }));
        }
        lastFetchedUrl = targetUrl;
        const result = await request(targetUrl, 'profile');
        if (settled) return;
        if (result?.lane === 'manual') return finish(result);
        if (result?.manualTransport === 'redirect') {
          lastStatusCode = result.statusCode;
          if (hop === MAX_REDIRECT_HOPS) {
            return finish(manualResult(site, username, 'unknown', {
              attempted: true, attemptedAt, statusCode: result.statusCode,
              finalUrl: result.fromUrl, reason: 'The manual request reached its redirect limit without confirming identity.',
            }));
          }
          targetUrl = result.nextUrl;
          continue;
        }
        return finish(manualResult(site, username, 'unknown', {
          attempted: Boolean(attemptedAt), attemptedAt, statusCode: Number(result?.statusCode) || 0,
          finalUrl: attemptedAt ? targetUrl : null,
          reason: result?.status === 'timeout'
            ? 'The manual profile request timed out before confirming identity.'
            : 'The manual profile request failed before confirming identity.',
        }));
      }
    };
    run().catch(() => finish(manualResult(site, username, 'unknown', {
      attempted: Boolean(attemptedAt), attemptedAt, statusCode: 0,
      finalUrl: attemptedAt ? requestUrl : null,
      reason: 'The manual request could not confirm profile identity.',
    })));
  });
}

function probeUnscheduled(site, username, signal, capture = null, requestGuard = null) {
  if (site.undetectable) return Promise.resolve(manualOnlyResult(site, username));
  const skipped = usernamePreflight(site, username);
  if (skipped) return Promise.resolve(skipped);
  // Sites that require authentication — server-side check is never possible
  if (site.requiresAuth) {
    return Promise.resolve({
      name: site.name,
      category: site.category,
      url: sourceTemplateUrl(site, site.url, username),
      status: 'auth_required',
      statusCode: 0,
      reasonCodes: ['requires_authentication'],
      confidence: 1.0,
      confidenceKind: 'uncalibrated_evidence_strength_bucket',
      detectionMethod: 'http',
      bodyHash: null,
    });
  }

  // NOTE: cfProxy/cors sites used to be deferred entirely to client-side
  // tiers (browser-direct fetch / CF Worker edge proxy) since our own
  // server IP got blocked by some CF-protected hosts. That client-side
  // fallback has been removed as redundant now that every site resolves
  // through this same server-side path — cfProxy/cors sites just fall
  // through to the normal request below and surface as 'blocked' if the
  // target actually blocks our server's IP (visible to the user, same as
  // any other blocked site), instead of silently staying 'unknown'.

  site = sourceRequestAdapter.withCredential(site, process.env);
  if (site.engineId) site = { ...site, engineRunId: crypto.randomUUID() };
  return new Promise((resolve) => {
    // Sites with a calibrated internal API endpoint — hit that directly
    const targetTemplate = site.apiUrl || site.checkUrl || site.url;
    let url;
    try {
      url = sourceTemplateUrl(site, targetTemplate, username);
      const credential = site.resolvedCredential;
      if (credential && credential.query) {
        const target = new URL(url);
        if (target.protocol === 'https:' && target.hostname === credential.host) {
          target.searchParams.set(credential.query, credential.value);
          url = target.href;
        }
      }
    } catch (_) {
      return resolve({ name: site.name, category: site.category, url: site.url, status: 'error', statusCode: 0 });
    }

    // The URL shown to the user in results is always the profile URL, not the API URL
    const profileUrl = sourceTemplateUrl(site, site.url, username);
    doRequest(site, username, profileUrl, url, 0, resolve, 0, new Map(), signal, null, capture, false, requestGuard);
  });
}

// A battery reservation is already recorded by the runner. This entry point
// permits exactly one guarded HTTP attempt and never follows a redirect.
function probeEngineBattery(site, control, reservation, signal, options = {}) {
  if (!site || !site.engineId || !control || typeof control.handle !== 'string' ||
      typeof control.path !== 'string' || !reservation || !site.engineLedgerPath) {
    throw new TypeError('Invalid engine battery request');
  }
  const events = readLedger(site.engineLedgerPath);
  const integrity = reconcileLedger(events);
  if (integrity.duplicateAttempts || integrity.duplicateOutcomes || integrity.orphanOutcomes) {
    throw new Error('Invalid battery ledger');
  }
  const attempt = events.find(event => event.eventType === 'attempt' &&
    event.attemptId === reservation.attemptId);
  if (!attempt || events.some(event => event.eventType === 'outcome' && event.attemptId === attempt.attemptId) ||
      attempt.runId !== reservation.runId || attempt.instanceId !== site.engineInstanceId ||
      attempt.engineId !== site.engineId || attempt.operation !== reservation.operation ||
      attempt.round !== reservation.round || attempt.controlSlot !== reservation.controlSlot) {
    throw new Error('Missing matching pending battery reservation');
  }
  const target = (site.apiUrl || site.checkUrl || site.url).replace(/\{\}/g, encodeURIComponent(control.handle));
  const parsed = new URL(target);
  if (parsed.protocol !== 'https:' || `${parsed.pathname}${parsed.search}` !== control.path ||
      parsed.origin !== site.engineRobotsPolicy?.origin ||
      attempt.hostKey !== opaqueHostKey(parsed.hostname)) {
    throw new Error('Battery control path does not match the engine request');
  }
  const profileUrl = site.url.replace(/\{\}/g, encodeURIComponent(control.handle));
  if (options.onCapture !== undefined && typeof options.onCapture !== 'function') {
    throw new TypeError('Invalid battery capture callback');
  }
  const capture = options.onCapture
    ? createLabBodyCapture({ captureAll: true, maxBytes: 32768 }) : null;
  return new Promise(resolve => doRequest(site, control.handle, profileUrl, target, 0,
    resolve, 0, new Map(), signal, null, capture, true)).then(async result => {
    if (capture) {
      try { await options.onCapture(result, await capture.promise); }
      catch (error) {
        throw Object.assign(new Error('Engine capture persistence failed', { cause: error }), { code: 'PILOT_CAPTURE_FAILED' });
      }
    }
    return result;
  });
}

function probe(site, username, signal, capture = null, requestGuard = null) {
  if (site.undetectable || !lichessLimiter.isLichess(site)) return runStackExchangeProbe(site, username, signal,
    () => probeUnscheduled(site, username, signal, capture, requestGuard));
  return lichessLimiter.schedule(() => probeUnscheduled(site, username, signal, capture, requestGuard), signal)
    .then(result => result || {
      name: site.name, category: site.category,
      url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
      status: signal?.aborted ? 'timeout' : 'unknown', statusCode: 0,
      reasonCodes: [signal?.aborted ? 'probe_timeout' : 'lichess_queue_full'],
    });
}

function probeWithDeadline(site, username, deadlineMs = 15000, options = {}) {
  const capture = options.captureLabBody === true ? createLabBodyCapture() : null;
  const controller = new AbortController();
  const stagingManual = site.undetectable === true && isStagingDeployment();
  let deadlineTimer;
  const timeoutResult = new Promise(resolve => {
    if (stagingManual) return;
    deadlineTimer = setTimeout(() => {
      controller.abort();
      resolve({
        name: site.name,
        category: site.category,
        url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
        status: 'timeout',
        statusCode: 0,
        reasonCodes: ['probe_timeout'],
        detectionMethod: 'http',
        bodyHash: null,
      });
    }, deadlineMs);
  });
  const cached = lichessLimiter.isLichess(site) && options.scanCache instanceof Map && !capture && !options.requestGuard;
  const cacheKey = `lichess:${username}`;
  const runProbe = () => {
    if (cached && options.scanCache.has(cacheKey)) return Promise.resolve(options.scanCache.get(cacheKey));
    if (stagingManual) {
      return probeManualAttempt(site, username, deadlineMs, {
        signal: controller.signal, requestGuard: options.requestGuard || null,
      });
    }
    const execute = () => cached && options.scanCache.has(cacheKey)
      ? Promise.resolve(options.scanCache.get(cacheKey))
      : probeUnscheduled(site, username, controller.signal, capture, options.requestGuard || null).then(result => {
        if (cached && ['found', 'not_found', 'blocked'].includes(result.status)) options.scanCache.set(cacheKey, result);
        return result;
      });
    if (site.undetectable || !lichessLimiter.isLichess(site)) {
      return runStackExchangeProbe(site, username, controller.signal, execute);
    }
    return lichessLimiter.schedule(execute, controller.signal).then(result => {
      if (!result) return {
        name: site.name, category: site.category,
        url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
        status: controller.signal.aborted ? 'timeout' : 'unknown', statusCode: 0,
        reasonCodes: [controller.signal.aborted ? 'probe_timeout' : 'lichess_queue_full'],
      };
      return result;
    });
  };
  const detection = Promise.race([
    runProbe(),
    timeoutResult,
  ]).finally(() => clearTimeout(deadlineTimer));
  // The follow-up has its own short budget so it can never turn a finished
  // verdict into a timeout; cancel() still aborts it.
  const promise = detection.then(async result => {
    if (capture) capture.select(result);
    result = await withBlueskyPlcClues(result, site, username, controller.signal, options.plcFetch);
    if (!isStagingDeployment()) return result;
    const { captureEmptyReason: previousReason, ...clean } = result;
    const reason = captureEmptyReason(clean);
    return withArchiveTrace(reason ? { ...clean, captureEmptyReason: reason } : clean);
  });

  return {
    controller,
    promise,
    ...(capture ? { labBody: capture.promise } : {}),
    cancel() {
      clearTimeout(deadlineTimer);
      controller.abort();
    },
  };
}

module.exports = { profileCaptureDeniedHost, withProfile, withBlueskyPlcClues, mergeFollowUpProfile, fetchFollowUpPage, makeReqOptions, probe, requestedRetryDelayMs, usernamePreflight,
  planUsernameScan, probeWithDeadline, probeEngineBattery, manualOnlyResult, probeManualAttempt, manualDeadlineResult };
