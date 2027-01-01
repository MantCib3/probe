'use strict';

const { URL } = require('node:url');
const { classify } = require('./classifier');

const PROHIBITED_SOURCES = new Set([
  'Exercism', 'Pinterest', 'Etoro', 'Figma', 'Pr0gramm', 'Wikimapia',
]);
const USER_KEYS = new Set([
  'username', 'handle', 'login', 'screenname', 'preferredusername', 'slug', 'acct',
]);
const IDENTITY_FIELDS = new Set([
  'id', 'userid', 'accountid', 'profileid', 'url', 'profileurl', 'name',
  'displayname', 'fullname', 'bio', 'description', 'avatar', 'image',
  'followers', 'createdat',
]);

function shellLoginOrChallenge(body) {
  return /(?:<title[^>]*>[\s\S]{0,300}?\b(?:log[ -]?in|sign[ -]?(?:in|up)|challenge|captcha|access denied|just a moment)\b|<form\b[^>]*(?:login|sign.?in|password)|\b(?:sign in to continue|log in to continue|verify you are human)\b)/i.test(String(body || ''));
}

function manualResult(site, username, outcome, {
  attempted = false, attemptedAt = null, statusCode = 0, finalUrl = null, reason, marker = null,
} = {}) {
  const status = outcome === 'found' || outcome === 'blocked' || outcome === 'unknown'
    ? outcome : 'manual';
  return {
    name: site.name,
    category: site.category,
    url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
    lane: 'manual',
    outcome,
    attempted,
    attemptedAt,
    finalUrl,
    statusCode: Number.isInteger(statusCode) ? statusCode : 0,
    status,
    reason: String(reason || 'The manual check did not establish profile identity.').slice(0, 1200),
    ...(outcome === 'found' ? {
      marker: 'manual_identity_marker',
      ...(marker ? { identityMarker: marker } : {}),
      reasonCodes: ['manual_identity_marker'],
    } : {}),
  };
}

function manualDeadlineResult(site, username) {
  return manualResult(site, username, 'not_attempted_deadline', {
    reason: 'The manual source was not attempted before the scan deadline.',
  });
}

function termsProhibitAutomation(site) {
  const caveat = String(site?.caveat || '');
  return PROHIBITED_SOURCES.has(site?.name) ||
    /\b(?:no public terms permit|terms? prohibit|prohibits? (?:programmatic|automated)|community prohibits? bots)\b/i.test(caveat) ||
    /\b(?:terms?|policy)\b.{0,100}\b(?:prohibit|forbid|do not permit|does not permit|not permit)\b.{0,100}\b(?:automated|programmatic|bot|crawler|scraping)\b/i.test(caveat) ||
    /\b(?:automated|programmatic|bot|crawler|scraping)\b.{0,100}\b(?:prohibited|forbidden|not permitted|not allowed)\b/i.test(caveat);
}

function normalizedKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sameHandle(value, username) {
  return typeof value === 'string' &&
    value.trim().replace(/^@/, '').toLowerCase() === String(username).toLowerCase();
}

function jsonIdentityMatches(value, username) {
  let visits = 0;
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 12 || visits++ > 5000) return false;
    if (Array.isArray(node)) return node.slice(0, 200).some(item => visit(item, depth + 1));
    const entries = Object.entries(node);
    const identity = entries.some(([key, item]) =>
      USER_KEYS.has(normalizedKey(key)) && sameHandle(item, username));
    const supportingField = entries.some(([key, item]) =>
      IDENTITY_FIELDS.has(normalizedKey(key)) &&
      ((typeof item === 'string' && item.trim() && !sameHandle(item, username)) ||
        (typeof item === 'number' && Number.isFinite(item)) ||
        (Array.isArray(item) && item.length > 0) ||
        (item && typeof item === 'object')));
    if (identity && supportingField) return true;
    return entries.some(([, item]) => item && typeof item === 'object' && visit(item, depth + 1));
  };
  return visit(value, 0);
}

function jsonLdIdentityMatches(value, username) {
  let visits = 0;
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 12 || visits++ > 5000) return false;
    if (Array.isArray(node)) return node.slice(0, 200).some(item => visit(item, depth + 1));
    const types = [].concat(node['@type'] || []);
    const alternateName = typeof node.alternateName === 'string' && sameHandle(node.alternateName, username);
    const profileUrl = typeof node.url === 'string' && (() => {
      try {
        const url = new URL(node.url);
        return ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(url.hostname.toLowerCase()) &&
          url.pathname.replace(/\/+$/, '').split('/').pop().toLowerCase() === String(username).toLowerCase() &&
          !url.username && !url.password;
      } catch (_) { return false; }
    })();
    if (types.some(type => String(type).toLowerCase() === 'person') &&
        (alternateName || profileUrl) &&
        (typeof node.alternateName !== 'string' || alternateName)) return true;
    return Object.values(node).some(item => item && typeof item === 'object' && visit(item, depth + 1));
  };
  return visit(value, 0);
}

