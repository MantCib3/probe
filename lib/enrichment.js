'use strict';

const { isPrivateHost } = require('./net-guard');
const catalog = require('../sites.json');

const FIELD_REGISTRY = Object.freeze({
  picture: { label: 'Picture', kind: 'url', maxLength: 2048 },
  name: { label: 'Name', kind: 'text', maxLength: 80 },
  bio: { label: 'Bio', kind: 'text', maxLength: 1000 },
  location: { label: 'Location', kind: 'text', maxLength: 80 },
  links: { label: 'Links', kind: 'urls', maxItems: 12, maxLength: 2048 },
  joined: { label: 'Joined', kind: 'date' },
  followers: { label: 'Followers', kind: 'count', integer: false, min: 0 },
  following: { label: 'Following', kind: 'count', integer: false, min: 0 },
  posts: { label: 'Posts', kind: 'count', integer: false, min: 0 },
  verified: { label: 'Verified', kind: 'verified' },
  accountId: { label: 'Account ID', kind: 'accountId', maxLength: 64 },
  lastActive: { label: 'Last active', kind: 'date' },
  contactEmail: { label: 'Public email', kind: 'email', maxLocalLength: 64, maxDomainLength: 190 },
  lastPosted: { label: 'Last posted', kind: 'calendarDate' },
  trustLevel: { label: 'Trust level', kind: 'count', integer: true, min: 0, max: 10 },
  badgeCount: { label: 'Badge count', kind: 'count', integer: true, min: 0 },
  groups: { label: 'Groups', kind: 'textList', maxItems: 10, maxLength: 40, stripControls: true },
  pronouns: { label: 'Pronouns', kind: 'text', maxLength: 40, stripControls: true },
  timezone: { label: 'Timezone', kind: 'text', maxLength: 64, stripControls: true },
  title: { label: 'Title', kind: 'text', maxLength: 80, stripControls: true },
  profileViews: { label: 'Profile views', kind: 'count', integer: true, min: 0 },
  timeRead: { label: 'Time read', kind: 'count', integer: true, min: 0 },
  isAdmin: { label: 'Admin', kind: 'boolean' },
  isModerator: { label: 'Moderator', kind: 'boolean' },
  twitterUsername: { label: 'Twitter username', kind: 'text', maxLength: 50, stripControls: true },
  githubUsername: { label: 'GitHub username', kind: 'text', maxLength: 50, stripControls: true },
  mastodonFields: { label: 'Mastodon profile fields', kind: 'profileFields', maxItems: 10 },
  keybaseProofs: { label: 'Keybase proofs (public claims)', kind: 'keybaseProofs', maxItems: 12, maxLength: 80 },
});
const FIELDS = Object.freeze(Object.keys(FIELD_REGISTRY));
const FIELD_ALLOWLIST = new Set(FIELDS);
const COUNT_FIELDS = new Set(FIELDS.filter(field => FIELD_REGISTRY[field].kind === 'count'));
const SCHEMAS = Object.freeze(['open_graph', 'twitter_card', 'meta', 'html_title', 'json_ld',
  'microdata', 'embedded_json', 'json_api', 'account_json', 'page_dom', 'link_rel']);
const SCHEMA_ALLOWLIST = new Set(SCHEMAS);
const EPISTEMIC_STATES = Object.freeze(['observed', 'extracted']);
const EPISTEMIC_ALLOWLIST = new Set(EPISTEMIC_STATES);
const SCHEMA_EPISTEMIC_STATE = Object.freeze({
  open_graph: 'extracted', twitter_card: 'extracted', meta: 'extracted',
  html_title: 'extracted', json_ld: 'extracted', link_rel: 'extracted',
  microdata: 'observed', embedded_json: 'observed', json_api: 'observed',
  account_json: 'observed', page_dom: 'observed',
});

function truncate(value, max) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function validHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.href.length <= 2048 && !url.username && !url.password &&
      !isPrivateHost(url.hostname) ? url.href : null;
  } catch (_) {
    return null;
  }
}

function cleanKeybaseProofs(value) {
  if (!Array.isArray(value)) return null;
  const proofs = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const clean = text => typeof text === 'string'
      ? text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 80) : '';
    const service = clean(item.service);
    const nametag = clean(item.nametag);
    const url = typeof item.url === 'string' &&
      !/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(item.url)
      ? validHttpsUrl(item.url) : null;
    if (!service || !nametag || !url) continue;
    const key = JSON.stringify([service, nametag, url]);
    if (seen.has(key)) continue;
    seen.add(key);
    proofs.push({ service, nametag, url });
    if (proofs.length === 12) break;
  }
  return proofs.length ? proofs : null;
}

