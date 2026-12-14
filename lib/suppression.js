'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

function suppressionDigest(key, username, sourceId) {
  const input = `probe-suppression-v1\n${sourceId ? `${sourceId}\n` : ''}${username.trim().toLowerCase()}`;
  return crypto.createHmac('sha256', key).update(input).digest('hex');
}

function createSuppression(env = process.env, logger = console) {
  const key = env.SUPPRESSION_HMAC_KEY || '';
  const file = env.SUPPRESSION_FILE || '';
  const hasList = Object.hasOwn(env, 'SUPPRESSION_HASHES') || Boolean(file);
  const configured = Boolean(key && hasList);
  let fileEntries = new Set();
  let lastCheck = -Infinity;
  let lastMtime = null;
  let fileUnavailable = false;
  const parse = lines => {
    const entries = new Set();
    let invalid = 0;
    for (const raw of lines) {
      const entry = raw.trim();
      if (!entry || entry.startsWith('#')) continue;
      if (/^[0-9a-f]{64}$/.test(entry)) entries.add(entry);
      else invalid++;
    }
    if (invalid) logger.warn(`[suppression] invalid_entries=${invalid}`);
    return entries;
  };
  const entries = parse((env.SUPPRESSION_HASHES || '').split(','));
  if (hasList && !key) logger.error('[suppression] list configured without key; suppression off');
  else if (!configured) logger.log('[suppression] off');
  else logger.log('[suppression] configured');

  function unavailable() {
    const error = new Error('suppression_list_unavailable');
    error.code = 'SUPPRESSION_LIST_UNAVAILABLE';
    return error;
  }
  function refresh() {
    const now = Date.now();
    if (!file) return;
    if (now - lastCheck < 60000) {
      if (fileUnavailable) throw unavailable();
      return;
    }
    lastCheck = now;
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (fileUnavailable || mtime !== lastMtime) {
        fileEntries = parse(fs.readFileSync(file, 'utf8').split(/\r?\n/));
        lastMtime = mtime;
      }
      fileUnavailable = false;
    } catch (error) {
      fileUnavailable = true;
      logger.error(`[suppression] file reload failed (${error.code || 'error'}); checks unavailable`);
      throw unavailable();
    }
  }
  function isSuppressed(username, sourceId) {
    if (!configured) return false;
    refresh();
    const contains = digest => entries.has(digest) || fileEntries.has(digest);
    return contains(suppressionDigest(key, username)) ||
      Boolean(sourceId && contains(suppressionDigest(key, username, sourceId)));
  }
  return { isSuppressed, suppressionConfigured: () => configured };
}

let suppression;
function current() {
  if (!suppression) suppression = createSuppression();
  return suppression;
}
// URL-pin suppression hook (Brief F). A URL pin carries no username
// field, so derive candidate usernames from the path segments (and a
// username-shaped query value) and check each against the global
// list and, when the host matches a catalogue source, that source's
// list. Suppression policy itself is owned elsewhere; this is only
// the consistent check hook for URL-shaped targets.
function suppressedUrlCandidates(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch (_) { return { candidates: [], hostname: '' }; }
  const candidates = new Set();
  const add = value => {
    let decoded;
    try { decoded = decodeURIComponent(value); } catch (_) { return; }
    decoded = decoded.replace(/^@/, '').trim();
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(decoded)) candidates.add(decoded);
  };
  for (const segment of url.pathname.split('/')) if (segment) add(segment);
  for (const key of ['username', 'user', 'handle', 'profile']) {
    const value = url.searchParams.get(key);
    if (value) add(value);
  }
  return { candidates: [...candidates], hostname: url.hostname.toLowerCase() };
}
function isSuppressedUrl(rawUrl, sites = [], check = null) {
  const isSuppressed = check || ((username, sourceId) => current().isSuppressed(username, sourceId));
  const { candidates, hostname } = suppressedUrlCandidates(rawUrl);
  if (!candidates.length) return false;
  const host = hostname.replace(/^www\./, '');
  const sourceIds = (sites || [])
    .filter(site => {
      if (!site?.sourceId || !site.url) return false;
      try {
        return new URL(String(site.url).replaceAll('{}', 'probe')).hostname
          .toLowerCase().replace(/^www\./, '') === host;
      } catch (_) { return false; }
    })
    .map(site => site.sourceId);
  return candidates.some(candidate => isSuppressed(candidate) ||
    sourceIds.some(sourceId => isSuppressed(candidate, sourceId)));
}