function exactHandleToken(value, username) {
  const escaped = String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9._])@?${escaped}(?=$|[^a-z0-9._])`, 'i').test(String(value));
}

function sameProfileUrl(value, expectedValue) {
  try {
    const url = new URL(value);
    const expected = new URL(expectedValue);
    return url.origin === expected.origin &&
      url.pathname.replace(/\/+$/, '') === expected.pathname.replace(/\/+$/, '') &&
      url.search === expected.search;
  } catch (_) { return false; }
}

function metaTags(body) {
  const tags = [];
  for (const match of String(body).matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = Object.create(null);
    for (const attr of match[0].matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attributes[attr[1].toLowerCase()] = attr[2] ?? attr[3] ?? attr[4] ?? '';
    }
    const name = String(attributes.name || attributes.property || '').toLowerCase();
    if (name) tags.push([name, attributes.content || '']);
  }
  return tags;
}

function htmlMetadataIdentity(site, body, username) {
  if (shellLoginOrChallenge(body)) return false;
  const tags = metaTags(body);
  if (tags.some(([name, value]) => name === 'profile:username' && sameHandle(value, username))) return true;
  if (site?.name === 'Instagram') {
    const og = new Map(tags.filter(([name]) => name.startsWith('og:')));
    const expected = site.url.replace(/\{\}/g, encodeURIComponent(username));
    const handleNamed = exactHandleToken(og.get('og:title'), username) ||
      exactHandleToken(og.get('og:description'), username);
    if (og.get('og:type')?.trim().toLowerCase() === 'profile' && handleNamed &&
        sameProfileUrl(og.get('og:url'), expected)) return true;
  }
  const jsonLd = [...String(body).matchAll(/<script\b(?=[^>]*type=["']application\/ld\+json["'])[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  return jsonLd.some(([, text]) => {
    try { return jsonLdIdentityMatches(JSON.parse(text), username); } catch (_) { return false; }
  });
}

function embeddedJsonIdentity(body, username) {
  const scripts = [...String(body).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  for (const [, script] of scripts) {
    if (script.length > 32768) continue;
    const start = script.search(/[\[{]/);
    if (start < 0) continue;
    const end = Math.max(script.lastIndexOf('}'), script.lastIndexOf(']'));
    if (end < start) continue;
    try {
      const data = JSON.parse(script.slice(start, end + 1));
      if (jsonIdentityMatches(data, username)) return true;
      if (jsonLdIdentityMatches(data, username)) return true;
    } catch (_) { /* Scripts that are not a JSON value are ignored. */ }
  }
  return false;
}

function manualIdentityMarkerType(site, username, body, contentType) {
  const text = String(body || '');
  if (!text) return null;
  if (shellLoginOrChallenge(text)) return null;
  if (/json/i.test(String(contentType || '')) || /^[\s]*[\[{]/.test(text)) {
    try {
      const data = JSON.parse(text);
      if (jsonIdentityMatches(data, username)) return 'json_exact_handle';
      if (site?.name === 'X (Twitter)' && data?.provider_name === 'X' &&
          typeof data.author_url === 'string') {
        const author = new URL(data.author_url);
        const escaped = String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (author.protocol === 'https:' && !author.username && !author.password &&
            !author.search && !author.hash &&
            ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(author.hostname.toLowerCase()) &&
            new RegExp(`^/${escaped}/?$`, 'i').test(author.pathname)) return 'x_author_url_exact_handle';
      }
    } catch (_) { /* A non-JSON shell is not identity evidence. */ }
  }
  if (embeddedJsonIdentity(text, username)) return 'embedded_json_exact_handle';
  const marker = typeof site?.positiveMsg === 'string' ? site.positiveMsg.trim() : '';
  const markerPresent = marker.includes('{}') && text.includes(marker.replace(/\{\}/g, username));
  if (markerPresent) return 'positive_marker_exact_handle';
  if (htmlMetadataIdentity(site, text, username)) {
    if (site?.name === 'Instagram' && metaTags(text).some(([name]) => name === 'og:type')) {
      return 'instagram_og_profile_exact_handle';
    }
    return /<meta\b[^>]*(?:name|property)=["']profile:username["']/i.test(text)
      ? 'profile_username_meta' : 'json_ld_exact_handle';
  }
  return null;
}

function manualIdentityMarker(site, username, body, contentType, finalUrl) {
  return Boolean(manualIdentityMarkerType(site, username, body, contentType, finalUrl));
}

function inspectManualResponse(site, username, response) {
  const statusCode = Number(response.statusCode) || 0;
  const body = response.body || '';
  const base = { statusCode, finalUrl: response.url || null };
  if (statusCode === 403 || statusCode === 429) {
    return { outcome: 'blocked', ...base, reason: `The source returned HTTP ${statusCode}.` };
  }
  if (shellLoginOrChallenge(body)) {
    return { outcome: 'blocked', ...base, reason: 'The source returned a login wall or challenge instead of a public profile.' };
  }
  const verdict = classify(site, username, response.url || '', statusCode,
    response.headers || {}, body, 'http', response.complete === false);
  if (verdict.status === 'blocked') {
    return {
      outcome: 'blocked', ...base,
      reason: response.redirected
        ? 'The source redirected to a challenge or access block; the redirect target was not fetched.'
        : 'The source returned a challenge or access block.',
    };
  }
  const marker = statusCode >= 200 && statusCode < 300 && response.complete !== false
    ? manualIdentityMarkerType(site, username, body, response.contentType, response.url) : null;
  if (marker) {
    return {
      outcome: 'found', marker, ...base,
      reason: 'The public profile response contains an identity marker matching the exact handle.',
    };
  }
  return { outcome: 'unknown', ...base, reason: response.redirected
    ? 'The profile route redirected, so the response could not confirm identity.'
    : 'The response did not contain an identity marker matching the exact handle.' };
}

module.exports = {
  manualResult,
  manualDeadlineResult,
  termsProhibitAutomation,
  manualIdentityMarker,
  manualIdentityMarkerType,
  shellLoginOrChallenge,
  inspectManualResponse,
};