function validIso(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (month < 1 || month > 12 || day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59) return null;
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 ||
      calendar.getUTCDate() !== day) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

function hostFrom(url) {
  try { return new URL(url).hostname || null; } catch (_) { return null; }
}

function accountIdProvenance(site, schema, endpoint, fieldPath) {
  const namespace = hostFrom(site?.urlMain) || hostFrom(site?.url);
  let validPath = typeof fieldPath === 'string' && fieldPath.length <= 240 &&
    /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(fieldPath) &&
    !fieldPath.split('.').some(key => ['__proto__', 'prototype', 'constructor'].includes(key));
  if (schema === 'page_dom' && typeof fieldPath === 'string' && fieldPath.length <= 1200) {
    const match = /^dom:([^@]+)@(text|attr:[a-z][a-z0-9:_-]{0,40})$/i.exec(fieldPath);
    try {
      const selector = match && decodeURIComponent(match[1]);
      validPath = Boolean(selector && selector.length <= 240 && !/[\u0000-\u001f\u007f-\u009f]/.test(selector) &&
        encodeURIComponent(selector) === match[1]);
    } catch (_) { validPath = false; }
  }
  if (!namespace || isPrivateHost(namespace) ||
      !['account_json', 'json_api', 'embedded_json', 'page_dom'].includes(schema) ||
      (schema === 'account_json' ? !['account_json', 'discourse:/u/{}.json'].includes(endpoint) : endpoint !== undefined) ||
      !validPath) return null;
  const original = catalog.find(entry => entry.name === site?.name &&
    entry.url === site.url && entry.urlMain === site.urlMain &&
    entry.apiUrl === site.apiUrl && entry.checkUrl === site.checkUrl);
  let stability = namespace === 'lichess.org' ? 'derived' : 'unverified';
  if (original && schema === 'account_json' && (
    (['github.com', 'codeberg.org'].includes(namespace) && endpoint === 'account_json' && fieldPath === 'id') ||
    (namespace === 'meta.discourse.org' && endpoint === 'account_json' && /^users\.\d+\.id$/.test(fieldPath)) ||
    (namespace === 'discuss.python.org' && endpoint === 'discourse:/u/{}.json' && fieldPath === 'user.id')
  )) stability = 'stable';
  return { fieldPath, namespace, stability };
}

