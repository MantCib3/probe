'use strict';

/*
 * Profile metadata for confirmed "found" results.
 *
 * Reads only the page the scan already fetched (no extra requests) and maps
 * standard schemas (Open Graph, Twitter cards, JSON-LD, microdata, embedded
 * app state, JSON API bodies) onto a fixed set of card fields. Which schema
 * is trusted per source comes from metadata-hints.json, which the accuracy
 * lab generates by comparing real accounts against random controls. Sources
 * without hints may use identity-bound generic head metadata. Nothing here
 * is stored.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { FIELD_REGISTRY, FIELDS, COUNT_FIELDS, SCHEMA_EPISTEMIC_STATE, validHttpsUrl, validIso, accountIdProvenance, cleanKeybaseProofs } = require('./lib/enrichment');

let cheerio = null;
const loadCheerio = () => (cheerio = cheerio || require('./lib/html-query'));

const DATE_FIELDS = new Set(['joined', 'lastActive', 'lastPosted']);
const HEAD_SCHEMAS = new Set(['open_graph', 'twitter_card', 'meta', 'html_title']);
const MAX_EXTENDED_BYTES = 524288;
const MAX_LINKS = 12;
const MAX_FORMER_HANDLES = 10;
const FORMER_HANDLE_FIELDS = new Set([
  'formerhandle', 'formerusername', 'oldhandle', 'oldusername', 'previoushandle',
  'previoususername', 'handlehistory', 'usernamehistory',
]);
const LIMITS = Object.fromEntries(['name', 'bio', 'location'].map(field => [field, FIELD_REGISTRY[field].maxLength]));
const DEFAULT_IMAGE_PATTERN = /(^|[\/_.-])(logo|default|placeholder|favicon|apple-touch|no[-_]?avatar|blank|missing|og[-_]?image|og[-_]?default|share[-_]?image|social[-_]?(card|image|share))([\/_.-]|$)/i;

/* ── Field helpers ─────────────────────────────────────────────────── */

const clean = value => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text : null;
};
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

const KEY_MAP = {
  picture: ['avatar', 'avatarurl', 'avatarurlhttps', 'avatarlarger', 'avatarmedium', 'avatarthumb', 'avatarlarge', 'avatarfull', 'avatarimage', 'avatarimageurl', 'profileimage', 'profileimageurl', 'profileimageurlhttps', 'profilepicurl', 'profilepicurlhd', 'profilepicture', 'profilephoto', 'photo', 'photourl', 'picture', 'pictureurl', 'image', 'imageurl', 'icon', 'iconimg', 'iconurl', 'userpic', 'thumbnail', 'thumbnailurl'],
  name: ['displayname', 'fullname', 'realname', 'name', 'nickname', 'nick', 'screenname', 'publicname', 'title'],
  bio: ['bio', 'bioexcerpt', 'biography', 'description', 'about', 'aboutme', 'summary', 'signature', 'tagline', 'headline', 'publicdescription', 'status', 'intro', 'profiledescription', 'shortbio', 'blurb'],
  location: ['location', 'city', 'country', 'region', 'locality', 'hometown', 'place'],
  links: ['website', 'websiteurl', 'blog', 'homepage', 'homepageurl', 'links', 'externalurl', 'sameas', 'socials'],
  joined: ['createdat', 'created', 'createdutc', 'createdon', 'creationdate', 'datecreated', 'joined', 'joinedat', 'joindate', 'joinedon', 'registered', 'registeredat', 'registrationdate', 'membersince', 'signupdate', 'memberdate'],
  followers: ['followers', 'followerscount', 'followercount', 'numfollowers', 'followerstotal', 'subscribers', 'subscriberscount', 'subscribercount', 'fans', 'fanscount', 'watchers'],
  following: ['following', 'followingcount', 'followings', 'followingscount', 'numfollowing', 'friendscount', 'followscount', 'followeescount', 'followees'],
  posts: ['postscount', 'postcount', 'numposts', 'statusescount', 'mediacount', 'articlescount', 'storiescount', 'videocount', 'videoscount', 'uploadscount', 'tweetcount', 'publicrepos', 'submissionscount', 'entriescount'],
  verified: ['verified', 'isverified', 'verifiedaccount', 'isblueverified', 'blueverified', 'verifiedbadge', 'isofficial'],
  accountId: ['id', 'userid', 'accountid', 'uid', 'pk', 'memberid', 'profileid', 'steamid', 'steamid64', 'restid', 'idstr'],
  lastActive: ['lastactive', 'lastactiveat', 'lastseen', 'lastseenat', 'lastonline', 'lastlogin', 'lastloginat', 'lastvisit', 'lastvisitat', 'lastactivity', 'lastactivityat', 'lastplayed', 'lastlogoff', 'onlineat'],
  contactEmail: ['publicemail', 'contactemail', 'email', 'emailaddress', 'businessemail'],
  lastPosted: ['lastpostedat', 'lastpostat', 'lastpost'],
  trustLevel: ['trustlevel'],
  badgeCount: ['badgecount', 'badgescount'],
  groups: ['groups', 'groupnames'],
  pronouns: ['pronouns'],
  timezone: ['timezone', 'timezonename'],
  profileViews: ['profileviewcount'],
  timeRead: ['timeread'],
};
const KEY_LOOKUP = {};
for (const [field, keys] of Object.entries(KEY_MAP)) keys.forEach(k => { if (!KEY_LOOKUP[k]) KEY_LOOKUP[k] = field; });
const USERNAME_KEYS = new Set(['username', 'login', 'screenname', 'handle', 'slug', 'username', 'nickname', 'uniqueid', 'acct', 'preferredusername', 'name', 'user', 'account', 'accountname', 'profilename', 'vanity', 'customurl', 'urlkey', 'userslug', 'nick']);
const normKey = key => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

function scalarFor(field, value) {
  if (value === null || value === undefined) return null;
  if (field === 'accountId') return typeof value === 'string' && value.length > 0 && value.length <= 64 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value : null;
  if (field === 'groups' && !Array.isArray(value)) return null;
  if ((field === 'pronouns' || field === 'timezone') && typeof value !== 'string') return null;
  if (field === 'verified') return value === true || value === 'true' || value === 1 ? 'true' : null;
  if (typeof value === 'string' || typeof value === 'number') {
    const text = clean(value);
    if (!text) return null;
    if (COUNT_FIELDS.has(field) && !/^\d[\d,.\s]*[kKmM]?$/.test(text)) return null;
    if (field === 'picture' && !/^(https?:)?\/\/|^\//.test(text)) return null;
    if (field === 'accountId' && !/^[A-Za-z0-9_:.-]{1,64}$/.test(text)) return null;
    if (field === 'contactEmail' && !EMAIL.test(text)) return null;
    return text;
  }
  if (Array.isArray(value)) {
    if (field === 'links') {
      const list = value.map(v => (typeof v === 'string' ? v : v && (v.url || v.href || v.link))).filter(v => typeof v === 'string' && /^https?:/.test(v));
      return list.length ? list.slice(0, MAX_LINKS).join(' | ') : null;
    }
    if (field === 'groups') {
      const list = value.map(v => typeof v === 'string' ? v : v && typeof v.name === 'string' ? v.name : null).filter(Boolean);
      return list.length ? list : null;
    }
    return null;
  }
  if (typeof value === 'object') {
    if (field === 'picture') return scalarFor(field, value.url || value.src || value.large || value.medium || value.original || value.href || (Array.isArray(value.urlList) && value.urlList[0]) || (Array.isArray(value.url_list) && value.url_list[0]));
    if (field === 'location') return scalarFor(field, value.name || value.city || value.addressLocality || value.country);
    if (COUNT_FIELDS.has(field)) return scalarFor(field, value.count || value.total || value.totalCount);
  }
  return null;
}

function mapObject(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const field = KEY_LOOKUP[normKey(key)];
    if (!field || out[field]) continue;
    const scalar = scalarFor(field, value);
    if (scalar) out[field] = { value: scalar, key };
  }
  return out;
}

