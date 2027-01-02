'use strict';

const net = require('node:net');
const { isPrivateHost } = require('./net-guard');
const { isProfileCaptureDeniedHost } = require('./privacy-hosts');
const { isSuppressed } = require('./suppression');
const { createClue } = require('./clues');
const { validIso } = require('./enrichment');
const { activityError } = require('./activity-error');

// This module performs no I/O. Only a server-controlled adapter may provide
// observations; ordinary dork results, snippets and client claims are not
// evidence of authorship. See the integration contract exported below.
const INTEGRATION_CONTRACT = Object.freeze({
  limitation: 'No live search adapter is provided; dork results do not establish public authorship.',
  adapter: 'Only pass trusted structured observations with explicit public visibility and author attribution; never accept them from the client. Supply the actual action observedAt, including for empty results.',
  acquisition: 'Before acquisition require explicit opt-in and suppression checks. Use exact trusted HTTPS authorities, public DNS/SSRF protection, no unvalidated redirects, and enforce robots.txt for every requested path.',
  budget: 'Count every request including robots and redirects; at most two requests per host per user action. Fail closed when policy or budget is unavailable.',
  privacy: 'Do not persist observations by default; return no-store responses and render all text as text, not HTML.',
});
const MAX_CLUES = 25;
const MAX_OBSERVATIONS = 250;
const PLATFORMS = Object.freeze({
  instagram: { sourceId: 'Instagram', host: 'www.instagram.com', handle: /^[A-Za-z0-9._]{1,30}$/ },
  x: { sourceId: 'X (Twitter)', host: 'x.com', handle: /^[A-Za-z0-9_]{1,15}$/ },
});

function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  try {
    const raw = /^https:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(value);
    if (!raw || raw[4] !== undefined || raw[2].includes('%')) return null;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        raw[1].toLowerCase() !== url.hostname || (raw[2] || '/') !== url.pathname ||
        isPrivateHost(url.hostname) || net.isIP(url.hostname.replace(/^\[|\]$/g, '')) ||
        isProfileCaptureDeniedHost(url.hostname) || url.hostname.endsWith('.')) return null;
    return url;
  } catch (_) { return null; }
}

function exactProfile(value, platform, handle) {
  const url = safeUrl(value);
  if (!url || url.hostname !== platform.host || value.includes('?')) return null;
  const expected = `/${handle}`.toLowerCase();
  if (![expected, `${expected}/`].includes(url.pathname.toLowerCase())) return null;
  return url.href;
}

function activityUrl(value, platformName, handle, kind) {
  const url = safeUrl(value);
  const platform = PLATFORMS[platformName];
  if (!url || url.hostname !== platform.host) return null;
  if (platformName === 'x') {
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,25})\/?$/.exec(url.pathname);
    if (!match || match[1].toLowerCase() !== handle.toLowerCase() || value.includes('?')) return null;
  } else {
    if (!/^\/(?:p|reel)\/[A-Za-z0-9_-]{1,64}\/?$/.test(url.pathname)) return null;
    const entries = [...url.searchParams.entries()];
    if (kind === 'post' && value.includes('?')) return null;
    if (kind === 'comment' && (entries.length !== 1 || entries[0][0] !== 'comment_id' ||
        !/^\?comment_id=[0-9]{1,30}$/.test(url.search))) return null;
  }
  return url.href;
}

function trustedOrigins(values) {
  if (!Array.isArray(values)) throw new TypeError('Trusted indexed origins must be configured');
  return new Set(values.map(value => {
    const url = safeUrl(value);
    if (!url || url.href !== `${url.origin}/` || url.search) {
      throw new TypeError('Invalid trusted indexed origin');
    }
    return url.origin;
  }));
}

