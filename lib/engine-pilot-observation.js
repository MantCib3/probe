'use strict';

const crypto = require('node:crypto');
const cheerio = require('cheerio');

const MAX_CAPTURE_BYTES = 32768;
const DETECTION_RULES = Object.freeze({
  clean_found: ['classifier_found'], clean_absent: ['classifier_not_found'],
  soft_404: ['not_found_body_marker'], identical_200: ['matching_distinct_control_bodies'],
  login_wall: ['login_wall_marker'], guest_hidden_profile: ['guest_visibility_marker'],
  challenge: ['challenge_marker'], captcha: ['captcha_marker'],
  rate_limit: ['http_429', 'flood_control_text'], waf_block: ['http_403'],
  ip_or_region_block: ['region_or_ip_block_text'], redirect_to_login: ['login_redirect'],
  off_host_redirect: ['cross_origin_redirect'], parked_or_wildcard: ['parked_domain_marker'],
  maintenance_or_5xx: ['http_5xx'], json_error: ['json_error_key'],
  empty_or_truncated: ['empty_body', 'truncated_body'], tls_or_dns_failure: ['tls_or_dns_error'],
  timeout: ['request_timeout'], robots_disallowed: ['robots_policy_disallows'],
  robots_unavailable: ['robots_policy_unavailable'], unclassified: ['invalid_redirect', 'no_recognized_signal'],
});
const FIELD_ALIASES = Object.freeze({
  displayName: ['name', 'displayname', 'displayusername'],
  avatar: ['avatar', 'avatarurl', 'avatartemplate', 'profileimage', 'image', 'picture'],
  bio: ['bio', 'bioexcerpt', 'biography', 'about', 'description'],
  location: ['location', 'userlocation'],
  joinDate: ['createdat', 'joinedat', 'joindate', 'registeredat', 'datecreated'],
  lastSeen: ['lastseen', 'lastseenat', 'lastactive', 'lastactiveat'],
  postCount: ['postcount', 'posts', 'totalposts', 'postscount'],
  links: ['website', 'websiteurl', 'links', 'url'],
  badges: ['badges', 'badgecount'],
  groups: ['groups', 'groupnames'],
  email: ['email', 'emailaddress'],
  ip: ['ip', 'ipaddress', 'lastip'],
  birthday: ['birthday', 'birthdate', 'dateofbirth'],
  realName: ['realname', 'legalname', 'fullname'],
  privateMessages: ['privatemessage', 'privatemessages', 'canpm'],
  membershipVisibility: ['membershipvisibility', 'hiddenprofile', 'profilevisible'],
  memberCount: ['membercount', 'usercount', 'totalusers'],
  lastPostDate: ['lastpostdate', 'lastpostedat'],
});
const SENSITIVE_FIELDS = new Set([
  'displayName', 'email', 'ip', 'birthday', 'realName', 'privateMessages', 'membershipVisibility',
]);
const ALIAS_FIELDS = new Map(Object.entries(FIELD_ALIASES).flatMap(([field, aliases]) =>
  aliases.map(alias => [alias, field])));
const META_FIELDS = Object.freeze({
  'og:title': 'displayName',
  'og:image': 'avatar',
  'og:description': 'bio',
  'twitter:title': 'displayName',
  'twitter:image': 'avatar',
  'twitter:description': 'bio',
});

