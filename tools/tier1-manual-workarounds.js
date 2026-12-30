'use strict';

const crypto = require('node:crypto');
const sites = require('../sites.json');
const { requestPublic, statusRules } = require('../lib/engine-robots-fetch');
const { parseRobotsTxt } = require('../lib/engine-robots');
const { isStagingDeployment, renderServiceName } = require('../lib/config');

const NAMES = ['Hashnode', 'Mixlr', 'Statuspage', 'CodeSandbox', 'Exercism',
  'Peerlist', 'Redbubble', 'Buy Me a Coffee'];
const MAX_REQUESTS = 48;
const MAX_BYTES = 256 * 1024;
const GAP_MS = 2000;
const digest = body => crypto.createHash('sha256').update(body).digest('hex');

function definition(name) {
  const site = sites.find(item => item.name === name);
  if (!NAMES.includes(name) || !site || !site.undetectable) {
    throw new Error('Only the eight manual Tier 1 sources are eligible.');
  }
  return site;
}

function target(name, username) {
  const site = definition(name);
  if (name === 'Hashnode') {
    const url = new URL('https://gql.hashnode.com/');
    url.searchParams.set('query', `query { user(username: ${JSON.stringify(username)}) { id username } }`);
    return url.href;
  }
  if (name === 'Exercism') return `https://exercism.org/api/v2/profiles/${encodeURIComponent(username)}`;
  // Liveness first; username availability is not public profile identity.
  if (name === 'Buy Me a Coffee') return site.url.replace('{}', encodeURIComponent(username));
  return (site.checkUrl || site.apiUrl || site.url).replace(/\{\}/g, encodeURIComponent(username));
}

function validateEntry(entry) {
  const site = definition(entry?.source);
  let termsUrl;
  try { termsUrl = new URL(entry.terms?.reference); } catch (_) {}
  const termsHosts = [new URL(site.url.replace('{}', 'example')).hostname,
    new URL(site.urlMain).hostname].map(host => host.replace(/^www\./, ''));
  if (entry.source === 'Statuspage') termsHosts.push('atlassian.com');
  if (!entry.terms || entry.terms.publicAutomationPermitted !== true ||
      !termsUrl || termsUrl.protocol !== 'https:' || termsUrl.username || termsUrl.password || termsUrl.port ||
      !termsHosts.includes(termsUrl.hostname.replace(/^www\./, '')) ||
      typeof entry.terms.reviewedAt !== 'string' || !Number.isFinite(Date.parse(entry.terms.reviewedAt)) ||
      Date.parse(entry.terms.reviewedAt) > Date.now() ||
      !Array.isArray(entry.controls) || entry.controls.length !== 4) {
    throw new Error('Reviewed public API/page terms and four independent controls are required.');
  }
  const handles = new Set();
  for (const control of entry.controls) {
    if (!control || !['found', 'not_found'].includes(control.expected) ||
        control.independentlyVerified !== true || typeof control.username !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(control.username) ||
        handles.has(control.username.toLowerCase())) throw new Error('Invalid independent control.');
    handles.add(control.username.toLowerCase());
  }
  if (entry.controls.filter(control => control.expected === 'found').length !== 2) {
    throw new Error('Two known and two made-up controls are required.');
  }
  return entry;
}

// These are candidate response shapes, not measured production detection rules.
function observation(name, username, response) {
  const { statusCode, body = '' } = response;
  if ([401, 403, 429].includes(statusCode) ||
      /cf-chl-|cloudflare ray id|verify (?:that )?you are human|captcha|just a moment/i.test(body)) {
    return { status: 'blocked', marker: 'access_or_quota' };
  }
  if (statusCode >= 500 && name !== 'Peerlist') return { status: 'unknown', marker: 'upstream_error' };
  let json;
  try { json = JSON.parse(body); } catch (_) { return { status: 'unknown', marker: 'shell_or_non_json' }; }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { status: 'unknown', marker: 'invalid_shape' };
  if (json.errors) return { status: 'unknown', marker: 'api_error' };
  let profile;
  let negative = false;
  if (name === 'Hashnode') {
    profile = json.data?.user;
    negative = statusCode === 200 && json.data?.user === null;
  } else if (name === 'Mixlr') {
    profile = json;
    negative = statusCode === 404 && json.error === 'Resource not found';
  } else if (name === 'CodeSandbox') {
    profile = json.data;
    negative = statusCode === 422 && json.message === 'Could not find user with username';
  } else if (name === 'Exercism') {
    profile = json;
    negative = statusCode === 404 && json.error === 'Profile not found';
  } else if (name === 'Peerlist') {
    profile = json.data;
    negative = statusCode === 500 && json.message === 'User Not found';
  }
  const handle = name === 'Exercism' || name === 'Peerlist' ? profile?.handle : profile?.username;
  const positive = statusCode === 200 && !json.error && profile?.id != null &&
    ['string', 'number'].includes(typeof profile.id) && String(profile.id).length > 0 && handle === username;
  if (positive && !negative) return { status: 'found', marker: 'exact_structured_identity' };
  if (negative && !positive) return { status: 'unknown', marker: 'candidate_explicit_absence' };
  return { status: 'unknown', marker: name === 'Statuspage' ? 'organization_not_user' : 'no_verified_identity' };
}