function createIndexedActivityParser({ indexedOrigins = [], suppression = isSuppressed } = {}) {
  const origins = trustedOrigins(indexedOrigins);
  if (typeof suppression !== 'function') throw new TypeError('Suppression checker required');
  return function parseIndexedActivity(input, observations) {
    const platform = Object.hasOwn(PLATFORMS, input?.platform) ? PLATFORMS[input.platform] : null;
    if (!input || typeof input.username !== 'string' || !input.username ||
        (platform && !platform.handle.test(input.username))) throw activityError('missing_identity');
    if (input.optIn !== true || !platform || input.sourceId !== platform.sourceId ||
        !validIso(input.observedAt)) throw activityError('malformed_body');
    if (!exactProfile(input.profileUrl, platform, input.username)) throw activityError('denied_host');
    if (!Array.isArray(observations)) throw activityError('malformed_body');
    if (observations.length > MAX_OBSERVATIONS) throw activityError('budget_exhausted');
    if (suppression(input.username, input.sourceId)) throw activityError('suppressed');

    const items = [];
    const seen = new Set();
    for (const observation of observations) {
      if (!observation || observation.visibility !== 'public' || observation.deleted === true ||
          observation.hidden === true || observation.private === true ||
          !['post', 'comment'].includes(observation.kind) ||
          !['first-party', 'indexed', 'public-archive'].includes(observation.acquisitionClass) ||
          observation.attribution?.relationship !== 'author' ||
          typeof observation.attribution.handle !== 'string' ||
          observation.attribution.handle.toLowerCase() !== input.username.toLowerCase() ||
          !exactProfile(observation.attribution.profileUrl, platform, input.username)) continue;
      const permalink = activityUrl(observation.permalink, input.platform, input.username, observation.kind);
      const source = safeUrl(observation.sourceUrl);
      const observedAt = validIso(observation.observedAt);
      const timestamp = validIso(observation.timestamp);
      const permalinkUrl = permalink && new URL(permalink);
      const dedupeKey = permalinkUrl && (input.platform === 'x'
        ? `${permalinkUrl.pathname.toLowerCase().replace(/\/$/, '')}`
        : `${permalinkUrl.pathname.replace(/\/$/, '')}${permalinkUrl.search}`);
      if (!permalink || !source || !observedAt || !timestamp ||
          (observation.acquisitionClass === 'first-party' && source.href !== permalink) ||
          (observation.acquisitionClass !== 'first-party' && !origins.has(source.origin)) ||
          seen.has(dedupeKey)) continue;
      const clue = createClue({
        kind: 'activity_trace', epistemicState: 'extracted',
        target: { handle: input.username, sourceId: input.sourceId },
        payload: { activity: 'authored', authorMarker: input.username, corroborationUrl: permalink, timestamp },
        provenance: { sourceUrl: source.href, observedAt,
          extractionMethod: { indexed: 'trusted_indexed_observation',
            'first-party': 'trusted_first_party_observation',
            'public-archive': 'trusted_public_archive_observation' }[observation.acquisitionClass] },
      });
      if (!clue) continue;
      clue.verdictContribution = 'none';
      seen.add(dedupeKey);
      items.push({ clue, kind: observation.kind, tier: 'B', source: platform.sourceId,
        permalink, timestamp, acquisitionClass: observation.acquisitionClass,
        provenance: { source: platform.sourceId, url: permalink, observedAt, tier: 'B',
          epistemicState: 'extracted', acquisitionClass: observation.acquisitionClass } });
      if (items.length === MAX_CLUES) break;
    }
    if (suppression(input.username, input.sourceId)) throw activityError('suppressed');
    const coverage = { label: 'Public/indexed only, never all', returned: items.length,
      total: null, denominator: 'unknown' };
    for (const item of items) item.provenance.coverage = { ...coverage };
    return { schemaVersion: 1, sourceId: input.sourceId, handle: input.username,
      observedAt: validIso(input.observedAt), coverage, items };
  };
}

module.exports = { MAX_CLUES, MAX_OBSERVATIONS, INTEGRATION_CONTRACT, createIndexedActivityParser,
  safeUrl, exactProfile };
