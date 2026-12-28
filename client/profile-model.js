const ENRICHMENT_FIELDS = new Set(PROFILE_FIELD_NAMES);
const ENRICHMENT_SCHEMAS = new Set([
  'open_graph', 'twitter_card', 'meta', 'html_title', 'json_ld', 'microdata',
  'embedded_json', 'json_api', 'account_json', 'page_dom', 'link_rel',
]);
// Captured-page fields are only ever captured (observed in the body) or
// extracted (parsed from page metadata). 'inferred' is reserved for
// client-derived clues such as linked accounts and is never accepted from
// an enrichment envelope, so an imported bundle cannot relabel a field.
const ENRICHMENT_SCHEMA_STATES = {
  open_graph: 'extracted', twitter_card: 'extracted', meta: 'extracted',
  html_title: 'extracted', json_ld: 'extracted', link_rel: 'extracted',
  microdata: 'observed', embedded_json: 'observed', json_api: 'observed',
  account_json: 'observed', page_dom: 'observed',
};
const PROFILE_PROVENANCE_ORDER = Object.freeze([
  'picture', 'name', 'bio', 'location', 'joined', 'followers', 'following',
  'posts', 'verified', 'accountId', 'lastActive', 'lastPosted', 'trustLevel',
  'badgeCount', 'groups', 'pronouns', 'timezone', 'title', 'profileViews',
  'timeRead', 'isAdmin', 'isModerator', 'contactEmail', 'links',
  'twitterUsername', 'githubUsername', 'mastodonFields', 'keybaseProofs',
]);

let linkMatchers = [];
let catalogueRecheckSources = new Map();
function buildLinkMatchers(sites) {
  catalogueRecheckSources = new Map();
  for (const site of Array.isArray(sites) ? sites : []) {
    if (!site || site.defunct || typeof site.name !== 'string' || typeof site.url !== 'string' ||
        !site.url.includes('{}')) continue;
    try {
      const marker = 'recheckplaceholder';
      const profile = new URL(site.url.replace(/\{\}/g, marker));
      const main = new URL((site.urlMain || site.url).replace(/\{\}/g, marker));
      if (profile.protocol !== 'https:' || main.protocol !== 'https:' ||
          !safeProvenanceHost(main.hostname)) continue;
      const hostPattern = profile.hostname.split(marker)
        .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[a-z0-9-]+');
      const source = { host: main.hostname, profileHostPattern: new RegExp(`^${hostPattern}$`) };
      if (catalogueRecheckSources.has(site.name)) catalogueRecheckSources.set(site.name, null);
      else catalogueRecheckSources.set(site.name, source);
    } catch (_) {}
  }
  linkMatchers = (Array.isArray(sites) ? sites : []).filter(site => site && !site.defunct && typeof site.url === 'string' && site.url.includes('{}'))
    .map(site => {
      try {
        const template = site.url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
        if (template.indexOf('{}') < 3 && !/^\{\}\./.test(template)) return null;
        const pattern = template.split('{}').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([A-Za-z0-9._-]{1,50})');
        return { name: site.name, regex: new RegExp(`^${pattern}/?$`, 'i') };
      } catch (_) { return null; }
    }).filter(Boolean);
}

function linkedAccountsFor(links) {
  const found = [];
  for (const link of links || []) {
    const bare = link.replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    const hit = linkMatchers.find(matcher => matcher.regex.test(bare));
    if (hit) found.push({ site: hit.name, username: bare.match(hit.regex)[1], url: link });
  }
  return found.slice(0, 12);
}

