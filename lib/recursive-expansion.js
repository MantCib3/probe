'use strict';

const { isValidUsername } = require('./validation');
const { createRecursiveBudget } = require('./recursive-budget');
const { fetchAudit } = require('./bluesky-plc');
const { probeWithDeadline, usernamePreflight, profileCaptureDeniedHost } = require('./probe-engine');
const { normalizeResult } = require('./classifier');
const { presentResult } = require('./evidence-grade');
const { isSuppressed } = require('./suppression');
const { sourceCooldownResult, recordSourceHealth } = require('./scan-scheduler');
const { PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT } = require('./config');
const { validHttpsUrl } = require('./enrichment');

const DEFAULTS = Object.freeze({ maxDepth: 2, maxBreadth: 5, maxNodes: 10, requests: 600, perHost: 10 });
const MAXIMA = Object.freeze({ maxDepth: 3, maxBreadth: 10, maxNodes: 20, requests: 2400, perHost: 20 });
const EXPANSION_DEADLINE_MS = 5 * 60 * 1000;

function parseLimits(input) {
  if (input === undefined) return { ...DEFAULTS };
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(DEFAULTS, key))) throw new TypeError('Invalid limits');
  const limits = { ...DEFAULTS, ...input };
  for (const key of Object.keys(DEFAULTS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > MAXIMA[key]) {
      throw new TypeError('Invalid limits');
    }
  }
  return limits;
}

// Only exact, path-based catalogue templates can identify a linked handle.
// The link itself is never fetched.
function linkedHandle(site, input) {
  if (typeof site.url !== 'string' || (site.url.match(/\{\}/g) || []).length !== 1) return null;
  try {
    const marker = 'probeuniquemarker';
    const template = new URL(site.url.replace('{}', marker));
    const link = new URL(input);
    if (template.protocol !== 'https:' || template.username || template.password || template.search || template.hash ||
        link.protocol !== 'https:' || link.username || link.password || link.search || link.hash ||
        template.origin !== link.origin || !template.pathname.includes(marker)) return null;
    const [before, after] = template.pathname.split(marker);
    if (!link.pathname.startsWith(before) || !link.pathname.endsWith(after)) return null;
    const value = link.pathname.slice(before.length, link.pathname.length - after.length || undefined);
    return isValidUsername(value) ? value : null;
  } catch (_) { return null; }
}