function typeOf(value) {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function fieldInventory({ body, contentType = '' }) {
  if (!Buffer.isBuffer(body)) throw new TypeError('Observation body must be a Buffer');
  const text = body.subarray(0, MAX_CAPTURE_BYTES).toString('utf8');
  const fields = {};
  const jsonKeys = new Set();
  const signals = { json: false, html: false, metaTags: false, title: false, structuredData: false };
  const add = (name, valueType) => {
    if (!fields[name]) fields[name] = { types: [], sensitive: SENSITIVE_FIELDS.has(name) };
    if (!fields[name].types.includes(valueType)) fields[name].types.push(valueType);
  };
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 12) return;
    for (const [key, child] of Object.entries(value)) {
      if (jsonKeys.size < 1000 && key.length <= 128) jsonKeys.add(key);
      const field = ALIAS_FIELDS.get(key.toLowerCase().replace(/[^a-z0-9]/g, ''));
      if (field) add(field, typeOf(child));
      if (!field || !SENSITIVE_FIELDS.has(field)) visit(child, depth + 1);
    }
  }
  if (/json/i.test(contentType) || /^[\s\uFEFF]*[\[{]/.test(text)) {
    signals.json = true;
    try { visit(JSON.parse(text)); }
    catch (error) {
      return { fields, signals, jsonKeys: [...jsonKeys].sort(), parseError: 'invalid_or_truncated_json' };
    }
  } else if (/html/i.test(contentType) || /<\s*(?:html|head|body|meta)\b/i.test(text)) {
    signals.html = true;
    const $ = cheerio.load(text);
    signals.title = $('title').length > 0;
    signals.metaTags = $('meta').length > 0;
    $('meta').each((_, element) => {
      const name = String($(element).attr('property') || $(element).attr('name') || '').toLowerCase();
      const field = META_FIELDS[name];
      if (field && $(element).attr('content') !== undefined) add(field, 'string');
    });
    $('[itemprop]').each((_, element) => {
      for (const name of String($(element).attr('itemprop') || '').split(/\s+/)) {
        const field = ALIAS_FIELDS.get(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
        if (field) add(field, 'html');
      }
    });
    $('script[type="application/ld+json"]').each((_, element) => {
      signals.structuredData = true;
      try { visit(JSON.parse($(element).text())); }
      catch (error) { signals.invalidStructuredData = true; }
    });
  }
  for (const value of Object.values(fields)) value.types.sort();
  return { fields, signals, jsonKeys: [...jsonKeys].sort(), parseError: null };
}

function instanceFacts({ body, headers = {} }) {
  if (!Buffer.isBuffer(body)) throw new TypeError('Observation body must be a Buffer');
  const text = body.subarray(0, MAX_CAPTURE_BYTES).toString('utf8');
  let generator = '';
  if (/<\s*(?:html|head|body|meta)\b/i.test(text)) {
    const $ = cheerio.load(text);
    generator = String($('meta[name="generator"]').first().attr('content') || '');
  }
  const versionHint = `${generator} ${String(headers.server || '')}`
    .match(/\b(discourse|xenforo)[\s\/-]+v?(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)\b/i);
  const headerText = Object.entries(headers).map(([name, value]) => `${name}:${String(value)}`).join('\n');
  const cdn = /cloudflare|cf-ray/i.test(headerText) ? 'cloudflare'
    : /fastly|x-served-by/i.test(headerText) ? 'fastly'
      : /akamai/i.test(headerText) ? 'akamai' : 'unknown';
  return {
    software: versionHint ? versionHint[1].toLowerCase() : 'unknown',
    version: versionHint ? versionHint[2] : null,
    cdn,
  };
}

function classifyObservation({ statusCode = 0, headers = {}, body, verdict = 'unknown',
  reasonCodes = [], truncated = false, requestUrl, errorCode, robotsOutcome,
  identicalDistinctControls = false }) {
  if (!Buffer.isBuffer(body) || !Number.isInteger(statusCode) || statusCode < 0 ||
      statusCode > 599 || !Array.isArray(reasonCodes)) {
    throw new TypeError('Invalid response observation');
  }
  const text = body.subarray(0, MAX_CAPTURE_BYTES).toString('utf8');
  const location = String(headers.location || '');
  const reasons = new Set(reasonCodes);
  const result = (type, rule) => ({ type, rule });

  if (robotsOutcome === 'disallowed') return result('robots_disallowed', 'robots_policy_disallows');
  if (robotsOutcome === 'unavailable') return result('robots_unavailable', 'robots_policy_unavailable');
  if (errorCode === 'ETIMEDOUT' || errorCode === 'timeout') return result('timeout', 'request_timeout');
  if (/^(?:ENOTFOUND|EAI_AGAIN|EAI_FAIL|CERT_|ERR_TLS|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(errorCode || '')) {
    return result('tls_or_dns_failure', 'tls_or_dns_error');
  }
  if (statusCode === 429 || /(?:flood control|too many requests|rate limit exceeded)/i.test(text)) {
    return result('rate_limit', statusCode === 429 ? 'http_429' : 'flood_control_text');
  }
  if (/captcha|g-recaptcha|h-captcha/i.test(text)) return result('captcha', 'captcha_marker');
  if (/cf-chl-|cloudflare ray id|verify (?:that )?you are human|checking your browser|javascript challenge/i.test(text) ||
      reasons.has('cloudflare_or_challenge_detected') || reasons.has('redirect_bot_challenge')) {
    return result('challenge', 'challenge_marker');
  }
  if (statusCode === 403 && /(?:blocked|unavailable|not available).{0,80}(?:your (?:ip|region|country)|your location)/i.test(text)) {
    return result('ip_or_region_block', 'region_or_ip_block_text');
  }
  if (statusCode === 403) return result('waf_block', 'http_403');
  if (statusCode >= 500) return result('maintenance_or_5xx', 'http_5xx');
  if (statusCode >= 300 && statusCode < 400 && location) {
    if (/\/(?:login|signin|sign-in|auth)(?:[/?#]|$)/i.test(location)) return result('redirect_to_login', 'login_redirect');
    if (requestUrl) {
      let destination;
      let origin;
      try { destination = new URL(location, requestUrl); origin = new URL(requestUrl); }
      catch (error) {
        return { ...result('unclassified', 'invalid_redirect'),
          fingerprint: crypto.createHash('sha256').update(body.subarray(0, MAX_CAPTURE_BYTES)).digest('hex') };
      }
      if (destination.origin !== origin.origin) return result('off_host_redirect', 'cross_origin_redirect');
    }
  }
  if (/this (?:domain|website) (?:is )?(?:for sale|parked)|domain parking/i.test(text)) {
    return result('parked_or_wildcard', 'parked_domain_marker');
  }
  if (/profile (?:is )?(?:hidden|not visible) (?:to|for) (?:guests|visitors)/i.test(text)) {
    return result('guest_hidden_profile', 'guest_visibility_marker');
  }
  if (reasons.has('engine_login_wall') ||
      /(?:you must|please) (?:be )?(?:logged[ -]?in|log in|sign in) (?:to|before)/i.test(text)) {
    return result('login_wall', 'login_wall_marker');
  }
  if (statusCode === 200 && identicalDistinctControls) return result('identical_200', 'matching_distinct_control_bodies');
  if (statusCode === 200 && /(?:user|member|profile|page) (?:was |is |could )?not found|requested page could not be found/i.test(text)) {
    return result('soft_404', 'not_found_body_marker');
  }
  if (/json/i.test(String(headers['content-type'] || ''))) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && !Array.isArray(parsed) && typeof parsed === 'object' &&
          (Object.hasOwn(parsed, 'error') || Object.hasOwn(parsed, 'errors'))) {
        return result('json_error', 'json_error_key');
      }
    } catch (error) {
      if (truncated) return result('empty_or_truncated', 'truncated_body');
    }
  }
  if (truncated) return result('empty_or_truncated', 'truncated_body');
  if (statusCode > 0 && body.length === 0) return result('empty_or_truncated', 'empty_body');
  if (verdict === 'found') return result('clean_found', 'classifier_found');
  if (verdict === 'not_found') return result('clean_absent', 'classifier_not_found');
  return {
    ...result('unclassified', 'no_recognized_signal'),
    fingerprint: crypto.createHash('sha256').update(body.subarray(0, MAX_CAPTURE_BYTES)).digest('hex'),
  };
}

module.exports = {
  DETECTION_RULES, FIELD_ALIASES, MAX_CAPTURE_BYTES, SENSITIVE_FIELDS,
  classifyObservation, fieldInventory, instanceFacts,
};