function validEnrichmentDate(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, , zone] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const h = Number(hour), min = Number(minute), sec = Number(second);
  const calendar = new Date(Date.UTC(y, m - 1, d));
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== m - 1 ||
      calendar.getUTCDate() !== d || h > 23 || min > 59 || sec > 59) return null;
  if (zone !== 'Z') {
    const [, offsetHour, offsetMinute] = zone.match(/^[+-](\d{2}):(\d{2})$/) || [];
    if (offsetHour === undefined || Number(offsetHour) > 14 || Number(offsetMinute) > 59 ||
        (Number(offsetHour) === 14 && Number(offsetMinute) !== 0)) return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function normaliseProfileField(field, rawValue) {
  const meta = PROFILE_FIELDS[field];
  if (!meta) return null;
  if (meta.kind === 'url') return httpsUrl(rawValue);
  if (meta.kind === 'urls') {
    return Array.isArray(rawValue)
      ? [...new Set(rawValue.map(httpsUrl).filter(Boolean))].slice(0, meta.maxItems)
      : [];
  }
  if (meta.kind === 'text') {
    const value = typeof rawValue === 'string' && meta.stripControls ? stripControls(rawValue) : rawValue;
    if (typeof value !== 'string' || !value.trim()) return null;
    if (field === 'name' || field === 'bio' || field === 'location') {
      return (value.length > meta.maxLength
        ? `${value.slice(0, meta.maxLength - 1).trimEnd()}…` : value).trim();
    }
    return value.trim().slice(0, meta.maxLength);
  }
  if (meta.kind === 'date') {
    return typeof rawValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawValue) ? rawValue : null;
  }
  if (meta.kind === 'calendarDate') {
    return typeof rawValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawValue) &&
      validEnrichmentDate(`${rawValue}T00:00:00Z`) ? rawValue : null;
  }
  if (meta.kind === 'count') {
    if (meta.integer) {
      return Number.isSafeInteger(rawValue) && rawValue >= meta.min &&
        (meta.max === undefined || rawValue <= meta.max) ? rawValue : null;
    }
    return Number.isFinite(rawValue) && rawValue >= meta.min
      ? Math.round(rawValue) : null;
  }
  if (meta.kind === 'verified') return rawValue === true;
  if (meta.kind === 'accountId') {
    return typeof rawValue === 'string' && rawValue.length > 0 && rawValue.length <= meta.maxLength &&
      !/[\u0000-\u001f\u007f-\u009f]/.test(rawValue)
      ? rawValue : null;
  }
  if (meta.kind === 'email') {
    return typeof rawValue === 'string' &&
      new RegExp(`^[^\\s@<>"]{1,${meta.maxLocalLength}}@[^\\s@<>"]{1,${meta.maxDomainLength}}$`).test(rawValue)
      ? rawValue : null;
  }
  if (meta.kind === 'textList') {
    if (!Array.isArray(rawValue) || !rawValue.every(value => typeof value === 'string')) return null;
    const values = [...new Set(rawValue.map(value =>
      (meta.stripControls ? stripControls(value) : value).trim().slice(0, meta.maxLength)).filter(Boolean))]
      .slice(0, meta.maxItems);
    return values.length ? values : null;
  }
  if (meta.kind === 'keybaseProofs') {
    if (!Array.isArray(rawValue)) return null;
    const values = [], seen = new Set();
    for (const item of rawValue) {
      if (!item || typeof item.service !== 'string' || typeof item.nametag !== 'string') continue;
      const service = stripControls(item.service).trim().slice(0, meta.maxLength);
      const nametag = stripControls(item.nametag).trim().slice(0, meta.maxLength);
      const url = httpsUrl(item.url);
      if (!service || !nametag || !url) continue;
      const key = JSON.stringify([service, nametag, url]);
      if (seen.has(key)) continue;
      seen.add(key);
      values.push({ service, nametag, url });
      if (values.length === meta.maxItems) break;
    }
    return values.length ? values : null;
  }
  if (meta.kind === 'profileFields') {
    if (!Array.isArray(rawValue)) return null;
    const values = rawValue.slice(0, meta.maxItems).flatMap(item => {
      if (!item || typeof item.name !== 'string' || typeof item.value !== 'string') return [];
      const clean = (text, max) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
      const name = clean(item.name, 80);
      const value = clean(item.value, 500);
      const urls = Array.isArray(item.urls) ? [...new Set(item.urls.map(httpsUrl).filter(Boolean))].slice(0, 10) : [];
      return name && value ? [{ name, value, urls, verifiedAt: validEnrichmentDate(item.verifiedAt) }] : [];
    });
    return values.length ? values : null;
  }
  if (meta.kind === 'boolean') return typeof rawValue === 'boolean' ? rawValue : null;
  return null;
}

function normaliseProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const profile = {};
  for (const field of PROFILE_FIELD_NAMES) profile[field] = normaliseProfileField(field, raw[field]);
  profile.linkedAccounts = linkedAccountsFor(profile.links);
  const hasAny = PROFILE_FIELD_NAMES.some(field => {
    const meta = PROFILE_FIELDS[field];
    if (meta.kind === 'verified') return profile[field] === true;
    if (meta.kind === 'count' || meta.kind === 'boolean') return profile[field] !== null;
    if (meta.kind === 'urls') return profile[field].length > 0;
    return Boolean(profile[field]);
  });
  return hasAny ? profile : null;
}

// Always return a profile/enrichment pair; status eligibility remains a
// caller decision so exports and cluster suggestions can inspect legacy pins.
function profileView(resultOrPin) {
  const container = resultOrPin && typeof resultOrPin === 'object' && !Array.isArray(resultOrPin)
    ? resultOrPin : null;
  const profile = container ? normaliseProfile(container.profile) : null;
  return {
    profile,
    enrichment: profile ? normaliseEnrichment(container.enrichment, profile) : null,
  };
}

function capturedPublicProfileLinks(profile) {
  if (!profile || typeof profile !== 'object') return [];
  const links = [];
  const add = (url, field) => {
    const safe = httpsUrl(url);
    if (safe) links.push({ url: safe, field });
  };
  for (const url of Array.isArray(profile.links) ? profile.links : []) add(url, 'links');
  for (const item of Array.isArray(profile.mastodonFields) ? profile.mastodonFields : []) {
    for (const url of Array.isArray(item?.urls) ? item.urls : []) add(url, 'mastodonFields');
  }
  for (const proof of Array.isArray(profile.keybaseProofs) ? profile.keybaseProofs : []) {
    add(proof?.url, 'keybaseProofs');
  }
  const bioUrls = typeof profile.bio === 'string' &&
    !/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(profile.bio)
    ? profile.bio.match(/https:\/\/[^\s<>"']+/gi) || [] : [];
  for (const url of bioUrls) add(url.replace(/[).,;]+$/, ''), 'bio');
  const seen = new Set();
  return links.filter(link => {
    const key = JSON.stringify([link.field, link.url]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function enrichmentStateLabel(state) {
  return state === 'observed' ? 'captured' : state;
}

function provenanceSourceLabel(source) {
  if (!source) return '';
  const name = typeof source.name === 'string' ? source.name.trim() : '';
  const host = typeof source.host === 'string' ? source.host : '';
  return name && host && name.toLowerCase() !== host ? `${name} (${host})` : (name || host);
}

function formatObservedAt(value) {
  const iso = validEnrichmentDate(value);
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '';
}

function normalizedFieldValue(field, value) {
  if (!ENRICHMENT_FIELDS.has(field)) return null;
  const profile = normaliseProfile({ [field]: value });
  return profile ? profile[field] : null;
}

function safeProvenanceHost(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 253) return null;
  const candidate = value.trim().toLowerCase();
  try {
    const parsed = new URL(`https://${candidate}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' ||
        parsed.search || parsed.hash || parsed.host !== candidate ||
        isPrivateProfileHost(parsed.hostname)) return null;
    return parsed.hostname;
  } catch (_) { return null; }
}

// Only catalog sources with tested account-ID capture contracts are eligible.
const STABLE_ID_SOURCES = Object.freeze({
  'GitHub': { host: 'github.com', profile: /^\/[^/]+\/?$/, captureHost: 'api.github.com',
    capture: /^\/users\/[^/]+\/?$/, endpoint: 'account_json', fieldPath: /^id$/ },
  'Codeberg': { host: 'codeberg.org', profile: /^\/[^/]+\/?$/, captureHost: 'codeberg.org',
    capture: /^\/api\/v1\/users\/[^/]+\/?$/, endpoint: 'account_json', fieldPath: /^id$/ },
  'Discourse': { host: 'meta.discourse.org', profile: /^\/u\/[^/]+\/?$/, captureHost: 'meta.discourse.org',
    capture: /^\/u\/[^/]+\/summary\.json$/, endpoint: 'account_json', fieldPath: /^users\.\d+\.id$/ },
  'discuss.python.org forum': { host: 'discuss.python.org', profile: /^\/u\/[^/]+\/?$/, captureHost: 'discuss.python.org',
    capture: /^\/u\/[^/]+\.json$/, endpoint: 'discourse:/u/{}.json', fieldPath: /^user\.id$/ },
  'Lichess': { host: 'lichess.org', profile: /^\/@\/[^/]+\/?$/ },
  'Gravatar': { host: 'gravatar.com', profileHost: 'en.gravatar.com', profile: /^\/[^/]+\/?$/ },
});

function stableIdSource(container) {
  if (!container || typeof container.name !== 'string' ||
      !Object.hasOwn(STABLE_ID_SOURCES, container.name)) return null;
  const source = STABLE_ID_SOURCES[container.name];
  try {
    const url = new URL(container.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        url.hostname !== (source.profileHost || source.host) || !source.profile.test(url.pathname) ||
        url.search || url.hash) return null;
    return source;
  } catch (_) { return null; }
}

function recheckIdSource(container) {
  const known = stableIdSource(container);
  if (known) return known;
  const source = catalogueRecheckSources.get(container?.name);
  if (!source) return null;
  try {
    const url = new URL(container.url);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      source.profileHostPattern.test(url.hostname) && !url.search && !url.hash ? source : null;
  } catch (_) { return null; }
}

function stableAccountId(container) {
  const source = stableIdSource(container);
  if (!source?.fieldPath || container.status !== 'found') return null;
  const view = profileView(container);
  const enrichment = view.enrichment;
  const entry = enrichment?.fields?.accountId;
  const provenance = entry?.provenance;
  if (!entry || provenance.stability !== 'stable' || provenance.namespace !== source.host ||
      provenance.schema !== 'account_json' || provenance.endpoint !== source.endpoint ||
      !source.fieldPath.test(provenance.fieldPath || '') ||
      provenance.source.host !== source.captureHost || enrichment.source.host !== source.captureHost) return null;
  try {
    const profileUrl = new URL(enrichment.source.profileUrl);
    const fetchedUrl = new URL(enrichment.source.fetchedUrl);
    if (profileUrl.href !== new URL(container.url).href || fetchedUrl.hostname !== source.captureHost ||
        fetchedUrl.protocol !== 'https:' || fetchedUrl.port || fetchedUrl.search || fetchedUrl.hash ||
        !source.capture.test(fetchedUrl.pathname)) return null;
    const profileHandle = profileUrl.pathname.split('/').filter(Boolean).pop();
    const fetchedHandle = fetchedUrl.pathname.split('/').filter(Boolean)[source.host === 'codeberg.org' ? 3 : 1]
      ?.replace(/\.json$/, '');
    if (!profileHandle || !fetchedHandle || profileHandle.toLowerCase() !== fetchedHandle.toLowerCase()) return null;
  } catch (_) { return null; }
  return entry.value;
}

function validAccountIdFieldPath(value, schema) {
  if (typeof value !== 'string') return false;
  if (schema === 'page_dom') {
    if (value.length > 1200) return false;
    const match = /^dom:([^@]+)@(text|attr:[a-z][a-z0-9:_-]{0,40})$/i.exec(value);
    try {
      const selector = match && decodeURIComponent(match[1]);
      return Boolean(selector && selector.length <= 240 &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(selector) && encodeURIComponent(selector) === match[1]);
    } catch (_) { return false; }
  }
  return value.length <= 240 && /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(value) &&
    !value.split('.').some(key => ['__proto__', 'prototype', 'constructor'].includes(key));
}

function normaliseEnrichment(raw, profile) {
  if (!profile || !raw || typeof raw !== 'object' || Array.isArray(raw) ||
      raw.schemaVersion !== 1 || raw.kind !== 'profile_enrichment' ||
      raw.verdictContribution !== 'none' ||
      !validEnrichmentDate(raw.observedAt || raw.fetchedAt) ||
      !raw.source || typeof raw.source !== 'object' || Array.isArray(raw.source) ||
      !raw.fields || typeof raw.fields !== 'object' || Array.isArray(raw.fields)) return null;

  const source = raw.source;
  const sourceId = typeof source.sourceId === 'string' ? source.sourceId.slice(0, 128) : null;
  const sourceName = typeof source.name === 'string' ? source.name.slice(0, 120) : null;
  const sourceHost = safeProvenanceHost(source.host);
  const fields = {};
  for (const [field, entry] of Object.entries(raw.fields)) {
    if (!ENRICHMENT_FIELDS.has(field) || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
        !entry.provenance || typeof entry.provenance !== 'object' || Array.isArray(entry.provenance)) continue;
    const provenance = entry.provenance;
    if (!ENRICHMENT_SCHEMAS.has(provenance.schema) ||
        ENRICHMENT_SCHEMA_STATES[provenance.schema] !== provenance.epistemicState) continue;
    const provenanceSource = provenance.source;
    if (!provenanceSource || typeof provenanceSource !== 'object' || Array.isArray(provenanceSource)) continue;
    const host = safeProvenanceHost(provenanceSource.host);
    const observedAt = validEnrichmentDate(provenance.observedAt || provenance.fetchedAt);
    // Provenance without a source host or an observation time is not
    // provenance: drop the field so the UI reports it as unavailable
    // rather than presenting an undated clue as captured evidence.
    if (!host || !observedAt) continue;

    const value = normalizedFieldValue(field, entry.value);
    const matchesProfile = field === 'links' && Array.isArray(value) && Array.isArray(profile.links)
      ? value.length > 0 && value.every(link => profile.links.includes(link))
      : JSON.stringify(value) === JSON.stringify(profile[field]);
    if (value === null || value === undefined || value === '' || !matchesProfile) continue;
    const rawFieldUrl = httpsUrl(provenance.fetchedUrl);
    const fieldUrl = rawFieldUrl && new URL(rawFieldUrl).hostname === host && !new URL(rawFieldUrl).port
      ? rawFieldUrl : null;
    fields[field] = {
      value,
      provenance: {
        epistemicState: provenance.epistemicState,
        schema: provenance.schema,
        source: {
          sourceId: typeof provenanceSource.sourceId === 'string' ? provenanceSource.sourceId.slice(0, 128) : null,
          name: typeof provenanceSource.name === 'string' ? provenanceSource.name.slice(0, 120) : null,
          host,
        },
        observedAt,
        fetchedAt: observedAt,
        ...(fieldUrl ? { fetchedUrl: fieldUrl } : {}),
        ...(provenance.tier === 'follow_up' && fieldUrl ? { tier: 'follow_up' } : {}),
        ...(['verified-identity', 'unverified-identity'].includes(provenance.identityVerification)
          ? { identityVerification: provenance.identityVerification } : {}),
        ...(['verified-public', 'unverified-visibility'].includes(provenance.visibilityVerification)
          ? { visibilityVerification: provenance.visibilityVerification } : {}),
        ...(['account_json', 'discourse:/u/{}.json'].includes(provenance.endpoint) ? { endpoint: provenance.endpoint } : {}),
        ...(field === 'accountId' && validAccountIdFieldPath(provenance.fieldPath, provenance.schema) &&
          safeProvenanceHost(provenance.namespace) === provenance.namespace &&
          ['stable', 'derived', 'unverified'].includes(provenance.stability)
          ? { fieldPath: provenance.fieldPath, namespace: provenance.namespace, stability: provenance.stability } : {}),
      },
    };
  }
  const profileUrl = httpsUrl(source.profileUrl);
  const fetchedUrl = httpsUrl(source.fetchedUrl);
  return {
    schemaVersion: 1,
    kind: 'profile_enrichment',
    verdictContribution: 'none',
    observedAt: validEnrichmentDate(raw.observedAt || raw.fetchedAt),
    fetchedAt: validEnrichmentDate(raw.observedAt || raw.fetchedAt),
    source: { sourceId, name: sourceName, host: sourceHost, profileUrl, fetchedUrl },
    fields,
  };
}

function profileProvenanceHtml(profile, enrichment, isCurrentCapture = false) {
  const lines = [];
  let missingProvenance = false;
  let partialLinks = false;
  for (const field of PROFILE_PROVENANCE_ORDER) {
    let label = PROFILE_FIELDS[field].label;
    const value = profile[field];
    const displayed = field === 'picture' ? Boolean(value)
      : field === 'links' ? Array.isArray(value) && value.length > 0
        : field === 'verified' ? value === true
          : value !== null && value !== undefined && value !== '';
    const entry = enrichment?.fields?.[field];
    if (!displayed) continue;
    const matchingLinks = field === 'links' && Array.isArray(value) && Array.isArray(entry?.value) && entry.value.length > 0 &&
      entry.value.every(link => value.includes(link));
    if (!entry || (!matchingLinks && JSON.stringify(entry.value) !== JSON.stringify(value))) {
      missingProvenance = true;
      continue;
    }
    if (matchingLinks && entry.value.length < value.length) {
      label += ` (only: ${entry.value.join(', ')})`;
      missingProvenance = true;
      partialLinks = true;
    }
    const { epistemicState, schema, source, observedAt, fetchedAt, fetchedUrl, tier,
      identityVerification, visibilityVerification } = entry.provenance;
    const stateLabel = enrichmentStateLabel(epistemicState);
    const plainState = { captured: 'seen on the page (captured)', extracted: 'taken from page data (extracted)', inferred: 'worked out from a link (inferred)' }[stateLabel] || stateLabel;
    const parts = [plainState, schema, provenanceSourceLabel(source)];
    if (tier === 'follow_up') parts.push('from a follow-up check (follow-up collection)');
    if (identityVerification) parts.push(identityVerification);
    if (visibilityVerification) parts.push(visibilityVerification);
    const observed = formatObservedAt(observedAt || fetchedAt);
    if (observed) parts.push(`seen ${observed}`);
    const link = fetchedUrl ? ` · <a href="${escHtml(fetchedUrl)}" target="_blank" rel="noopener noreferrer">Page this came from (captured URL)</a>` : '';
    lines.push(`<li>${escHtml(label)} — ${parts.filter(Boolean).map(escHtml).join(' · ')}${link}</li>`);
  }
  const linksEntry = enrichment?.fields?.links;
  const recordedLinks = Array.isArray(linksEntry?.value) && Array.isArray(profile.links) &&
    linksEntry.value.every(link => profile.links.includes(link)) ? linksEntry.value : [];
  const linksWithProvenance = new Set(recordedLinks);
  const attributedAccounts = profile.linkedAccounts.filter(account => linksWithProvenance.has(account.url));
  if (attributedAccounts.length && linksEntry) {
    const linksProvenance = linksEntry.provenance;
    const parts = ['worked out from a link (inferred)', 'from a link on the profile',
      provenanceSourceLabel(linksProvenance.source)];
    const observed = formatObservedAt(linksProvenance.observedAt || linksProvenance.fetchedAt);
    if (observed) parts.push(`seen ${observed}`);
    const label = attributedAccounts.length < profile.linkedAccounts.length
      ? `Linked accounts (only: ${attributedAccounts.map(account => account.url).join(', ')})`
      : 'Linked accounts';
    lines.push(`<li>${escHtml(label)} — ${parts.filter(Boolean).map(escHtml).join(' · ')}</li>`);
  }
  if (attributedAccounts.length < profile.linkedAccounts.length) missingProvenance = true;
  if (missingProvenance) {
    lines.push(isCurrentCapture || partialLinks
      ? '<li>Where this came from is unavailable (provenance unavailable) — one or more details shown have no matching source record; treat as an unverified clue.</li>'
      : '<li>Where this came from is unavailable (provenance unavailable) — saved before source tracking began; treat as an unverified clue.</li>');
  }
  return lines.length
    ? `<details class="profile-provenance"><summary>Where each detail came from (field provenance) · clues only, not proof of identity</summary><ul>${lines.join('')}</ul></details>`
    : '';
}