/* Finds the object most likely describing the requested user: it must carry
 * the username under a username-like key, ranked by mappable field count. */
function findUserObject(root, username) {
  const target = username.toLowerCase();
  let best = null;
  let visited = 0;
  const walk = (node, depth, path) => {
    if (!node || typeof node !== 'object' || depth > 14 || visited > 60000) return;
    visited++;
    if (Array.isArray(node)) { node.slice(0, 200).forEach((child, i) => walk(child, depth + 1, [...path, String(i)])); return; }
    const hasUsername = Object.entries(node).some(([k, v]) => typeof v === 'string' && v.toLowerCase().replace(/^@/, '') === target && USERNAME_KEYS.has(normKey(k)));
    if (hasUsername) {
      const mapped = mapObject(node);
      const numericId = !mapped.accountId && Object.entries(node).some(([key, value]) =>
        KEY_LOOKUP[normKey(key)] === 'accountId' && typeof value === 'number' &&
        Number.isFinite(value) && /^[A-Za-z0-9_:.-]{1,64}$/.test(String(value)));
      const score = Object.keys(mapped).length + (numericId ? 1 : 0);
      if (!best || score > best.score) best = { score, mapped, object: node, path };
    }
    for (const [key, child] of Object.entries(node)) if (child && typeof child === 'object') walk(child, depth + 1, [...path, key]);
  };
  walk(root, 0, []);
  return best;
}

function extractFormerHandles(site, username, body) {
  if (typeof body !== 'string' || !body.trim()) return [];
  let json;
  try { json = JSON.parse(body); } catch (_) { return []; }
  const hint = hintFor(site);
  let account;
  let accountPath;
  if (hint?.accountObject && !hint.accountObject.source) {
    try {
      validateAccountObjectRule(hint.accountObject);
      const selected = selectAccountObject(json, username, hint.accountObject, true);
      account = selected?.object;
      accountPath = selected?.path;
    } catch (_) { return []; }
  } else {
    const selected = findUserObject(json, username);
    account = selected?.object;
    accountPath = selected?.path;
  }
  if (!account || Array.isArray(account)) return [];

  const found = [];
  const seen = new Set([username.toLowerCase()]);
  const add = (value, fieldPath, dates = {}) => {
    if (typeof value !== 'string') return;
    const handle = value.trim();
    if (!/^[A-Za-z0-9._-]{1,50}$/.test(handle) || seen.has(handle.toLowerCase())) return;
    seen.add(handle.toLowerCase());
    const validDate = date => typeof date === 'string' && validIso(date) ? validIso(date) : null;
    found.push({
      formerHandle: handle,
      fieldPath,
      ...(validDate(dates.firstSeen) ? { firstSeen: validDate(dates.firstSeen) } : {}),
      ...(validDate(dates.superseded) ? { superseded: validDate(dates.superseded) } : {}),
      ...(validDate(dates.changedAt) ? { changedAt: validDate(dates.changedAt) } : {}),
    });
  };
  const path = [...(accountPath || [])];
  for (const [key, raw] of Object.entries(account)) {
    if (!FORMER_HANDLE_FIELDS.has(normKey(key))) continue;
    const fieldPath = fullFieldPath([...path, key]);
    if (!fieldPath) continue;
    const items = Array.isArray(raw) ? raw.slice(0, MAX_FORMER_HANDLES * 4) : [raw];
    for (const item of items) {
      if (typeof item === 'string') {
        add(item, fieldPath);
        continue;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const valueKey = Object.keys(item).find(candidate =>
        ['handle', 'username', 'formerhandle', 'formerusername', 'oldhandle', 'oldusername',
          'previoushandle', 'previoususername'].includes(normKey(candidate)));
      if (!valueKey || typeof item[valueKey] !== 'string') continue;
      add(item[valueKey], fieldPath, {
        firstSeen: item.firstSeen || item.first_seen,
        superseded: item.superseded || item.supersededAt || item.superseded_at,
        changedAt: item.changedAt || item.changed_at || item.renamedAt || item.renamed_at,
      });
    }
  }
  return found.slice(0, MAX_FORMER_HANDLES);
}

function parseLossless(text) {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' ? context.source : value);
}

function atPath(root, path) {
  return path.reduce((node, key) => node && typeof node === 'object' && Object.hasOwn(node, key) ? node[key] : undefined, root);
}

function fullFieldPath(path) {
  return path.every(key => /^[A-Za-z0-9_$-]+$/.test(key)) ? path.join('.') : null;
}

function captureMappedId(mapped, root, path) {
  const object = atPath(root, path);
  if (!object || typeof object !== 'object') return;
  const entry = mapObject(object).accountId;
  if (entry) mapped.accountId = { ...entry, fieldPath: fullFieldPath([...path, entry.key]) };
}

/* ── Schema extractors ─────────────────────────────────────────────── */

function isSelfLink(link, siteHost) {
  try {
    const host = new URL(link).hostname.replace(/^www\./, '');
    return host === siteHost || host.endsWith(`.${siteHost}`) || /^api\./.test(host);
  } catch (_) { return true; }
}

function extractAll(body, contentType, username, siteHost = '') {
  const schemas = {};
  const put = (schema, field, value, detail, fieldPath) => {
    let text = scalarFor(field, value);
    if (text && field === 'links') {
      text = text.split(' | ').filter(link => !isSelfLink(link, siteHost)).join(' | ') || null;
    }
    if (!text) return;
    schemas[schema] = schemas[schema] || {};
    if (!schemas[schema][field]) schemas[schema][field] = { value: text, ...(detail ? { detail } : {}), ...(fieldPath ? { fieldPath } : {}) };
  };

  const trimmed = body.trimStart();
  if (/json/i.test(contentType) || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json = JSON.parse(trimmed);
      const user = findUserObject(json, username);
      const mapped = user ? user.mapped : (json && typeof json === 'object' && !Array.isArray(json) ? mapObject(json.data && typeof json.data === 'object' ? json.data : json) : {});
      const objectPath = user ? user.path : (json?.data && typeof json.data === 'object' ? ['data'] : []);
      captureMappedId(mapped, parseLossless(trimmed), objectPath);
      for (const [field, entry] of Object.entries(mapped)) put('json_api', field, entry.value, entry.key, entry.fieldPath);
      return { schemas, signals: { isJson: true, userObjectMatched: Boolean(user) } };
    } catch (_) { /* fall through to HTML */ }
  }

  const $ = loadCheerio().load(body);
  const meta = name => clean($(`meta[property="${name}"]`).attr('content')) || clean($(`meta[name="${name}"]`).attr('content'));

  put('open_graph', 'picture', meta('og:image') || meta('og:image:url') || meta('og:image:secure_url'));
  put('open_graph', 'name', meta('og:title'));
  put('open_graph', 'bio', meta('og:description'));
  const first = meta('profile:first_name');
  const last = meta('profile:last_name');
  if (first || last) put('open_graph', 'name', [first, last].filter(Boolean).join(' '), 'profile:first/last_name');
  const ogType = meta('og:type');
  const profileUsername = meta('profile:username');

  put('twitter_card', 'picture', meta('twitter:image') || meta('twitter:image:src'));
  put('twitter_card', 'name', meta('twitter:title'));
  put('twitter_card', 'bio', meta('twitter:description'));

  put('meta', 'bio', meta('description'));
  put('meta', 'name', meta('author'));
  put('html_title', 'name', $('title').first().text());

  const relMe = $('a[rel~="me"], link[rel~="me"]').map((_, el) => $(el).attr('href')).get().filter(h => /^https?:/.test(h || ''));
  if (relMe.length) put('link_rel', 'links', relMe);
  put('link_rel', 'picture', $('link[rel="image_src"]').attr('href'));

  // JSON-LD: Person / ProfilePage.mainEntity / Organization
  const ldTypes = new Set();
  $('script[type="application/ld+json"]').each((_, el) => {
    let data;
    try { data = JSON.parse($(el).contents().text()); } catch (_) { return; }
    const nodes = [];
    const collect = node => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(collect); return; }
      if (node['@graph']) collect(node['@graph']);
      nodes.push(node);
      if (node.mainEntity) collect(node.mainEntity);
      if (node.author && typeof node.author === 'object') collect(node.author);
    };
    collect(data);
    for (const node of nodes) {
      const types = [].concat(node['@type'] || []).map(String);
      types.forEach(t => ldTypes.add(t));
      if (!types.some(t => /^(Person|Organization|ProfilePage)$/.test(t))) continue;
      if (types.includes('ProfilePage') && !node.name && !node.description) continue;
      put('json_ld', 'name', node.name || node.alternateName, types.join(','));
      put('json_ld', 'bio', node.description);
      put('json_ld', 'picture', node.image || node.logo);
      put('json_ld', 'location', node.homeLocation || node.address || node.location);
      put('json_ld', 'links', [].concat(node.sameAs || [], node.url || []));
      put('json_ld', 'joined', node.dateCreated || node.foundingDate);
      const stats = [].concat(node.interactionStatistic || []);
      const followers = stats.find(s => /Follow|Subscribe/i.test(JSON.stringify(s.interactionType || '')));
      if (followers) put('json_ld', 'followers', followers.userInteractionCount);
    }
  });

  // Microdata Person
  $('[itemscope][itemtype*="schema.org/Person"]').first().each((_, scope) => {
    const prop = name => {
      const el = $(scope).find(`[itemprop="${name}"]`).first();
      return el.length ? clean(el.attr('content') || el.attr('src') || el.attr('href') || el.text()) : null;
    };
    put('microdata', 'name', prop('name'));
    put('microdata', 'bio', prop('description'));
    put('microdata', 'picture', prop('image'));
    put('microdata', 'location', prop('homeLocation') || prop('address'));
  });

  // Embedded app state that parses as plain JSON
  const embeddedSources = [];
  $('script#__NEXT_DATA__, script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#__NUXT_DATA__').each((_, el) => {
    const id = $(el).attr('id') || $(el).attr('data-target') || 'application/json';
    try { const text = $(el).contents().text(); embeddedSources.push({ id, json: JSON.parse(text), lossless: parseLossless(text) }); } catch (_) { /* ignore */ }
  });
  let embeddedMatched = null;
  for (const source of embeddedSources) {
    const user = findUserObject(source.json, username);
    if (user && (!embeddedMatched || user.score > embeddedMatched.score)) {
      captureMappedId(user.mapped, source.lossless, user.path);
      embeddedMatched = { ...user, id: source.id };
    }
  }
  if (embeddedMatched) for (const [field, entry] of Object.entries(embeddedMatched.mapped)) put('embedded_json', field, entry.value, `${embeddedMatched.id}:${entry.key}`, entry.fieldPath);

  const html = body;
  const signals = {
    isJson: false,
    ogType,
    profileUsername,
    jsonLdTypes: [...ldTypes],
    embeddedStateIds: embeddedSources.map(s => s.id),
    embeddedUserMatched: Boolean(embeddedMatched),
    oembed: $('link[type="application/json+oembed"]').attr('href') || null,
    unparsedStateMarkers: ['__INITIAL_STATE__', '__APOLLO_STATE__', '__PRELOADED_STATE__', '__NUXT__', 'window.__data', '__remixContext', 'self.__next_f'].filter(m => html.includes(m)),
    usernameInBody: html.toLowerCase().includes(username.toLowerCase()),
    scriptCount: $('script').length,
    textLength: clean($('body').text())?.length || 0,
  };
  return { schemas, signals };
}