function pairedResults(rows) {
  const separated = rows.length === 4 &&
    rows.filter(row => row.expected === 'found').length === 2 &&
    rows.every(row => row.expected === 'found' ? row.status === 'found' :
      row.expected === 'not_found' && row.marker === 'candidate_explicit_absence');
  return {
    separated,
    decision: 'stays manual',
    // Null/error shapes are not absence verdicts until the complete pair separates.
    controls: rows.map(row => ({ ...row, status: separated && row.marker === 'candidate_explicit_absence'
      ? 'not_found' : row.status })),
  };
}

function createEvaluator({ budget, env = process.env, request = requestPublic,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!isStagingDeployment(env) || env.RENDER !== 'true' || renderServiceName(env) !== 'probe-staging' ||
      !env.RENDER_SERVICE_ID || !env.RENDER_INSTANCE_ID ||
      env.PROBE_TIER1_LIVE !== '1') throw new Error('Opt-in Render staging egress only; sandbox is unmeasured.');
  if (!budget || typeof budget.reserve !== 'function') throw new Error('A durable request budget is required.');
  const policies = new Map();
  const seen = new Set();
  let requests = 0;
  let busy = false;
  async function send(url) {
    if (requests >= MAX_REQUESTS) throw new Error('Tier 1 request cap reached.');
    await sleep(GAP_MS);
    const reservation = budget.reserve(new URL(url).hostname);
    if (!reservation || Date.now() > reservation.sendBy || Date.now() < reservation.reservedAt) {
      throw new Error('Expired request reservation.');
    }
    requests++;
    // Existing transport pins public DNS, uses PROBE UA, caps bytes/time, and does not follow redirects.
    return request(url, { timeoutMs: 10000, maxBytes: MAX_BYTES });
  }
  async function robots(url) {
    const targetUrl = new URL(url);
    let policy = policies.get(targetUrl.origin);
    if (!policy) {
      let response;
      try { response = await send(new URL('/robots.txt', targetUrl.origin).href); } catch (_) {
        return { url, robotsStatus: 0, allowed: false, available: false, reason: 'robots_transport_unavailable' };
      }
      let available = true;
      try { statusRules(response, new Date().toISOString()); } catch (_) { available = false; }
      policy = { statusCode: response.statusCode, body: response.body, sha256: digest(response.body), available };
      policies.set(targetUrl.origin, policy);
    }
    return { url, robotsStatus: policy.statusCode, robotsSha256: policy.sha256, available: policy.available,
      allowed: policy.available && ([404, 410].includes(policy.statusCode) ||
        parseRobotsTxt(policy.body, 'PROBE').allows(targetUrl.pathname + targetUrl.search)) };
  }
  return async entry => {
    validateEntry(entry);
    if (busy || seen.has(entry.source)) throw new Error('No concurrent or repeated source runs.');
    seen.add(entry.source);
    busy = true;
    const checks = [];
    const rows = [];
    try {
      for (const control of entry.controls) {
        const url = target(entry.source, control.username);
        const profileUrl = definition(entry.source).url.replace(/\{\}/g, encodeURIComponent(control.username));
        try {
          // Record the API policy explicitly even if the profile policy disallows probing.
          const apiPolicy = await robots(url);
          const profilePolicy = profileUrl === url ? apiPolicy : await robots(profileUrl);
          checks.push({ username: control.username, api: apiPolicy, profile: profilePolicy });
          if (!apiPolicy.available || !profilePolicy.available) {
            rows.push({ ...control, status: [apiPolicy, profilePolicy].some(policy =>
              [401, 403, 429].includes(policy.robotsStatus)) ? 'blocked' : 'unknown',
            marker: 'robots_unavailable', statusCode: 0 });
            break;
          }
          if (!apiPolicy.allowed || !profilePolicy.allowed) {
            rows.push({ ...control, status: 'blocked', marker: 'robots_disallowed', statusCode: 0 });
            break;
          }
          const response = await send(url);
          rows.push({ ...control, ...observation(entry.source, control.username, response),
            statusCode: response.statusCode, bodySha256: digest(response.body),
            bytes: Buffer.byteLength(response.body), contentType: response.headers?.['content-type'] || '' });
          if (rows.at(-1).status === 'blocked' || response.statusCode >= 500 && entry.source !== 'Peerlist') break;
        } catch (_) {
          rows.push({ ...control, status: 'unknown', marker: 'transport_policy_or_budget_unavailable', statusCode: 0 });
          break;
        }
      }
      return { source: entry.source, current: definition(entry.source), testUrl: target(entry.source, '{}'),
        terms: entry.terms, robots: checks, egress: { attestation: 'Render probe-staging',
          serviceId: env.RENDER_SERVICE_ID, instanceId: env.RENDER_INSTANCE_ID }, ...pairedResults(rows) };
    } finally {
      busy = false;
    }
  };
}

module.exports = { NAMES, MAX_REQUESTS, MAX_BYTES, GAP_MS, definition, target,
  validateEntry, observation, pairedResults, createEvaluator };
