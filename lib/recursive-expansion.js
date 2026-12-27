'use strict';

const { isValidUsername } = require('./validation');
const { createRecursiveBudget } = require('./recursive-budget');
const { fetchAudit } = require('./bluesky-plc');
const { probeWithDeadline, usernamePreflight, profileCaptureDeniedHost } = require('./probe-engine');
const { normalizeResult } = require('./classifier');
const { isSuppressed } = require('./suppression');
const { sourceCooldownResult, recordSourceHealth } = require('./scan-scheduler');
const { PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT } = require('./config');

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
  for (const clue of result.clues || []) {
    if (clue?.kind === 'former_username' && isValidUsername(clue.payload?.formerHandle)) {
      leads.push({ value: clue.payload.formerHandle, label: 'Former handle recorded by source history',
        discoveryKind: 'former_username', provenance: clue.provenance || null });
    }
  }
  const field = result.enrichment?.fields?.links;
  const links = field?.value;
  if (Array.isArray(links)) for (const url of links) {
    for (const site of sites) {
      try { if (profileCaptureDeniedHost(new URL(url).hostname)) break; } catch (_) { break; }
      const value = linkedHandle(site, url);
      if (value) {
        leads.push({ value, label: 'Profile link matched a catalogued profile path',
          discoveryKind: 'profile_link', linkedSourceId: site.sourceId, provenance: {
          sourceUrl: result.enrichment?.source?.fetchedUrl || result.url,
          sourcePlatform: result.name || 'unknown',
          sourceProfile: result.url || 'unknown',
          sourceId: field.provenance?.source?.sourceId || result.sourceId || null,
          observedAt: field.provenance?.observedAt || null,
          tier: field.provenance?.schema || null,
          epistemicState: field.provenance?.epistemicState || null,
          linkedSourceId: site.sourceId || null, linkUrl: url,
          extractionMethod: 'catalogue_profile_link',
        } });
        break;
      }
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
        send({ type: 'result', node, result, done: completedSources, total: nodes.length * sites.length });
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