/* ── Hints ─────────────────────────────────────────────────────────── */

const HINTS_PATH = path.join(__dirname, 'metadata-hints.json');
let hints = { sites: {} };
try {
  hints = JSON.parse(fs.readFileSync(HINTS_PATH, 'utf8'));
  if (!hints || typeof hints.sites !== 'object') hints = { sites: {} };
} catch (_) { /* no hints → no metadata */ }

function setHints(next) { hints = next && typeof next.sites === 'object' ? next : { sites: {} }; }
function hintFor(site) { return (site && hints.sites[site.name]) || null; }
function isDiscourse(site) {
  return [site?.apiUrl, site?.checkUrl].some(url => typeof url === 'string' && /\/u\/\{\}\.json(?:[?#]|$)/i.test(url));
}

/* How much of the response the scan should read for this source. The first
 * MAX_BODY bytes still drive classification; extra bytes are only read once
 * the result is already "found", and reading stops at </head> when every
 * trusted schema lives in the head. */
function readPlan(site) {
  if (isDiscourse(site)) return { maxBytes: MAX_EXTENDED_BYTES, headOnly: false };
  const hint = hintFor(site);
  if (!hint || !hint.maxBytes) return null;
  return { maxBytes: Math.min(hint.maxBytes, MAX_EXTENDED_BYTES), headOnly: Boolean(hint.headOnly) };
}

/* ── Value finalisation ────────────────────────────────────────────── */

const stripTags = text => text.replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const truncate = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const fromCodePoint = n => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
const decodeEntities = text => text
  .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d{1,7});/g, (_, dec) => fromCodePoint(Number(dec)))
  .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name) => NAMED_ENTITIES[name]);
const PLACEHOLDER_NAMES = new Set(['private', 'anonymous', 'user', 'unknown', 'null', 'undefined', 'n/a']);

function applyTemplate(value, rule, username) {
  if (rule.prefix === undefined && rule.suffix === undefined) return value;
  const prefix = (rule.prefix || '').replace(/\{u\}/g, username);
  const suffix = (rule.suffix || '').replace(/\{u\}/g, username);
  const lower = value.toLowerCase();
  if (!lower.startsWith(prefix.toLowerCase()) || !lower.endsWith(suffix.toLowerCase())) return null;
  if (value.length <= prefix.length + suffix.length) return null;
  return value.slice(prefix.length, value.length - suffix.length);
}

function cleanName(value, username, site) {
  const u = escapeRegExp(username);
  let name = value
    .replace(new RegExp(`\\s*[(\\[]\\s*@?${u}\\s*[)\\]]`, 'ig'), '')
    .replace(new RegExp(`(^|\\s)@${u}(?=\\s|$)`, 'ig'), ' ')
    .replace(/^[\s|·:\-–—,]+|[\s|·:\-–—,]+$/g, '')
    .trim();
  for (const brand of siteBrands(site)) {
    name = name.replace(new RegExp(`\\s+[|·:\\-–—]\\s*${escapeRegExp(brand)}\\s*$`, 'i'), '').trim();
  }
  if (!name) return null;
  const lower = name.toLowerCase();
  if (lower === username.toLowerCase() || PLACEHOLDER_NAMES.has(lower)) return null;
  if (siteBrands(site).some(brand => lower === brand.toLowerCase())) return null;
  return truncate(name, LIMITS.name);
}

// Trailing " - CNET" / " | OK" style brand suffixes: the catalog name and the
// first label of the site's host.
function siteBrands(site) {
  if (!site) return [];
  const brands = new Set([String(site.name || '').trim()]);
  const host = hostOf(site);
  if (host) brands.add(host.split('.')[0]);
  return [...brands].filter(brand => brand.length >= 2);
}

function absoluteHttps(raw, pageUrl) {
  let url;
  try { url = new URL(raw, pageUrl); } catch (_) { return null; }
  if (url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.href.length > 2048) return null;
  return url.href;
}