function discoveries(result, sites) {
  if (!result || result.status !== 'found') return [];
  const leads = [];
  const provenance = (field, method, extra = {}) => ({
    sourceUrl: result.enrichment?.source?.fetchedUrl || result.url,
    sourcePlatform: result.name || 'unknown',
    sourceProfile: result.url || 'unknown',
    sourceId: field?.provenance?.source?.sourceId || result.sourceId || null,
    observedAt: field?.provenance?.observedAt || null,
    tier: field?.provenance?.schema || null,
    epistemicState: field?.provenance?.epistemicState || null,
    extractionMethod: method, ...extra,
  });
  const addUrl = (raw, field, fieldName) => {
    if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(raw)) return;
    const url = validHttpsUrl(raw);
    if (!url || profileCaptureDeniedHost(new URL(url).hostname)) return;
    for (const site of sites) {
      const value = linkedHandle(site, url);
      if (!value) continue;
      leads.push({ value, label: 'Profile link matched a catalogued profile path',
        discoveryKind: 'profile_link', linkedSourceId: site.sourceId,
        provenance: provenance(field, 'catalogue_profile_link',
          { linkedSourceId: site.sourceId || null, linkUrl: url, field: fieldName }) });
      break;
    }
  };
  for (const clue of result.clues || []) {
    if (clue?.kind === 'former_username' && isValidUsername(clue.payload?.formerHandle)) {
      const source = clue.payload?.sourceName || result.name || 'source';
      const currentHandle = clue.target?.handle || result.username || 'account';
      leads.push({ value: clue.payload.formerHandle,
        label: `Former handle shown by ${source} for @${currentHandle}`,
        discoveryKind: 'former_username', provenance: clue.provenance || null });
    }
  }
  const field = result.enrichment?.fields?.links;
  const links = field?.value;
  if (Array.isArray(links)) for (const url of links.slice(0, 12)) addUrl(url, field, 'links');
  for (const [name, hosts, label] of [
    ['twitterUsername', ['x.com', 'twitter.com'], 'captured Twitter username'],
    ['githubUsername', ['github.com'], 'captured GitHub username'],
  ]) {
    const captured = result.enrichment?.fields?.[name];
    if (!isValidUsername(captured?.value)) continue;
    const site = sites.find(site => {
      try {
        const url = new URL(site.url.replace('{}', 'probeuniquemarker'));
        return site.sourceId && url.protocol === 'https:' && !url.username && !url.password &&
          hosts.includes(url.hostname.toLowerCase()) && !profileCaptureDeniedHost(url.hostname);
      } catch (_) { return false; }
    });
    if (site) leads.push({ value: captured.value, label,
      discoveryKind: label, linkedSourceId: site.sourceId,
      provenance: provenance(captured, 'captured_profile_field', { field: name, linkedSourceId: site.sourceId }) });
  }
  const proofs = result.enrichment?.fields?.keybaseProofs;
  if (Array.isArray(proofs?.value)) {
    for (const proof of proofs.value.slice(0, 12)) {
      addUrl(proof?.url, proofs, 'keybaseProofs');
      if (typeof proof?.service !== 'string' || !isValidUsername(proof.nametag) ||
          typeof proof.url !== 'string' || /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(proof.url)) continue;
      const url = validHttpsUrl(proof.url);
      if (!url || profileCaptureDeniedHost(new URL(url).hostname)) continue;
      const site = sites.find(site => {
        if (typeof site.name !== 'string' || site.name.toLowerCase() !== proof.service.toLowerCase() || !site.sourceId) return false;
        try {
          const target = new URL(site.url.replace('{}', 'probeuniquemarker'));
          return target.protocol === 'https:' && !target.username && !target.password &&
            !profileCaptureDeniedHost(target.hostname) && Boolean(validHttpsUrl(target.href));
        } catch (_) { return false; }
      });
      if (site) leads.push({ value: proof.nametag, label: 'Keybase public account claim',
        discoveryKind: 'Keybase public account claim', linkedSourceId: site.sourceId,
        provenance: provenance(proofs, 'captured_profile_field',
          { field: 'keybaseProofs', linkedSourceId: site.sourceId, linkUrl: url }) });
    }
  }
  const mastodon = result.enrichment?.fields?.mastodonFields;
  if (Array.isArray(mastodon?.value)) {
    for (const item of mastodon.value.slice(0, 10)) {
      if (Array.isArray(item?.urls)) for (const url of item.urls.slice(0, 10)) addUrl(url, mastodon, 'mastodonFields');
    }
  }
  const bio = result.enrichment?.fields?.bio;
  if (typeof bio?.value === 'string' && bio.value.length <= 1000 &&
      !/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(bio.value)) {
    const urls = bio.value.match(/https:\/\/[^\s<>"']+/gi) || [];
    for (const url of urls.slice(0, 12)) addUrl(url.replace(/[).,;]+$/, ''), bio, 'bio');
    const re = /(?:^|[\s(])@([A-Za-z0-9._-]{2,50})(?![A-Za-z0-9._-])/g;
    for (const match of bio.value.matchAll(re)) {
      const value = match[1].replace(/[._-]+$/, '');
      if (value.length < 2 || /^\d+$/.test(value) || !isValidUsername(value)) continue;
      leads.push({ value, label: 'Mentioned in profile bio', discoveryKind: 'bio_mention',
        provenance: provenance(bio, 'bio_mention', { field: 'bio' }) });
    }
  }
  return leads;
}

async function runExpansion({ username, seeds, limits, sites, send, signal,
  startProbe = probeWithDeadline, suppressed = isSuppressed, reserveNode = () => true,
  deadlineMs = EXPANSION_DEADLINE_MS }) {
  const budget = createRecursiveBudget({ requests: limits.requests, perHost: limits.perHost });
  const nodes = [], seen = new Set([username.toLowerCase()]), reasons = new Set();
  let completedSources = 0, completedNodes = 0, startedNodes = 0, omittedNodes = 0;
  let stopReason = null, stopDepth = null, currentDepth = null, active = null;
  const stop = reason => { if (!stopReason) stopReason = reason; reasons.add(reason); };
  const stopped = Symbol('stopped');
  let resolveStop;
  const stopPromise = new Promise(resolve => { resolveStop = resolve; });
  const abort = () => {
    try { if (active) active.cancel(); } catch (_) { /* Still release the expansion. */ }
    resolveStop(stopped);
  };
  signal.addEventListener('abort', abort);
  const deadlineTimer = setTimeout(() => {
    stopDepth = currentDepth;
    stop('deadline_exceeded');
    abort();
  }, deadlineMs);
  if (signal.aborted) abort();
  const add = (items, parent) => {
    let accepted = 0;
    for (const item of items) {
      if (!isValidUsername(item.value) || seen.has(item.value.toLowerCase())) continue;
      if (suppressed(item.value, item.linkedSourceId)) { reasons.add('suppressed_by_request'); continue; }
      if (parent && parent.depth >= limits.maxDepth) { reasons.add('max_depth'); omittedNodes++; continue; }
      if (accepted >= limits.maxBreadth) { reasons.add('max_breadth'); omittedNodes++; continue; }
      if (nodes.length >= limits.maxNodes) { reasons.add('max_nodes'); omittedNodes++; continue; }
      const depth = parent ? parent.depth + 1 : Number.isSafeInteger(item.depth) ? item.depth : 1;
      const path = parent ? [...(Array.isArray(parent.path) ? parent.path : []), item.value]
        : Array.isArray(item.path) ? item.path : [username, item.value].filter((value, index, values) => index > 0 || value.toLowerCase() !== item.value.toLowerCase());
      const node = { id: item.value.toLowerCase(), value: item.value, depth,
        path, parent: parent?.id || (typeof item.parent === 'string' ? item.parent.toLowerCase() : null),
        label: parent ? 'discovered lead — not shown to be the same person' : item.label || null,
        discoveryKind: parent ? item.discoveryKind || item.label || null : null, provenance: item.provenance || null,
        sourcePlatform: item.sourcePlatform || item.provenance?.sourcePlatform || 'unknown',
        sourceProfile: item.sourceProfile || item.provenance?.sourceProfile || item.provenance?.sourceUrl || 'unknown',
        vetting: parent ? 'unvetted' : 'input_approved', explicitlyConfirmed: !parent,
        verdictContribution: 'none', warning: parent ? 'This lead may belong to a different person.' : null };
      seen.add(node.id);
      accepted++;
      nodes.push(node);
      send({ type: 'node', node });
    }
  };
  const context = { catalogueHash: LAB_RUNTIME_FINGERPRINT.catalogueHash,
    metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256 };
  const finish = () => {
    const plannedSources = nodes.length * sites.length;
    const snapshot = budget.snapshot();
    const event = { type: 'finish', partial: reasons.size > 0, stopDepth,
      reasons: [...reasons], counts: { nodes: nodes.length, completedSources, plannedSources,
        unprobedSources: plannedSources - completedSources, unprobedNodes: nodes.length - startedNodes,
        incompleteNodes: nodes.length - completedNodes, omittedNodes },
      budget: { used: snapshot.used, requests: snapshot.requests, perHost: snapshot.perHost } };
    if (!signal.aborted) send(event);
    return event;
  };
  try {
    send({ type: 'start', username, caps: limits, plannedSourcesPerNode: sites.length, deadlineMs });
    add(seeds, null);
    for (let index = 0; index < nodes.length && !signal.aborted && !stopReason; index++) {
      const node = nodes[index], leads = [];
      currentDepth = node.depth;
      if (suppressed(node.value)) { reasons.add('suppressed_by_request'); continue; }
      if (!node.explicitlyConfirmed) { reasons.add('confirmation_required'); continue; }
      if (!reserveNode(node)) { stopDepth = node.depth; stop('scan_rate_limit'); break; }
      let nodeResults = 0;
      for (const site of sites) {
        if (signal.aborted || stopReason) break;
        let result;
        if (suppressed(node.value, site.sourceId)) {
          result = { name: site.name, category: site.category, url: null, status: 'skipped',
            statusCode: 0, reasonCodes: ['suppressed_by_request'] };
        } else {
          result = usernamePreflight(site, node.value) || sourceCooldownResult(site, node.value);
          if (!result) {
            const guard = request => () => {
              try { budget.reserve(request.url, request.signal); }
              catch (error) {
                if (['budget_exhausted', 'host_budget_exhausted'].includes(error.code)) stop(error.code);
                throw error;
              }
            };
            guard.sameOriginRedirects = true;
            const plcFetch = async (url, plcSignal) => {
              try { budget.reserve(url, plcSignal); }
              catch (error) {
                if (['budget_exhausted', 'host_budget_exhausted'].includes(error.code)) stop(error.code);
                return null;
              }
              return fetchAudit(url, plcSignal);
            };
            active = startProbe(site, node.value, PROBE_DEADLINE_MS, { requestGuard: guard, plcFetch });
            try { result = await Promise.race([active.promise, stopPromise]); }
            finally { active = null; }
            if (result === stopped || signal.aborted || stopReason === 'deadline_exceeded') break;
            const refusal = result.reasonCodes?.find(code =>
              ['budget_exhausted', 'host_budget_exhausted', 'cancelled', 'redirect_authority_refused',
                'staging_guard_failed'].includes(code));
            if (refusal) { stopDepth = node.depth; stop(refusal); break; }
            recordSourceHealth(site, result);
          }
        }
        result = normalizeResult(result, { ...context, sourceId: site.sourceId, handle: node.value });
        completedSources++;
        if (nodeResults++ === 0) startedNodes++;
        send({ type: 'result', node, result: presentResult(result), done: completedSources, total: nodes.length * sites.length });
        const sensitive = [site.url, site.urlMain, site.apiUrl, site.checkUrl, result.url].some(url => {
          try { return profileCaptureDeniedHost(new URL(url).hostname); } catch (_) { return false; }
        });
        if (!sensitive) leads.push(...discoveries(result, sites).map(lead => ({
          ...lead,
          sourcePlatform: result.name || 'unknown',
          sourceProfile: result.url || 'unknown',
          provenance: { ...(lead.provenance && typeof lead.provenance === 'object' ? lead.provenance : {}),
            sourcePlatform: result.name || 'unknown', sourceProfile: result.url || 'unknown' },
        })));
      }
      if (stopReason && stopDepth === null) stopDepth = node.depth;
      if (nodeResults === sites.length) completedNodes++;
      add(leads, node);
    }
    if (signal.aborted) reasons.add('cancelled');
    return finish();
  } catch (_) {
    stopDepth = currentDepth;
    reasons.add(signal.aborted ? 'cancelled' : 'search_unavailable');
    return finish();
  } finally {
    clearTimeout(deadlineTimer);
    signal.removeEventListener('abort', abort);
  }
}

module.exports = { DEFAULTS, MAXIMA, EXPANSION_DEADLINE_MS, parseLimits, linkedHandle, discoveries, runExpansion };