function buildEnrichment({ site, username, profile, fields, fetchedUrl, evidence, fetchedAt, metadataHintsHash } = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
      !fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  const profileUrlRaw = site && typeof site.url === 'string'
    ? site.url.replace(/\{\}/g, encodeURIComponent(String(username || '')))
    : null;
  const profileUrl = profileUrlRaw ? validHttpsUrl(profileUrlRaw) : null;
  const fetchedUrlValid = fetchedUrl ? validHttpsUrl(fetchedUrl) : null;
  const explicitFetchedAt = validIso(fetchedAt);
  const evidenceFetchedAt = validIso(evidence?.checkedAt);
  const resolvedFetchedAt = explicitFetchedAt || evidenceFetchedAt || new Date().toISOString();
  const host = hostFrom(fetchedUrlValid) || hostFrom(profileUrl) || null;
  const sourceId = (typeof site?.sourceId === 'string' && site.sourceId) ||
    (typeof site?.id === 'string' && site.id) ||
    (typeof evidence?.sourceId === 'string' && evidence.sourceId) ||
    (typeof evidence?.source?.sourceId === 'string' ? evidence.source.sourceId : null);
  const sourceName = site && typeof site.name === 'string' ? site.name : null;
  const outFields = {};

  for (const field of FIELDS) {
    if (!Object.hasOwn(profile, field) || profile[field] === undefined || profile[field] === null ||
        profile[field] === '' || !Object.hasOwn(fields, field)) continue;
    const meta = fields[field];
    if (!meta || typeof meta !== 'object') continue;
    if ((profile[field] === false && !['isAdmin', 'isModerator'].includes(field)) ||
        (profile[field] === 0 && !COUNT_FIELDS.has(field)) ||
        (typeof profile[field] === 'number' && !Number.isFinite(profile[field]))) continue;
    const schema = meta.schema;
    if (!SCHEMA_ALLOWLIST.has(schema) || SCHEMA_EPISTEMIC_STATE[schema] !== meta.epistemicState ||
        !EPISTEMIC_ALLOWLIST.has(meta.epistemicState) || meta.epistemicState === 'inferred') continue;

    let value = profile[field];
    let idProvenance;
    if (field === 'accountId') {
      idProvenance = accountIdProvenance(site, schema, meta.endpoint, meta.fieldPath);
      if (typeof value !== 'string' || value.length < 1 || value.length > 64 ||
          /[\u0000-\u001f\u007f-\u009f]/.test(value) || !idProvenance ||
          meta.namespace !== idProvenance.namespace || meta.stability !== idProvenance.stability) continue;
    } else if (field === 'picture') {
      value = typeof value === 'string' ? validHttpsUrl(value) : null;
    } else if (field === 'links') {
      const list = Array.isArray(value) ? value : typeof value === 'string'
        ? value.split(' | ') : [];
      value = [...new Set(list.map(validHttpsUrl).filter(Boolean))].slice(0, FIELD_REGISTRY.links.maxItems);
      if (!value.length) value = null;
    } else if (field === 'keybaseProofs') {
      value = cleanKeybaseProofs(value);
    } else if (field === 'mastodonFields') {
      if (!Array.isArray(value)) continue;
      value = value.slice(0, 10).flatMap(item => {
        if (!item || typeof item.name !== 'string' || typeof item.value !== 'string') return [];
        const clean = (text, max) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
        const name = clean(item.name, 80), text = clean(item.value, 500);
        const urls = Array.isArray(item.urls) ? [...new Set(item.urls.map(validHttpsUrl).filter(Boolean))].slice(0, 10) : [];
        return name && text ? [{ name, value: text, urls, verifiedAt: item.verifiedAt ? validIso(item.verifiedAt) : null }] : [];
      });
      if (!value.length) continue;
    } else if (['trustLevel', 'badgeCount', 'profileViews', 'timeRead'].includes(field)) {
      if (!Number.isSafeInteger(value) || value < 0 || (field === 'trustLevel' && value > 10)) continue;
    } else if (field === 'isAdmin' || field === 'isModerator') {
      if (typeof value !== 'boolean') continue;
    } else if (field === 'lastPosted') {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          !validIso(`${value}T00:00:00Z`)) continue;
    } else if (field === 'groups') {
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) continue;
      value = [...new Set(value.map(item => item.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 40)).filter(Boolean))].slice(0, 10);
      if (!value.length) continue;
    } else if (field === 'pronouns' || field === 'timezone' || field === 'title' || field === 'twitterUsername' || field === 'githubUsername') {
      if (typeof value !== 'string') continue;
      value = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, FIELD_REGISTRY[field].maxLength);
    } else if (['name', 'bio', 'location'].includes(field) && typeof value === 'string') {
      value = truncate(value, FIELD_REGISTRY[field].maxLength);
    } else if (typeof value === 'string') {
      value = truncate(value, 2048);
    } else if (typeof value !== 'boolean' && typeof value !== 'number') {
      continue;
    }
    if (value === null || value === undefined || value === '') continue;
    outFields[field] = {
      value,
      provenance: {
        epistemicState: meta.epistemicState,
        schema,
        source: { sourceId, name: sourceName, host },
        // observedAt is the evidence-schema name for the same captured-page
        // instant; fetchedAt stays for v1 consumers (additive only).
        observedAt: resolvedFetchedAt,
        fetchedAt: resolvedFetchedAt,
        ...(meta.endpoint === 'account_json' || meta.endpoint === 'discourse:/u/{}.json' ? { endpoint: meta.endpoint } : {}),
        ...(idProvenance || {}),
      },
    };
  }

  if (!Object.keys(outFields).length) return null;
  return {
    schemaVersion: 1,
    kind: 'profile_enrichment',
    verdictContribution: 'none',
    metadataHintsHash: metadataHintsHash ?? null,
    observedAt: resolvedFetchedAt,
    fetchedAt: resolvedFetchedAt,
    source: {
      sourceId, name: sourceName, host,
      profileUrl, fetchedUrl: fetchedUrlValid,
    },
    fields: outFields,
  };
}

module.exports = {
  FIELD_REGISTRY, FIELDS, FIELD_ALLOWLIST, COUNT_FIELDS, SCHEMAS, SCHEMA_ALLOWLIST,
  EPISTEMIC_STATES, EPISTEMIC_ALLOWLIST, SCHEMA_EPISTEMIC_STATE,
  validHttpsUrl, validIso, accountIdProvenance, cleanKeybaseProofs, buildEnrichment,
};