// Brief G: paid surfaces fail closed when suppression is not
// configured or the list is unavailable; a suppressed username is
// refused before any reservation or fetch. Returns null when clear,
// otherwise a public error code. `checker` is injectable for tests.
function paidSuppressionBlock(username, sourceId, checker = current()) {
  if (!username || typeof username !== 'string') return 'suppression_unavailable';
  if (!checker.suppressionConfigured()) return 'suppression_unconfigured';
  try {
    return checker.isSuppressed(username, sourceId) ? 'suppressed' : null;
  } catch (error) {
    if (error && error.code === 'SUPPRESSION_LIST_UNAVAILABLE') return 'suppression_unavailable';
    throw error;
  }
}

// Identify candidate usernames in a direct URL pin so suppression
// applies there too: catalogue profile templates (path, query and
// subdomain placeholders) give source-scoped candidates, and any
// remaining path segment / subdomain label that looks like a
// username is a whole-username candidate. Over-blocking a URL that
// merely contains a suppressed name is the privacy-safe direction.
const USERNAME_SEGMENT = /^[A-Za-z0-9._-]{1,50}$/;
function normaliseForTemplate(value) {
  return value.replace(/\/+$/, '').replace('://www.', '://');
}
function templateRegex(template) {
  const parts = normaliseForTemplate(template).split('{}');
  if (parts.length !== 2) return null;
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escape(parts[0])}([^/?&#]+)${escape(parts[1])}(?:[/?#].*)?$`, 'i');
}
function urlSuppressionCandidates(urlValue, sites = []) {
  let parsed;
  try { parsed = new URL(urlValue); } catch (_) { return []; }
  const candidates = [];
  const seen = new Set();
  const add = (username, sourceId) => {
    let decoded;
    try { decoded = decodeURIComponent(username); } catch (_) { return; }
    decoded = decoded.replace(/^@/, '');
    if (!USERNAME_SEGMENT.test(decoded)) return;
    const key = `${sourceId || ''}\n${decoded.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ username: decoded, sourceId: sourceId || null });
  };
  const href = normaliseForTemplate(parsed.href);
  for (const site of sites) {
    if (!site || site.defunct || !site.sourceId) continue;
    for (const template of [site.url, site.apiUrl, site.checkUrl]) {
      if (typeof template !== 'string' || !template.includes('{}')) continue;
      const regex = templateRegex(template);
      const match = regex && href.match(regex);
      if (match) add(match[1], site.sourceId);
    }
  }
  for (const segment of parsed.pathname.split('/')) {
    if (segment) add(segment, null);
  }
  const labels = parsed.hostname.split('.');
  if (labels.length > 2) add(labels[0], null);
  return candidates;
}
function urlSuppressionBlock(urlValue, sites, checker = current()) {
  if (!checker.suppressionConfigured()) return 'suppression_unconfigured';
  for (const candidate of urlSuppressionCandidates(urlValue, sites)) {
    const block = paidSuppressionBlock(candidate.username, candidate.sourceId, checker);
    if (block) return block;
  }
  return null;
}

module.exports = {
  createSuppression, suppressionDigest, paidSuppressionBlock,
  urlSuppressionCandidates, urlSuppressionBlock,
  suppressedUrlCandidates, isSuppressedUrl,
  isSuppressed: (username, sourceId) => current().isSuppressed(username, sourceId),
  suppressionConfigured: () => current().suppressionConfigured(),
  currentSuppression: current,
};