function normaliseDate(raw) {
  const text = String(raw).trim();
  let date;
  if (/^\d{9,13}$/.test(text)) {
    const n = Number(text);
    date = new Date(text.length <= 10 ? n * 1000 : n);
  } else {
    const monthDate = text.match(/^([A-Za-z]+)\s+(?:(\d{1,2}),?\s+)?(\d{4})$/);
    if (monthDate) {
      const monthName = monthDate[1].toLowerCase();
      const month = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
        .findIndex(name => monthName === name || monthName === name.slice(0, 3) || (name === 'september' && monthName === 'sept'));
      const day = Number(monthDate[2] || 1);
      date = month < 0 ? new Date(text) : new Date(Date.UTC(Number(monthDate[3]), month, day));
      if (month >= 0 && (date.getUTCMonth() !== month || date.getUTCDate() !== day)) date = new Date(NaN);
    } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)) {
      date = new Date(`${text.replace(' ', 'T')}Z`);
    } else {
      date = new Date(text);
    }
  }
  const t = date.getTime();
  if (!Number.isFinite(t) || t < Date.UTC(1995, 0, 1) || t > Date.now() + 86400000) return null;
  return date.toISOString().slice(0, 10);
}

function normaliseCount(raw) {
  const text = String(raw).replace(/[,\s]/g, '');
  const m = text.match(/^(\d+(?:\.\d+)?)([kKmM]?)$/);
  if (!m) return null;
  const n = Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1e3 : m[2].toLowerCase() === 'm' ? 1e6 : 1);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function finalise(field, raw, rule, ctx) {
  if (field === 'mastodonFields') return raw;
  if (field === 'accountId') return scalarFor(field, raw);
  if (field === 'groups') {
    if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string')) return null;
    const groups = [...new Set(raw.map(item => stripTags(item.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')).slice(0, 40)).filter(Boolean))].slice(0, 10);
    return groups.length ? groups : null;
  }
  const reject = new Set((ctx.hint.rejectValues && ctx.hint.rejectValues[field]) || []);
  if (reject.has(raw)) return null;
  let value = stripTags(decodeEntities(String(raw)));
  if (!value || reject.has(value)) return null;
  if (field === 'name' || field === 'bio' || field === 'location') {
    value = applyTemplate(value, rule, ctx.username);
    if (!value) return null;
    value = value.trim();
  }
  switch (field) {
    case 'name': return cleanName(value, ctx.username, ctx.site);
    case 'bio': {
      const lower = value.toLowerCase().replace(/^@/, '');
      if (value.length < 2 || lower === ctx.username.toLowerCase() || /^\d+$/.test(value)) return null;
      return truncate(value, LIMITS.bio);
    }
    case 'location': return truncate(value, LIMITS.location);
    case 'picture': {
      const url = absoluteHttps(String(raw).trim(), ctx.pageUrl);
      if (!url || reject.has(url)) return null;
      let parsed;
      try { parsed = new URL(url); } catch (_) { return null; }
      return DEFAULT_IMAGE_PATTERN.test(parsed.pathname) ? null : url;
    }
    case 'links': {
      const list = String(raw).split(' | ')
        .map(link => absoluteHttps(decodeEntities(link.trim()), ctx.pageUrl))
        .filter(link => link && link.indexOf('://') === link.lastIndexOf('://'));
      return list.length ? [...new Set(list)].slice(0, MAX_LINKS) : null;
    }
    case 'joined':
    case 'lastActive': return normaliseDate(raw);
    case 'lastPosted': return normaliseDate(raw);
    case 'followers':
    case 'following':
    case 'posts': return normaliseCount(raw);
    case 'trustLevel': {
      const count = normaliseCount(raw);
      return count !== null && /^\d+$/.test(String(raw)) && count <= 10 ? count : null;
    }
    case 'badgeCount':
    case 'profileViews':
    case 'timeRead': return /^\d+$/.test(String(raw)) ? normaliseCount(raw) : null;
    case 'title': return truncate(value, 80);
    case 'pronouns': return truncate(value, 40);
    case 'timezone': return truncate(value, 64);
    case 'twitterUsername':
    case 'githubUsername': return /^[A-Za-z0-9_-]{1,50}$/.test(value) ? value : null;
    case 'verified': return String(raw) === 'true' ? true : null;
    case 'accountId': return /^[A-Za-z0-9_:.-]{1,64}$/.test(value) ? value : null;
    case 'contactEmail': return EMAIL.test(value) ? value.toLowerCase() : null;
    default: return null;
  }
}

function headSlice(body) {
  const end = body.search(/<\/head\s*>/i);
  return end > 0 ? body.slice(0, end + 7) : body;
}

/* Returns { picture?, name?, bio?, location?, links?, joined?, followers? }
 * or null. Only call for results already classified as found. */
function extractProfile(site, username, body, contentType, pageUrl) {
  return extractProfileDetails(site, username, body, contentType, pageUrl).profile;
}

// Generic metadata is a clue, not a verified attribute. Require an explicit
// page identity, and never infer identity from a username mentioned in prose.
function extractProfileDetails(site, username, body, contentType, pageUrl) {
  const hint = hintFor(site);
  const profile = extractProfileWithProvenance(site, username, body, contentType, pageUrl)?.profile || {};
  const provenance = {};
  if (!body || (contentType && !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType)) ||
      /^[\s]*[\[{]/.test(body)) {
    return { profile: Object.keys(profile).length ? profile : null, provenance };
  }
  try {
    const $ = loadCheerio().load(body);
    const meta = name => $(`meta[property="${name}"], meta[name="${name}"]`).map((_, el) => clean($(el).attr('content'))).get().filter(Boolean);
    const identities = meta('profile:username');
    const target = username.toLowerCase();
    const identityMatchesUsername = value => String(value).trim().replace(/^@/, '').toLowerCase() === target;
    if (identities.some(value => !identityMatchesUsername(value))) return { profile: Object.keys(profile).length ? profile : null, provenance };
    const expectedUrl = new URL(site.url.replace(/\{\}/g, encodeURIComponent(username)));
    const actualUrl = new URL(pageUrl || expectedUrl.href);
    const comparable = url => `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
    const usernameInUrl = (() => {
      try {
        return decodeURIComponent(expectedUrl.pathname).split('/').some(part => identityMatchesUsername(part)) ||
          expectedUrl.hostname.split('.').some(part => identityMatchesUsername(part));
      } catch (_) { return false; }
    })();
    const identityUrls = [...meta('og:url'), ...$('link[rel~="canonical"]').map((_, el) => $(el).attr('href')).get()]
      .map(value => { try { return new URL(value, actualUrl); } catch (_) { return null; } }).filter(Boolean);
    const urlMatches = url => comparable(url) === comparable(expectedUrl);
    if (identityUrls.some(url => !urlMatches(url))) return { profile: Object.keys(profile).length ? profile : null, provenance };
    const pageMatched = identities.length > 0 ||
      (usernameInUrl && comparable(actualUrl) === comparable(expectedUrl) && identityUrls.length > 0 && identityUrls.every(urlMatches));
    if (!pageMatched) return { profile: Object.keys(profile).length ? profile : null, provenance };
    const title = clean($('title').first().text()) || '';
    const heads = [...meta('og:title'), ...meta('twitter:title'), title].join(' ');
    if (/\b(log[ -]?in|sign[ -]?(?:in|up)|access denied|not found|captcha|verify (?:you|your)|just a moment)\b/i.test(heads)) {
      return { profile: Object.keys(profile).length ? profile : null, provenance };
    }
    const ctx = { site, username, hint: {}, pageUrl: actualUrl.href };
    if (!hint) {
      for (const [field, entries] of Object.entries({
        picture: [['open_graph', meta('og:image')[0] || meta('og:image:url')[0] || meta('og:image:secure_url')[0]], ['twitter_card', meta('twitter:image')[0] || meta('twitter:image:src')[0]]],
        name: [['open_graph', meta('og:title')[0]], ['twitter_card', meta('twitter:title')[0]]],
        bio: [['open_graph', meta('og:description')[0]], ['twitter_card', meta('twitter:description')[0]]],
      })) {
        for (const [schema, raw] of entries) {
          if (!raw) continue;
          const value = finalise(field, raw, {}, ctx);
          if (value === null || value === undefined) continue;
          if (field === 'picture') {
            const image = new URL(value);
            if (image.username || image.password || image.hostname === 'localhost' || image.hostname.endsWith('.localhost') ||
                net.isIP(image.hostname.replace(/^\[|\]$/g, ''))) continue;
          }
          if (field === 'bio' && /\b(log[ -]?in|sign[ -]?(?:in|up)|access denied|not found|captcha)\b/i.test(value)) continue;
          profile[field] = value;
          provenance[field] = { kind: 'extracted', schema };
          break;
        }
      }
      if (profile.bio && profile.bio === profile.name) { delete profile.bio; delete provenance.bio; }
    }
    const links = [];
    // rel=me is relative to its author, not necessarily the page subject.
    // Require the link to also be a sameAs property of an identified Person.
    $('[itemscope][itemtype]').each((_, scope) => {
      const types = ($(scope).attr('itemtype') || '').split(/\s+/);
      if (!types.some(type => /^https?:\/\/schema\.org\/Person\/?$/.test(type))) return;
      const owned = selector => $(scope).find(selector).filter((_, el) => $(el).closest('[itemscope]')[0] === scope);
      const names = owned('[itemprop~="alternateName"]').map((_, el) =>
        clean($(el).attr('content') || $(el).text())).get();
      const urls = owned('[itemprop~="url"]').map((_, el) =>
        clean($(el).attr('href') || $(el).attr('content') || $(el).text())).get();
      if ((!names.length && !urls.length) || names.some(name => !identityMatchesUsername(name)) ||
          urls.some(value => {
            try { return !urlMatches(new URL(value, actualUrl)); } catch (_) { return true; }
          })) return;
      owned('a[rel~="me"][itemprop~="sameAs"], link[rel~="me"][itemprop~="sameAs"]')
        .each((_, el) => links.push($(el).attr('href')));
    });
    $('script[type="application/ld+json"]').each((_, el) => {
      let data;
      try { data = JSON.parse($(el).contents().text()); } catch (_) { return; }
      const walk = (node, depth) => {
        if (!node || typeof node !== 'object' || depth > 12) return;
        if (Array.isArray(node)) { node.slice(0, 200).forEach(item => walk(item, depth + 1)); return; }
        const types = [].concat(node['@type'] || []);
        const nodeUrl = typeof node.url === 'string' ? (() => { try { return new URL(node.url, actualUrl); } catch (_) { return null; } })() : null;
        const nameMatches = typeof node.alternateName === 'string' && identityMatchesUsername(node.alternateName);
        const urlMatched = nodeUrl && urlMatches(nodeUrl);
        if (types.includes('Person') && (nameMatches || urlMatched) &&
            (!nodeUrl || urlMatched) && (typeof node.alternateName !== 'string' || nameMatches)) {
          links.push(...[].concat(node.sameAs || []));
        }
        for (const key of ['@graph', 'mainEntity', 'author']) walk(node[key], depth + 1);
      };
      walk(data, 0);
    });
    const safeLinks = links.filter(link => typeof link === 'string' && /^https?:\/\//i.test(link))
      .map(link => absoluteHttps(decodeEntities(link), actualUrl.href))
      .filter(link => {
        if (!link || isSelfLink(link, hostOf(site))) return false;
        const url = new URL(link);
        return !url.username && !url.password && url.hostname !== 'localhost' && !url.hostname.endsWith('.localhost') &&
          !net.isIP(url.hostname.replace(/^\[|\]$/g, ''));
      });
    const existing = Array.isArray(profile.links) ? profile.links : [];
    const combined = [...new Set([...existing, ...safeLinks])].slice(0, MAX_LINKS);
    if (combined.length > existing.length) {
      profile.links = combined;
      provenance.links = { kind: 'extracted', schema: 'rel_me_same_as' };
    }
  } catch (_) { /* Invalid pages contribute no generic metadata. */ }
  return { profile: Object.keys(profile).length ? profile : null, provenance };
}

function extractEngineProfile(site, username, body, pageUrl) {
  const policy = site.enginePolicy;
  if (!policy || policy.identity !== 'discourse-json-username' ||
      typeof policy.positiveJsonPointer !== 'string' || !policy.positiveJsonPointer.startsWith('/')) return null;
  try {
    const parts = policy.positiveJsonPointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    const identityKey = parts.pop();
    let account = JSON.parse(body);
    for (const part of parts) {
      if (!account || typeof account !== 'object' || !Object.hasOwn(account, part)) return null;
      account = account[part];
    }
    if (!account || typeof account !== 'object' || Array.isArray(account) ||
        !Object.hasOwn(account, identityKey) || !identityMatches(account[identityKey], username, {})) return null;
    const ctx = { site, username, hint: {}, pageUrl };
    const profile = {};
    const provenance = {};
    const values = {
      name: account.name,
      bio: account.bio_raw || account.bio_excerpt,
      picture: typeof account.avatar_template === 'string' ? account.avatar_template.replace(/\{size\}/g, '120') : null,
    };
    for (const [field, raw] of Object.entries(values)) {
      if (typeof raw !== 'string') continue;
      const value = finalise(field, raw, {}, ctx);
      if (value === null || value === undefined) continue;
      if (field === 'picture') {
        const url = new URL(value);
        if (url.username || url.password || url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
            net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) continue;
      }
      profile[field] = value;
      provenance[field] = { kind: 'extracted', schema: 'discourse_json' };
    }
    return Object.keys(profile).length ? { profile, provenance } : null;
  } catch (_) { return null; }
}

function cleanDisplayName(site, username, value) {
  return typeof value === 'string' ? finalise('name', value, {}, { site, username, hint: {} }) : null;
}


/* Captured-fields-only variant. Existing extractProfile/extractWith return
 * shapes stay unchanged; provenance records only the winning hint rule. */
function extractProfileWithProvenance(site, username, body, contentType, pageUrl) {
  const hint = hintFor(site);
  let extracted = extractWith(hint, site, username, body, contentType, pageUrl, true);
  // A reviewed API response may already be the captured body; reuse its
  // identity-bound mapping without initiating a follow-up request.
  if (body && hint?.followUp?.accountObject && /^[\s]*[\[{]/.test(body)) {
    const extra = extractWith(hint.followUp, site, username, body, contentType, pageUrl, true);
    if (extra) {
      extracted = extracted || { profile: {}, fields: {} };
      const hadBio = extracted.profile.bio !== undefined;
      for (const field of FIELDS) {
        if (extracted.profile[field] === undefined && extra.profile[field] !== undefined) {
          extracted.profile[field] = extra.profile[field];
          extracted.fields[field] = extra.fields[field];
        }
      }
      if (!hadBio && extracted.profile.bio && extracted.profile.bio === extracted.profile.name) {
        delete extracted.profile.bio;
        delete extracted.fields.bio;
      }
    }
  }
  const discourse = isDiscourse(site);
  if (!body || (!discourse && !hint?.accountObject)) return extracted;
  let account;
  let accountPath;
  let lossless;
  let json;
  try {
    json = JSON.parse(body);
    lossless = parseLossless(body);
    if (hint?.accountObject && !hint.accountObject.source) {
      validateAccountObjectRule(hint.accountObject);
      const selected = selectAccountObject(json, username, hint.accountObject, true);
      account = selected?.object;
      accountPath = selected?.path;
    } else if (discourse) {
      const selected = findUserObject(json, username);
      account = selected?.object;
      accountPath = selected?.path;
    }
  } catch (_) { return extracted; }
  if (!account) return extracted;
  const ctx = { site, username, hint: hint || {}, pageUrl: pageUrl || site.url.replace(/\{\}/g, encodeURIComponent(username)) };
  const result = extracted || { profile: {}, fields: {} };
  const endpoint = discourse ? 'discourse:/u/{}.json' : 'account_json';
  if (site.name === 'Keybase' && hint.keybaseProofsPath === 'them.0.proofs_summary.all' &&
      hint.fields?.keybaseProofs?.some(rule => rule.schema === 'account_json')) {
    const raw = readKeyPath(json, hint.keybaseProofsPath);
    const proofs = Array.isArray(raw) ? cleanKeybaseProofs(raw.map(item => ({
      service: item?.proof_type,
      nametag: item?.nametag,
      url: item?.service_url || item?.proof_url,
    }))) : null;
    if (proofs) {
      result.profile.keybaseProofs = proofs;
      result.fields.keybaseProofs = { schema: 'account_json', epistemicState: 'observed', endpoint };
    }
  }
  const mapped = mapObject(Object.fromEntries(Object.entries(account)
    .filter(([key]) => !['title', 'status'].includes(normKey(key)))));
  captureMappedId(mapped, lossless, accountPath);
  if (discourse) {
    delete mapped.name;
    if (typeof account.name === 'string') mapped.name = { value: account.name, key: 'name' };
    const bio = account.bio_excerpt || account.bio_raw;
    if (typeof bio === 'string') mapped.bio = { value: bio, key: 'bio_excerpt' };
    if (typeof account.title === 'string') mapped.title = { value: account.title, key: 'title' };
    const groups = [...(Array.isArray(account.groups) ? account.groups.map(group => typeof group === 'string' ? group : group?.name) : []),
      account.primary_group_name].filter(group => typeof group === 'string');
    if (groups.length) mapped.groups = { value: groups, key: 'groups' };
    if (typeof account.avatar_template === 'string') {
      try {
        const origin = new URL(site.url.replace(/\{\}/g, 'x')).origin;
        const picture = new URL(account.avatar_template.replace(/\{size\}/g, '240'), origin);
        if (picture.protocol === 'https:' && !picture.username && !picture.password) {
          mapped.picture = { value: picture.href, key: 'avatar_template' };
        }
      } catch (_) { /* invalid avatar URL */ }
    }
    for (const [field, key] of [['isAdmin', 'admin'], ['isModerator', 'moderator']]) {
      if (typeof account[key] === 'boolean' && !Object.hasOwn(result.profile, field)) {
        result.profile[field] = account[key];
        result.fields[field] = { schema: 'account_json', epistemicState: 'observed', endpoint };
      }
    }
  }
  for (const [field, entry] of Object.entries(mapped)) {
    if (field === 'contactEmail' || Object.hasOwn(result.profile, field)) continue;
    if (hint?.accountObject?.identityKey === entry.key && ['name', 'accountId'].includes(field)) continue;
    const flag = hint?.accountObject?.requireTrue?.[field];
    if (flag && readKeyPath(account, flag) !== true) continue;
    let raw = entry.value;
    if (field === 'links') raw = raw.split(' | ').filter(link => /^https?:\/\//i.test(link) && !isSelfLink(link, hostOf(site))).join(' | ');
    if (!raw) continue;
    const value = discourse && field === 'picture' && entry.key === 'avatar_template'
      ? raw : finalise(field, raw, {}, ctx);
    if (value !== null && value !== undefined) {
      const idMeta = field === 'accountId' ? accountIdProvenance(site, 'account_json', endpoint, entry.fieldPath) : null;
      if (field === 'accountId' && !idMeta) continue;
      result.profile[field] = value;
      result.fields[field] = { schema: 'account_json', epistemicState: 'observed', endpoint, ...(idMeta || {}) };
    }
  }
  for (const meta of Object.values(result.fields)) {
    if (meta.schema === 'account_json') meta.endpoint = endpoint;
  }
  return Object.keys(result.profile).length ? result : null;
}

/* The follow-up GET for fields the scan page cannot supply, or null when the
 * source has none or the scan already filled every field it would add. */
function followUpPlan(site, username, profile) {
  const hint = hintFor(site);
  const followUp = hint && hint.followUp;
  if (!followUp || !followUp.fields || typeof followUp.url !== 'string') return null;
  if (!Object.keys(followUp.fields).some(field => !profile || profile[field] === undefined)) return null;
  let url;
  try { url = new URL(followUp.url.replace(/\{\}/g, encodeURIComponent(username))); } catch (_) { return null; }
  if (url.protocol !== 'https:') return null;
  return {
    url: url.href,
    maxBytes: Math.min(followUp.maxBytes || MAX_EXTENDED_BYTES, MAX_EXTENDED_BYTES),
    headOnly: Boolean(followUp.headOnly),
  };
}

/* Fills fields missing from the scan-page profile using the follow-up
 * response. */
function mergeFollowUp(site, username, profile, body, contentType, pageUrl, requestUrl = pageUrl) {
  return mergeFollowUpWithProvenance(site, username, profile, body, contentType, pageUrl, requestUrl)?.profile || profile;
}

function mergeFollowUpWithProvenance(site, username, profile, body, contentType, pageUrl, requestUrl = pageUrl) {
  const hint = hintFor(site);
  if (!hint || !hint.followUp || !body ||
      (!hint.followUp.page && !body.toLowerCase().includes(username.toLowerCase()))) return null;
  const extra = extractWith(hint.followUp, site, username, body, contentType, pageUrl, true, requestUrl);
  if (!extra) return null;
  const merged = { ...(profile || {}) };
  const fields = {};
  for (const field of FIELDS) {
    if (merged[field] === undefined && extra.profile[field] !== undefined) {
      merged[field] = extra.profile[field];
      fields[field] = extra.fields[field];
    }
  }
  if (merged.bio && merged.name && merged.bio === merged.name) { delete merged.bio; delete fields.bio; }
  const ordered = {};
  FIELDS.forEach(field => { if (merged[field] !== undefined) ordered[field] = merged[field]; });
  return Object.keys(ordered).length ? { profile: ordered, fields } : null;
}

function extractWith(hint, site, username, body, contentType, pageUrl, withProvenance = false, requestUrl = pageUrl) {
  if (!hint || !hint.fields || !Object.keys(hint.fields).length || !body) return null;
  if (hint.accountObject) {
    try { validateAccountObjectRule(hint.accountObject); } catch (_) { return null; }
  }
  if (hint.page) {
    try { validatePageRule(hint.page); } catch (_) { return null; }
  }
  const source = hint.headOnly ? headSlice(body) : body;
  const resolvedPageUrl = pageUrl || site.url.replace(/\{\}/g, encodeURIComponent(username));
  let schemas;
  try {
    if (hint.accountObject) {
      schemas = extractAccountObject(source, username, hint.accountObject);
    } else if (hint.page) {
      schemas = {};
    } else {
      schemas = extractAll(source, contentType || '', username, hostOf(site)).schemas;
    }
    if (hint.page) schemas.page_dom = extractPage(source, username, hint.page, resolvedPageUrl, requestUrl || resolvedPageUrl);
  } catch (_) {
    return null;
  }
  const ctx = { site, username, hint, pageUrl: resolvedPageUrl };
  const profile = {};
  const fields = {};
  for (const field of FIELDS) {
    const rules = hint.fields[field];
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      const entry = schemas[rule.schema] && schemas[rule.schema][field];
      const raw = entry && entry.value;
      if (!raw) continue;
      const value = finalise(field, raw, rule, ctx);
      if (value !== null && value !== undefined) {
        const endpoint = rule.schema === 'account_json' ? (isDiscourse(site) ? 'discourse:/u/{}.json' : 'account_json') : undefined;
        const idMeta = field === 'accountId' ? accountIdProvenance(site, rule.schema, endpoint, entry.fieldPath) : null;
        if (field === 'accountId' && !idMeta) continue;
        profile[field] = value;
        if (Object.hasOwn(SCHEMA_EPISTEMIC_STATE, rule.schema)) {
          fields[field] = { schema: rule.schema, epistemicState: SCHEMA_EPISTEMIC_STATE[rule.schema],
            ...(field === 'accountId' && endpoint ? { endpoint } : {}), ...(idMeta || {}) };
        }
        break;
      }
    }
  }
  if (profile.bio && profile.name && profile.bio === profile.name) {
    delete profile.bio;
    delete fields.bio;
  }
  if (!Object.keys(profile).length) return null;
  return withProvenance ? { profile, fields } : profile;
}

const safeAccountKey = key => typeof key === 'string' && key.length > 0 &&
  !['__proto__', 'prototype', 'constructor'].includes(key);
const safeKeyPath = value => typeof value === 'string' && value.length <= 120 && value.split('.').every(safeAccountKey);
const USERNAME_SEGMENT = '{username}';

function validateAccountObjectRule(rule) {
  const fieldSpecOk = (field, spec) => FIELDS.includes(field) &&
    (safeKeyPath(spec) || (field === 'links' && Array.isArray(spec) && spec.length > 0 && spec.length <= 6 && spec.every(safeKeyPath)));
  const flagMapOk = map => map === undefined || (map && typeof map === 'object' && !Array.isArray(map) &&
    Object.entries(map).every(([field, flag]) => FIELDS.includes(field) && safeKeyPath(flag)));
  if (!Array.isArray(rule.path) || rule.path.length > 10 ||
      !validateSource(rule.source) ||
      !rule.path.every(safeAccountKey) || !safeAccountKey(rule.identityKey) ||
      !rule.fields || typeof rule.fields !== 'object' || Array.isArray(rule.fields) ||
      (rule.caseSensitive !== undefined && typeof rule.caseSensitive !== 'boolean') ||
      (rule.identityNormalization !== undefined && rule.identityNormalization !== 'mediawiki') ||
      Object.entries(rule.fields).some(([field, spec]) => !fieldSpecOk(field, spec)) ||
      !flagMapOk(rule.requireTrue) ||
      (rule.skipWhenTrue !== undefined && !safeKeyPath(rule.skipWhenTrue)) ||
      (rule.linksValueObjects !== undefined && typeof rule.linksValueObjects !== 'boolean') ||
      (rule.splitLinksWhitespace !== undefined && typeof rule.splitLinksWhitespace !== 'boolean') ||
      (rule.linksFromHtml !== undefined && !safeAccountKey(rule.linksFromHtml))) {
    throw new TypeError('Invalid reviewed account-object metadata rule.');
  }
}

function readKeyPath(object, keyPath) {
  let current = object;
  for (const key of keyPath.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function identityMatches(value, username, rule) {
  if (typeof value !== 'string') return false;
  if (rule.identityNormalization === 'mediawiki') {
    // MediaWiki stores names with spaces and an upper-cased first character.
    const norm = text => text.replace(/_/g, ' ').trim();
    const a = norm(value);
    const b = norm(username);
    return a.length > 0 && a.charAt(0).toUpperCase() + a.slice(1) === b.charAt(0).toUpperCase() + b.slice(1);
  }
  return rule.caseSensitive ? value === username : value.toLowerCase() === username.toLowerCase();
}

function extractAccountObject(body, username, rule) {
  const selection = selectAccountObject(loadAccountSource(body, rule.source), username, rule, true);
  if (!selection) return {};
  const selected = selection.object;
  const exact = atPath(loadAccountSource(body, rule.source, true), selection.path);
  const fields = {};
  for (const [field, spec] of Object.entries(rule.fields)) {
    const flag = rule.requireTrue && rule.requireTrue[field];
    if (flag && readKeyPath(selected, flag) !== true) continue;
    let raw = Array.isArray(spec) ? spec.map(keyPath => readKeyPath(selected, keyPath)).filter(Boolean) :
      readKeyPath(field === 'accountId' ? exact : selected, spec);
    if (raw === undefined) continue;
    if (field === 'links' && rule.linksValueObjects && Array.isArray(raw)) {
      raw = raw.flat().map(item => item && typeof item === 'object' && typeof item.value === 'string'
        ? item.value : item);
    }
    let value;
    if (field === 'mastodonFields' && Array.isArray(raw)) {
      value = raw.slice(0, 10).flatMap(item => {
        if (!item || typeof item.name !== 'string' || typeof item.value !== 'string') return [];
        const fieldText = text => stripTags(text.replace(/[\u0080-\u009f]/g, ' '));
        const name = fieldText(decodeEntities(item.name)).slice(0, 80);
        const $ = loadCheerio().load(item.value);
        const text = fieldText($.text()).slice(0, 500);
        const urls = [...new Set($('a[href]').map((_, el) => validHttpsUrl($(el).attr('href'))).get().filter(Boolean))].slice(0, 10);
        const verifiedAt = validIso(item.verified_at);
        return name && text ? [{ name, value: text, urls, verifiedAt }] : [];
      });
      if (!value.length) value = null;
    } else if (field === 'links' && rule.splitLinksWhitespace && typeof raw === 'string') {
      value = scalarFor(field, raw.split(/\s+/));
    } else {
      value = scalarFor(field, raw);
    }
    if (field === 'links' && value) {
      const links = value.split(' | ');
      value = (rule.splitLinksWhitespace || rule.linksValueObjects
        ? links.map(validHttpsUrl).filter(Boolean)
        : links.filter(link => /^https?:\/\//i.test(link))).join(' | ') || null;
    }
    if (value) fields[field] = { value, ...(field === 'accountId' ? { fieldPath: fullFieldPath([...selection.path, ...spec.split('.')]) } : {}) };
  }
  if (rule.linksFromHtml) {
    const html = selected[rule.linksFromHtml];
    if (typeof html === 'string') {
      const $ = loadCheerio().load(html);
      const links = [...new Set($('a[href]').map((_, el) => $(el).attr('href')).get()
        .filter(link => /^https?:\/\//i.test(link)))].slice(0, MAX_LINKS);
      if (links.length) fields.links = { value: links.join(' | ') };
    }
  }
  return { account_json: fields };
}

function selectAccountObject(account, username, rule, withPath = false) {
  const path = [];
  for (const key of rule.path) {
    if (!account || typeof account !== 'object') { account = null; break; }
    if (key === USERNAME_SEGMENT) {
      // Keyed-by-username maps: accept only one exact (case-insensitive) key.
      const keys = Object.keys(account).filter(candidate => candidate.toLowerCase() === username.toLowerCase());
      if (keys.length === 1) path.push(keys[0]);
      account = keys.length === 1 ? account[keys[0]] : null;
    } else {
      path.push(key);
      account = Object.hasOwn(account, key) ? account[key] : null;
    }
  }
  const matches = (Array.isArray(account) ? account : [account]).filter(candidate =>
    candidate && typeof candidate === 'object' && !Array.isArray(candidate) &&
    Object.hasOwn(candidate, rule.identityKey) &&
    identityMatches(candidate[rule.identityKey], username, rule));
  if (matches.length !== 1) return null;
  const selected = matches[0];
  if (rule.skipWhenTrue && readKeyPath(selected, rule.skipWhenTrue) === true) return null;
  if (Array.isArray(account)) path.push(String(account.indexOf(selected)));
  return withPath ? { object: selected, path } : selected;
}

function hostOf(site) {
  try { return new URL(String(site.url).replace(/\{\}/g, 'x')).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
}

/* ── Embedded app state and page rules ─────────────────────────────── */

const SCRIPT_SELECTOR = /^[A-Za-z0-9#._\-\[\]="' :]{1,120}$/;
const ASSIGNMENT_NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*){0,4}$/;

// Reads the balanced JSON value that starts at `start` (object or array).
function balancedJson(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : open === '[' ? ']' : null;
  if (!close) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length && i - start < 3000000; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/* Account JSON source: the whole body (default), a <script> element's JSON
 * text, or a `NAME = {…}` / `NAME = JSON.parse("…")` assignment in a script. */
function loadAccountSource(body, source, lossless = false) {
  const parse = lossless ? parseLossless : JSON.parse;
  if (!source) return parse(body);
  if (source.script) {
    const text = loadCheerio().load(body)(source.script).first().contents().text();
    return parse(text);
  }
  if (source.assignment) {
    const name = source.assignment.replace(/[.$]/g, '\\$&');
    const match = new RegExp(`${name}\\s*=\\s*(JSON\\.parse\\(\\s*)?`).exec(body);
    if (!match) throw new SyntaxError('assignment not found');
    const at = match.index + match[0].length;
    if (match[1]) {
      const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/.exec(body.slice(at, at + 3000000));
      if (!quoted) throw new SyntaxError('JSON.parse argument not a string literal');
      const literal = quoted[1][0] === "'" ? `"${quoted[1].slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"` : quoted[1];
      return parse(JSON.parse(literal));
    }
    const json = balancedJson(body, at);
    if (!json) throw new SyntaxError('assignment value is not JSON');
    return parse(json);
  }
  throw new TypeError('unknown account source');
}

function validateSource(source) {
  if (source === undefined) return true;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  const keys = Object.keys(source);
  if (keys.length !== 1) return false;
  if (keys[0] === 'script') return typeof source.script === 'string' && SCRIPT_SELECTOR.test(source.script);
  if (keys[0] === 'assignment') return typeof source.assignment === 'string' && ASSIGNMENT_NAME.test(source.assignment);
  return false;
}

/* Page rules: CSS selector + optional attribute + optional regex (one capture
 * group). An identity element must show the requested username, so generic,
 * login or challenge pages contribute nothing. */
const SELECTOR_LIMIT = 240;
function validatePageRule(rule) {
  const specOk = (spec, field) => spec && typeof spec === 'object' && !Array.isArray(spec) &&
    typeof spec.selector === 'string' && spec.selector.length > 0 && spec.selector.length <= SELECTOR_LIMIT &&
    (spec.attr === undefined || (typeof spec.attr === 'string' && /^[a-z][a-z0-9:_-]{0,40}$/i.test(spec.attr))) &&
    (spec.pattern === undefined || (typeof spec.pattern === 'string' && spec.pattern.length <= 200 && (() => { try { new RegExp(spec.pattern, 'i'); return true; } catch (_) { return false; } })())) &&
    (spec.present === undefined || (spec.present === true && field === 'verified')) &&
    (spec.all === undefined || (spec.all === true && field === 'links'));
  if (!rule || typeof rule !== 'object' || !specOk(rule.identity) ||
      (rule.identity.match !== undefined && !['equals', 'contains', 'roblox-account-id'].includes(rule.identity.match)) ||
      !rule.fields || typeof rule.fields !== 'object' || Array.isArray(rule.fields) ||
      Object.entries(rule.fields).some(([field, spec]) => !FIELDS.includes(field) || !specOk(spec, field))) {
    throw new TypeError('Invalid page metadata rule.');
  }
}

function pageValue($, spec, all = false, exact = false) {
  const nodes = $(spec.selector);
  if (!nodes.length) return null;
  const read = el => {
    const raw = spec.attr ? $(el).attr(spec.attr) : $(el).text();
    if (typeof raw !== 'string') return null;
    const text = exact ? (spec.pattern ? raw.slice(0, 2000) : raw) : raw.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!spec.pattern) return text || null;
    const match = new RegExp(spec.pattern, 'i').exec(text);
    if (!match || (exact && raw.length > text.length && match.index + match[0].length === text.length)) return null;
    const value = match[1] !== undefined ? match[1] : match[0];
    return (exact ? value : value.trim()) || null;
  };
  if (all) return nodes.toArray().slice(0, 20).map(read).filter(Boolean);
  return read(nodes.first());
}

function extractPage(body, username, rule, pageUrl, requestUrl) {
  const $ = loadCheerio().load(body);
  const identity = pageValue($, rule.identity);
  if (!identity) return {};
  if (rule.identity.match === 'roblox-account-id') {
    if (!/^[1-9]\d{0,19}$/.test(identity)) return {};
    let responseUrl, sourceUrl;
    try {
      responseUrl = new URL(pageUrl);
      sourceUrl = new URL(requestUrl);
    } catch (_) { return {}; }
    const validRobloxUrl = url => url.protocol === 'https:' && url.hostname === 'www.roblox.com' &&
      !url.username && !url.password && !url.port && !url.hash;
    const isUsernameLookup = url => validRobloxUrl(url) && url.pathname === '/user.aspx' &&
      url.searchParams.getAll('username').length === 1 &&
      url.searchParams.get('username').toLowerCase() === username.toLowerCase();
    if (!validRobloxUrl(responseUrl) || !isUsernameLookup(sourceUrl)) return {};
    const canonicalProfile = /^\/users\/([1-9]\d{0,19})\/profile\/?$/.exec(responseUrl.pathname);
    if (canonicalProfile ? canonicalProfile[1] !== identity : !isUsernameLookup(responseUrl)) return {};
  } else {
    const shown = identity.toLowerCase().replace(/^@/, '');
    const target = username.toLowerCase();
    if (rule.identity.match === 'contains' ? !shown.includes(target) : shown !== target) return {};
  }
  const fields = {};
  for (const [field, spec] of Object.entries(rule.fields)) {
    if (field === 'verified') { if ($(spec.selector).length) fields.verified = { value: 'true' }; continue; }
    if (field === 'links') {
      const list = pageValue($, spec, true);
      const links = (list || []).filter(link => /^https?:\/\//i.test(link));
      if (links.length) fields.links = { value: [...new Set(links)].slice(0, MAX_LINKS).join(' | ') };
      continue;
    }
    const value = pageValue($, spec, false, field === 'accountId');
    if (value) fields[field] = { value, ...(field === 'accountId' ? {
      fieldPath: `dom:${encodeURIComponent(spec.selector)}@${spec.attr ? `attr:${spec.attr}` : 'text'}`,
    } : {}) };
  }
  return fields;
}

// Shipped hints must be valid: fail at startup, not silently during scans.
for (const [name, hint] of Object.entries(hints.sites)) {
  for (const part of [hint, hint && hint.followUp]) {
    if (!part) continue;
    if (part.accountObject) {
      try { validateAccountObjectRule(part.accountObject); }
      catch (_) { throw new TypeError(`Invalid accountObject metadata hint for "${name}".`); }
    }
    if (part.page) {
      try { validatePageRule(part.page); }
      catch (_) { throw new TypeError(`Invalid page metadata hint for "${name}".`); }
    }
  }
}

module.exports = {
  FIELDS,
  HEAD_SCHEMAS,
  MAX_EXTENDED_BYTES,
  SCHEMA_EPISTEMIC_STATE,
  extractAll,
  extractProfile,
  extractProfileDetails,
  extractEngineProfile,
  cleanDisplayName,
  extractProfileWithProvenance,
  extractFormerHandles,
  extractWith,
  findUserObject,
  followUpPlan,
  hintFor,
  mapObject,
  mergeFollowUp,
  mergeFollowUpWithProvenance,
  readPlan,
  setHints,
  validateAccountObjectRule,
  validatePageRule,
};
