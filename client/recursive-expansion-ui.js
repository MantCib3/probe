'use strict';

const RECURSIVE_DEFAULT_LIMITS = Object.freeze({
  maxDepth: 2,
  maxBreadth: 5,
  maxNodes: 10,
  requests: 600,
  perHost: 10,
});

let recursiveExpansionAvailable = false;
let recursiveBaseScanComplete = false;
let recursiveBaseScanGeneration = 0;
let recursiveRunGeneration = 0;
let recursiveActiveController = null;
let recursiveExpansionSnapshot = null;
let recursiveExpansionEvents = [];
let recursiveExpansionNodes = new Map();
let recursiveExpansionGroups = new Map();
let recursiveExpansionLeadData = new Map();
let recursiveCheckedLeadIds = new Set();
let recursiveActiveRun = null;

function recursiveHttpUrl(value) {
  try {
    const url = new URL(String(value));
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.href.length > 2048 || (typeof isPrivateProfileHost === 'function' && isPrivateProfileHost(url.hostname))) return null;
    return url.href;
  } catch (_) {
    return null;
  }
}

function recursiveValidHandle(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 50
    && /^[A-Za-z0-9._-]+$/.test(value);
}

function recursiveClueProvenance(source, sourceUrl, clueUrl, observedAt, details = null) {
  const provenance = { source };
  const safeSourceUrl = recursiveHttpUrl(sourceUrl);
  const safeClueUrl = recursiveHttpUrl(clueUrl);
  if (safeSourceUrl) provenance.sourceUrl = safeSourceUrl;
  if (safeClueUrl) provenance.clueUrl = safeClueUrl;
  if (typeof observedAt === 'string' && observedAt.length <= 100) provenance.observedAt = observedAt;
  if (details && typeof details === 'object') {
    const formerUse = {};
    for (const key of ['did', 'formerHandle', 'firstSeen', 'superseded', 'changedAt']) {
      if (typeof details[key] === 'string' && details[key].length <= 300) formerUse[key] = details[key];
    }
    if (Object.keys(formerUse).length) provenance.formerUse = formerUse;
  }
  return provenance;
}

function recursiveFormerHandleClues(result) {
  if (!result || result.status !== 'found' || !Array.isArray(result.clues)) return [];
  return result.clues.flatMap(clue => {
    const payload = clue?.payload;
    const provenance = clue?.provenance;
    const sourceUrl = recursiveHttpUrl(provenance?.sourceUrl);
    if (clue?.kind === 'former_username' &&
        typeof provenance?.extractionMethod === 'string' &&
        provenance.extractionMethod.startsWith('profile_body:') &&
        sourceUrl && typeof payload?.sourceName === 'string' &&
        typeof payload.fieldPath === 'string' && /^[A-Za-z0-9_$.-]{1,200}$/.test(payload.fieldPath) &&
        recursiveValidHandle(payload.formerHandle)) {
      const sourceProfile = recursiveHttpUrl(payload.profileUrl || result.url) || 'unknown';
      const dates = {
        formerHandle: payload.formerHandle,
        ...(typeof payload.firstSeen === 'string' ? { firstSeen: payload.firstSeen } : {}),
        ...(typeof payload.superseded === 'string' ? { superseded: payload.superseded } : {}),
        ...(typeof payload.changedAt === 'string' ? { changedAt: payload.changedAt } : {}),
      };
      const label = `Former handle shown by ${payload.sourceName} for @${clue.target?.handle || 'account'}`;
      return [{
        value: payload.formerHandle,
        label,
        discoveryKind: 'former_username',
        sourcePlatform: payload.sourceName,
        sourceProfile,
        reason: `Former handle captured from ${payload.fieldPath}; current holder is unknown`,
        provenance: {
          ...recursiveClueProvenance(
            label,
            sourceProfile,
            sourceUrl,
            provenance.observedAt,
            dates,
          ),
          fieldPath: payload.fieldPath,
        },
      }];
    }
    if (clue?.kind !== 'former_username' || provenance?.extractionMethod !== 'plc_audit_log' ||
        !payload || typeof payload.did !== 'string' || !/^did:plc:[a-z2-7]{24}$/.test(payload.did) ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(payload.formerHandle || '') ||
        typeof payload.firstSeen !== 'string' || typeof payload.superseded !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(payload.firstSeen) ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(payload.superseded) ||
        payload.firstSeen > payload.superseded ||
        sourceUrl !== `https://plc.directory/${payload.did}/log/audit` ||
        !recursiveValidHandle(payload.formerHandle)) return [];
    return [{
      value: payload.formerHandle,
      label: 'Former Bluesky handle clue',
      discoveryKind: 'former_username',
      sourcePlatform: 'Bluesky',
      sourceProfile: recursiveHttpUrl(result.url) || 'unknown',
      reason: `Former handle recorded from ${payload.firstSeen} through ${payload.superseded}`,
      provenance: recursiveClueProvenance(
        'Bluesky PLC audit log former-handle clue',
        result.url,
        sourceUrl,
        provenance.observedAt,
        payload,
      ),
    }];
  });
}

function recursiveCapturedClues(result, sourceName, sourceUrl) {
  const fields = result.enrichment?.fields;
  if (!fields || typeof fields !== 'object') return [];
  const clues = [];
  const unsafeText = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
  const safeLink = raw => {
    if (typeof raw !== 'string' || /\s/u.test(raw) || unsafeText.test(raw)) return null;
    const url = recursiveHttpUrl(raw);
    if (!url) return null;
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (parsed.protocol !== 'https:' ||
        ['forum.breastcancernow.org', 'www.sextfun.com'].some(denied => host === denied || host.endsWith(`.${denied}`))) return null;
    return url;
  };
  const add = (value, fieldName, reason, clueUrl = null) => {
    if (!recursiveValidHandle(value)) return;
    const field = fields[fieldName];
    const metadata = field?.provenance;
    const provenance = recursiveClueProvenance(
      `captured ${fieldName} from ${sourceName}`, sourceUrl, clueUrl, metadata?.observedAt,
    );
    provenance.field = fieldName;
    for (const [key, val] of [
      ['schema', metadata?.schema], ['epistemicState', metadata?.epistemicState],
      ['sourceId', metadata?.source?.sourceId || result.sourceId],
    ]) {
      if (typeof val === 'string' && val.length <= 128 && !unsafeText.test(val)) provenance[key] = val;
    }
    clues.push({
      value, label: reason, discoveryKind: 'captured_profile_field',
      sourcePlatform: sourceName, sourceProfile: sourceUrl || 'unknown', reason, provenance,
    });
  };
  const addLink = (raw, fieldName) => {
    const url = safeLink(raw);
    if (!url || typeof linkedAccountsFor !== 'function') return;
    const parsed = new URL(url);
    if (parsed.search || parsed.hash) return;
    for (const account of linkedAccountsFor([url])) {
      const bare = url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
      const matcher = typeof linkMatchers !== 'undefined' && linkMatchers.find(item =>
        item.name === account.site && item.regex.test(bare));
      if (matcher && matcher.regex.source.indexOf('(') > matcher.regex.source.indexOf('/') &&
          recursiveValidHandle(account.username) && parsed.pathname.includes(account.username)) {
        add(account.username, fieldName, 'Captured link matched a catalogued profile path', url);
      }
    }
  };
  for (const [field, label] of [
    ['twitterUsername', 'Captured Twitter username'],
    ['githubUsername', 'Captured GitHub username'],
  ]) add(fields[field]?.value, field, label);
  if (Array.isArray(fields.keybaseProofs?.value)) {
    for (const proof of fields.keybaseProofs.value.slice(0, 12)) {
      const url = safeLink(proof?.url);
      if (!url) continue;
      addLink(url, 'keybaseProofs');
      if (typeof proof.service === 'string' && proof.service.length <= 100 && !unsafeText.test(proof.service) &&
          typeof linkMatchers !== 'undefined' && linkMatchers.some(item =>
            typeof item.name === 'string' && item.name.toLowerCase() === proof.service.toLowerCase())) {
        add(proof.nametag, 'keybaseProofs', `Public account claim for ${proof.service}`, url);
      }
    }
  }
  if (Array.isArray(fields.mastodonFields?.value)) {
    for (const item of fields.mastodonFields.value.slice(0, 10)) {
      if (Array.isArray(item?.urls)) for (const url of item.urls.slice(0, 10)) addLink(url, 'mastodonFields');
    }
  }
  const bio = fields.bio?.value;
  if (typeof bio === 'string' && bio.length <= 1000 && !unsafeText.test(bio)) {
    for (const url of (bio.match(/https:\/\/[^\s<>"']+/gi) || []).slice(0, 12)) {
      addLink(url.replace(/[).,;]+$/, ''), 'bio');
    }
    for (const match of bio.matchAll(/(?:^|[\s(])@([A-Za-z0-9._-]{2,50})(?![A-Za-z0-9._-])/g)) {
      const value = match[1].replace(/[._-]+$/, '');
      if (value.length >= 2 && !/^\d+$/.test(value)) add(value, 'bio', 'Mentioned in profile bio');
    }
  }
  return clues;
}

function recursiveCandidatesFromScan() {
  const candidates = new Map();
  const add = candidate => {
    if (!candidate || !recursiveValidHandle(candidate.value)) return;
    const key = candidate.value.toLowerCase();
    if (!key || key === String(lastScannedTarget || '').toLowerCase()) return;
    if (candidates.has(key) && !candidate.provenance?.formerUse) return;
    candidates.set(key, candidate);
  };
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || result.status !== 'found') continue;
    const sourceName = typeof result.name === 'string' ? result.name : 'Completed scan source';
    const sourceUrl = recursiveHttpUrl(result.url);
    const observedAt = result.provenance?.observedAt || result.evidence?.checkedAt || null;
    for (const account of Array.isArray(result.profile?.linkedAccounts) ? result.profile.linkedAccounts : []) {
      if (!account || !recursiveValidHandle(account.username)) continue;
      add({
        value: account.username,
        label: `Linked account from ${sourceName}`,
        discoveryKind: 'linked_account',
        sourcePlatform: sourceName,
        sourceProfile: sourceUrl || 'unknown',
        reason: `Account listed on the ${sourceName} profile`,
        provenance: recursiveClueProvenance(
          `linked account listed by ${sourceName}`,
          sourceUrl,
          account.url,
          observedAt,
        ),
      });
    }
    const linkedFromProfile = typeof linkedAccountsFor === 'function'
      ? linkedAccountsFor(Array.isArray(result.profile?.links) ? result.profile.links : [])
      : [];
    for (const account of linkedFromProfile) {
      if (!account || !recursiveValidHandle(account.username)) continue;
      const url = recursiveHttpUrl(account.url);
      if (!url) continue;
      add({
        value: account.username,
        label: `Linked ${account.site || 'account'} from ${sourceName}`,
        discoveryKind: 'profile_link',
        sourcePlatform: sourceName,
        sourceProfile: sourceUrl || 'unknown',
        reason: `Profile link matched the ${account.site || 'catalogued'} account path`,
        provenance: recursiveClueProvenance(`profile link listed by ${sourceName}`, sourceUrl, url, observedAt),
      });
    }
    for (const candidate of recursiveCapturedClues(result, sourceName, sourceUrl)) add(candidate);
    for (const candidate of recursiveFormerHandleClues(result)) add({
      ...candidate, provenance: { ...candidate.provenance, formerUse: candidate.provenance.formerUse },
    });
  }
  return [...candidates.values()];
}

function recursiveSetStatus(message) {
  const status = document.getElementById('recursiveExpansionStatus');
  if (status) status.textContent = message;
}

function recursiveDisplayText(value) {
  return ({
    'Former Bluesky handle clue': 'Old Bluesky username (former handle) clue',
    'Bluesky PLC audit log former-handle clue': 'Old username from the Bluesky public record (PLC audit log former-handle clue)',
    'Manual investigator-confirmed variant': 'Spelling you confirmed yourself (manual variant)',
    'investigator-supplied original scan input': 'username you entered for the original scan',
    'investigator-supplied; manually confirmed': 'entered and confirmed by you',
  })[value] || value;
}

function recursiveRenderCandidates() {
  const list = document.getElementById('recursiveExpansionCandidates');
  if (!list) return;
  list.replaceChildren();
  const candidates = recursiveCandidatesFromScan();
  const manual = document.getElementById('recursiveExpansionManual');
  const manualValue = typeof manual?.value === 'string' ? manual.value.trim() : '';
  if (recursiveValidHandle(manualValue) && !candidates.some(candidate =>
    candidate.value.toLowerCase() === manualValue.toLowerCase())) {
    candidates.push({
      value: manualValue,
      label: 'Spelling entered by investigator',
      discoveryKind: 'manual_variant',
      sourcePlatform: 'Investigator supplied',
      sourceProfile: 'unknown',
      reason: 'You entered this spelling yourself',
      provenance: { source: 'investigator-supplied; manually confirmed', observedAt: new Date().toISOString() },
      depth: 1,
      path: [String(lastScannedTarget || ''), manualValue].filter(Boolean),
      parent: String(lastScannedTarget || ''),
    });
  }
  if (!candidates.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No linked-account or old-username clues were found. Enter a spelling you confirmed yourself if you want to check one lead.';
    list.append(empty);
    return;
  }
  for (const candidate of candidates) {
    const row = document.createElement('article');
    row.className = 'recursive-seed';
    const title = document.createElement('strong');
    title.textContent = `Unprobed lead: @${candidate.value}`;
    row.append(title);
    const details = document.createElement('p');
    const path = Array.isArray(candidate.path) ? candidate.path.filter(recursiveValidHandle) : [];
    details.textContent = `Source platform/profile: ${candidate.sourcePlatform || 'unknown'} · ${candidate.sourceProfile || candidate.provenance?.sourceUrl || 'unknown'}; reason: ${candidate.reason || candidate.label || 'unknown'}; path: ${path.length ? path.map(value => `@${value}`).join(' → ') : `@${String(lastScannedTarget || 'unknown')} → @${candidate.value}`}; provenance source: ${candidate.provenance?.source || 'unknown'}; found at: ${candidate.provenance?.sourceUrl || 'unknown'}; clue link: ${candidate.provenance?.clueUrl || 'unknown'}; observed: ${candidate.provenance?.observedAt || 'unknown'}${candidate.provenance?.formerUse ? ' · may now belong to someone else' : ''}.`;
    row.append(details);
    const check = document.createElement('button');
    check.type = 'button';
    check.className = 'btn';
    check.textContent = 'Check this lead';
    const candidatePath = Array.isArray(candidate.path) ? candidate.path
      : [String(lastScannedTarget || ''), candidate.value].filter(Boolean);
    check.dataset.leadKey = recursiveLeadKey({ value: candidate.value, path: candidatePath });
    check.addEventListener('click', () => { void runRecursiveExpansion(candidate, check); });
    row.append(check);
    list.append(row);
  }
}

function recursiveRenderManualLead() {
  recursiveRenderCandidates();
}

function recursiveLeadKey(node) {
  const path = Array.isArray(node?.path) ? node.path.filter(recursiveValidHandle) : [];
  return `${String(node?.value || '').toLowerCase()}|${path.map(value => value.toLowerCase()).join('/')}`;
}

function recursiveRenderNode(node, result = null) {
  if (!node || typeof node !== 'object') return;
  const nodeContainer = document.getElementById('recursiveExpansionNodes');
  if (!nodeContainer) return;
  if (!(recursiveExpansionNodes instanceof Map)) recursiveExpansionNodes = new Map();
  if (!(recursiveExpansionGroups instanceof Map)) recursiveExpansionGroups = new Map();
  if (!(recursiveExpansionLeadData instanceof Map)) recursiveExpansionLeadData = new Map();
  const value = recursiveValidHandle(node.value) ? node.value : 'unknown';
  const id = typeof node.id === 'string' && node.id ? node.id.slice(0, 100) : value.toLowerCase();
  const mapKey = recursiveLeadKey({ ...node, value });
  let row = recursiveExpansionNodes.get(mapKey);
  if (!row) {
    const parentKey = typeof node.parent === 'string' && node.parent ? node.parent : '__root__';
    let group = recursiveExpansionGroups.get(parentKey);
    if (!group) {
      group = document.createElement('section');
      group.className = 'recursive-parent-group';
      group.dataset.parentId = parentKey;
      const heading = document.createElement('h3');
      heading.className = 'recursive-parent-heading';
      const parentNode = [...recursiveExpansionNodes.values()].find(item =>
        item.dataset.nodeValue?.toLowerCase() === parentKey.toLowerCase());
      const parentValue = parentNode?.dataset.nodeValue || recursiveExpansionSnapshot?.username || lastScannedTarget || 'unknown';
      heading.textContent = parentKey === '__root__'
        ? `Found via @${String(parentValue).slice(0, 50)} (original scan username)`
        : `Found via @${String(parentValue).slice(0, 50)}`;
      const nodes = document.createElement('div');
      nodes.className = 'recursive-parent-nodes';
      group.append(heading, nodes);
      recursiveExpansionGroups.set(parentKey, group);
      nodeContainer.append(group);
    }
    row = document.createElement('article');
    row.className = 'recursive-node';
    row.dataset.nodeId = id;
    row.dataset.nodeValue = value.slice(0, 50);
    const title = document.createElement('h4');
    title.className = 'recursive-node-title';
    row.append(title);
    const path = document.createElement('p');
    path.className = 'recursive-node-path';
    row.append(path);
    const provenance = document.createElement('p');
    provenance.className = 'recursive-node-provenance';
    row.append(provenance);
    const justification = document.createElement('p');
    justification.className = 'recursive-node-justification';
    row.append(justification);
    const waiting = document.createElement('p');
    waiting.className = 'recursive-node-waiting';
    waiting.textContent = 'This lead has not been checked.';
    row.append(waiting);
    const results = document.createElement('ul');
    results.className = 'recursive-node-results';
    row.append(results);
    recursiveExpansionNodes.set(mapKey, row);
    group.querySelector('.recursive-parent-nodes').append(row);
  }
  const username = String(recursiveExpansionSnapshot?.username || lastScannedTarget || '');
  const nodeDepth = Number.isSafeInteger(node.depth) && node.depth > 0 ? node.depth : 0;
  const isOriginal = value.toLowerCase() === username.toLowerCase();
  const from = typeof node.parent === 'string' && node.parent ? node.parent
    : isOriginal ? null : username;
  row.querySelector('.recursive-node-title').textContent =
    `@${value.slice(0, 50)} · step ${nodeDepth} out (depth ${nodeDepth})` +
    (from ? ` · from @${from.slice(0, 50)}` : ' · original username');
  const path = Array.isArray(node.path) ? node.path.filter(recursiveValidHandle).slice(0, 5) : [];
  if (username && path.length && path[0].toLowerCase() !== username.toLowerCase()) path.unshift(username);
  row.querySelector('.recursive-node-path').textContent =
    `How we got here (path): ${path.map(value => `@${String(value).slice(0, 50)}`).join(' → ') || 'unavailable'}`;
  const provenance = node.provenance && typeof node.provenance === 'object' ? node.provenance : {};
  const kind = node.discoveryKind === 'former_username' ? 'former handle'
    : node.discoveryKind === 'profile_link' ? 'profile link'
      : typeof node.discoveryKind === 'string' ? node.discoveryKind
        : typeof node.label === 'string' ? node.label : 'unknown';
  const sourcePlatformValue = typeof node.sourcePlatform === 'string' ? node.sourcePlatform
    : typeof provenance.sourcePlatform === 'string' ? provenance.sourcePlatform : '';
  const sourceProfileValue = typeof node.sourceProfile === 'string' ? node.sourceProfile
    : typeof provenance.sourceProfile === 'string' ? provenance.sourceProfile
      : typeof provenance.sourceUrl === 'string' ? provenance.sourceUrl : '';
  const sourcePlatform = sourcePlatformValue.trim() || 'unknown';
  const sourceProfile = recursiveHttpUrl(sourceProfileValue) || 'unknown';
  const observedAt = [provenance.observedAt, provenance.recordedAt]
    .find(value => typeof value === 'string' && value.trim() && value.length <= 100) || 'unknown';
  row.querySelector('.recursive-node-justification').textContent =
    `Source platform/profile: ${sourcePlatform} · ${sourceProfile}; discovered @${value}; why: ${kind}; from @${from || username || 'unknown'}; observed: ${observedAt}.`;
  const provenanceText = [
    typeof node.label === 'string' && node.label.trim() ? recursiveDisplayText(node.label) : 'Lead label unknown',
    typeof provenance.source === 'string' && provenance.source.trim()
      ? recursiveDisplayText(provenance.source) : 'Provenance source unknown',
    recursiveHttpUrl(provenance.sourceUrl) ? `found at ${recursiveHttpUrl(provenance.sourceUrl)}` : 'source URL unknown',
    recursiveHttpUrl(provenance.clueUrl) ? `clue page ${recursiveHttpUrl(provenance.clueUrl)}` : 'clue URL unknown',
    observedAt !== 'unknown' ? `seen ${observedAt}` : 'observed time unknown',
    node.vetting === 'input_approved' ? 'you approved this starting point; that does not confirm identity' : 'lead not reviewed yet (unvetted)',
    !isOriginal ? 'discovered lead — not proof of the same person' : '',
    typeof node.warning === 'string' ? node.warning : '',
  ].filter(Boolean);
  if (provenance.formerUse && typeof provenance.formerUse === 'object') {
    for (const [key, value] of Object.entries(provenance.formerUse)) {
      if (typeof value === 'string') provenanceText.push(`${key}: ${value}`);
    }
  }
  row.querySelector('.recursive-node-provenance').textContent = provenanceText.join(' · ');
  recursiveExpansionLeadData.set(mapKey, node);
  let checkButton = row.querySelector('[data-recursive-check-lead]');
  const needsConfirmation = node.explicitlyConfirmed === false || node.vetting === 'unvetted';
  if (needsConfirmation && recursiveValidHandle(node.value) && nodeDepth <= RECURSIVE_DEFAULT_LIMITS.maxDepth && !result) {
    if (!checkButton) {
      checkButton = document.createElement('button');
      checkButton.type = 'button';
      checkButton.className = 'btn';
      checkButton.dataset.recursiveCheckLead = 'true';
      checkButton.dataset.recursiveLeadCheck = 'true';
      checkButton.dataset.leadKey = mapKey;
      checkButton.textContent = 'Check this lead';
      checkButton.addEventListener('click', () => {
        const lead = recursiveExpansionLeadData.get(mapKey);
        if (lead) void runRecursiveExpansion(lead, checkButton);
      });
      row.append(checkButton);
    }
  } else checkButton?.remove();
  if (result) {
    const details = result && typeof result === 'object' ? result : { status: result };
    const rawStatus = typeof details.status === 'string' && details.status.trim()
      ? details.status.trim()
      : typeof details.state === 'string' && details.state.trim() ? details.state.trim() : null;
    const status = rawStatus || 'status unavailable';
    const sourceResults = row.querySelector('.recursive-node-results');
    const sourceKey = `${String(details.sourceId || details.name || 'source')}\n${String(details.url || '')}`;
    if (![...sourceResults.children].some(item => item.dataset.sourceKey === sourceKey)) {
      const item = document.createElement('li');
      item.dataset.sourceKey = sourceKey;
      const name = document.createElement('strong');
      name.textContent = `${String(details.name || details.sourceId || 'Source').slice(0, 120)}: `;
      const state = document.createElement('span');
      state.textContent = `${String(status).slice(0, 100)}${details.statusCode ? ` (HTTP ${String(details.statusCode).slice(0, 10)})` : ''}`;
      item.append(name, state);
      if (['strong', 'moderate', 'weak', 'none'].includes(details.evidenceStrengthBucket) &&
          typeof details.evidenceStrengthReason === 'string') {
        const grade = document.createElement('span');
        grade.textContent = ` · ${details.evidenceStrengthBucket} — ${details.evidenceStrengthReason}`;
        item.append(grade);
      }
      const sourceUrl = recursiveHttpUrl(details.url);
      if (sourceUrl) {
        const link = document.createElement('a');
        link.href = sourceUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer nofollow';
        link.textContent = 'Open source page';
        item.append(document.createTextNode(' · '), link);
      }
      const note = document.createElement('small');
      note.textContent = 'Follow-up check result only (fork); it does not contribute to the original scan verdict.';
      item.append(document.createTextNode(' — '), note);
      sourceResults.append(item);
      const waiting = row.querySelector('.recursive-node-waiting');
      if (waiting) waiting.hidden = true;
    }
  }
}

function recursiveRenderFinish(event) {
  const caps = recursiveExpansionSnapshot?.caps || {};
  const counts = event.counts || {};
  const reasons = Array.isArray(event.reasons) ? event.reasons : [];
  const stopDepth = Number.isInteger(event.stopDepth) ? event.stopDepth : null;
  const unprobedNodes = Number(counts.unprobedNodes) || 0;
  const unprobedSources = Number(counts.unprobedSources) || 0;
  const incompleteNodes = Number(counts.incompleteNodes) || 0;
  const omittedNodes = Number(counts.omittedNodes) || 0;
  const partial = event.partial === true || reasons.includes('deadline_exceeded');
  const parts = [partial ? 'Follow-up check partly done (partial recursive expansion).' : 'Follow-up check complete (recursive expansion).'];
  if (reasons.includes('deadline_exceeded')) parts.push('The server time limit was reached; returned results are partial.');
  if (stopDepth !== null) parts.push(`Stopped at step ${stopDepth} of ${Number(caps.maxDepth) || RECURSIVE_DEFAULT_LIMITS.maxDepth} out (depth ${stopDepth} of ${Number(caps.maxDepth) || RECURSIVE_DEFAULT_LIMITS.maxDepth}).`);
  if (unprobedNodes) parts.push(`${unprobedNodes} discovered username${unprobedNodes === 1 ? '' : 's'} (nodes) were not checked (unprobed).`);
  if (incompleteNodes) parts.push(`${incompleteNodes} username${incompleteNodes === 1 ? '' : 's'} (nodes) had incomplete source checks.`);
  if (omittedNodes) parts.push(`${omittedNodes} username${omittedNodes === 1 ? '' : 's'} (nodes) were left out by the limits (caps).`);
  if (unprobedSources) parts.push(`${unprobedSources} planned source checks were not run (unprobed).`);
  if (reasons.length) parts.push(`Stop reason${reasons.length === 1 ? '' : 's'}: ${reasons.map(reason => String(reason).replace(/_/g, ' ')).join(', ')}.`);
  parts.push('Usernames not checked or not yet discovered (unprobed/undiscovered nodes) are Unknown — that is not evidence a username is absent.');
  parts.push('Each hop can attach to the wrong account; deeper leads are less reliable.');
  recursiveExpansionSnapshot.partial = partial;
  recursiveExpansionSnapshot.finish = {
    partial,
    reasons,
    stopDepth,
    counts: {
      nodes: Number(counts.nodes) || 0,
      completedSources: Number(counts.completedSources) || 0,
      plannedSources: Number(counts.plannedSources) || 0,
      unprobedSources,
      unprobedNodes,
      incompleteNodes,
      omittedNodes,
    },
    budget: event.budget || null,
    verdictContribution: 'none',
  };
  recursiveSetStatus(parts.join(' '));
  const exportButton = document.getElementById('recursiveExpansionExport');
  if (exportButton) exportButton.hidden = false;
  const stopButton = document.getElementById('recursiveExpansionStop');
  if (stopButton) stopButton.hidden = true;
}

function recursiveHandleEvent(event, generation = recursiveRunGeneration) {
  if (generation !== recursiveRunGeneration) return;
  let storedEvent = event;
  if (event.type === 'node' && event.node?.confirmationToken) {
    const node = { ...event.node };
    delete node.confirmationToken;
    storedEvent = { ...event, node };
  }
  recursiveExpansionEvents.push(storedEvent);
  if (recursiveActiveRun) recursiveActiveRun.events.push(storedEvent);
  if (event.type === 'start') {
    const caps = event.caps && typeof event.caps === 'object' ? event.caps : RECURSIVE_DEFAULT_LIMITS;
    const perNode = Math.max(0, Number(event.plannedSourcesPerNode) || 0);
    const maxNodes = Math.max(0, Number(caps.maxNodes) || RECURSIVE_DEFAULT_LIMITS.maxNodes);
    const denominator = perNode * maxNodes;
    const deadlineMs = Number.isSafeInteger(event.deadlineMs) && event.deadlineMs > 0
      ? event.deadlineMs : 5 * 60 * 1000;
    const deadlineMinutes = Math.ceil(deadlineMs / 60000);
    recursiveExpansionSnapshot = recursiveExpansionSnapshot || {
      format: 'probe-recursive-expansion',
      label: 'Separate bounded recursive expansion',
      username: String(event.username || ''),
      seeds: [],
      runs: [],
      events: recursiveExpansionEvents,
      partial: false,
      verdictContribution: 'none',
    };
    recursiveExpansionSnapshot.caps = caps;
    recursiveExpansionSnapshot.deadlineMs = deadlineMs;
    recursiveExpansionSnapshot.plannedSourcesPerNode = perNode;
    recursiveExpansionSnapshot.upfrontSourceDenominator = denominator;
    const denominatorEl = document.getElementById('recursiveExpansionDenominator');
    if (denominatorEl) {
      denominatorEl.textContent = `Planned checks up front (source denominator): up to ${denominator} source checks (${perNode} per username × ${maxNodes} usernames). That total is a maximum (upper bound), not a promise; source checks do not change the original scan counts. Server maximum runtime: ${deadlineMinutes} minute${deadlineMinutes === 1 ? '' : 's'}.`;
    }
    recursiveSetStatus(`Follow-up check started. Server limits (caps): ${Number(caps.maxDepth) || 0} step(s) out (depth), ${Number(caps.maxBreadth) || 0} new usernames per step (breadth), ${maxNodes} usernames in total (nodes), at most ${Number(caps.requests) || 0} requests, ${Number(caps.perHost) || 0} per site (host), runtime ${deadlineMinutes} minute${deadlineMinutes === 1 ? '' : 's'}.`);
  } else if (event.type === 'node') {
    recursiveRenderNode(event.node);
  } else if (event.type === 'result') {
    recursiveRenderNode(event.node, event.result);
    const progress = document.getElementById('recursiveExpansionProgress');
    if (progress) {
      progress.textContent = `Source checks: ${Number(event.done) || 0} of ${Number(event.total) || 0} for this expansion.`;
    }
  } else if (event.type === 'finish') {
    recursiveRenderFinish(event);
  }
}

async function recursiveReadSse(response, generation) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('The server did not return a readable event stream.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];
  const dispatch = () => {
    if (!dataLines.length) return;
    const data = dataLines.join('\n');
    dataLines = [];
    const event = JSON.parse(data);
    if (generation === recursiveRunGeneration && event && typeof event === 'object' &&
        typeof event.type === 'string') recursiveHandleEvent(event, generation);
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line) dispatch();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (done) break;
  }
  if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).trimStart());
  dispatch();
}

async function runRecursiveExpansion(candidate, checkButton) {
  if (!recursiveBaseScanComplete || !recursiveExpansionAvailable || recursiveActiveController ||
      !candidate || !recursiveValidHandle(candidate.value) || !checkButton || checkButton.disabled) return;
  const depth = Number.isSafeInteger(candidate.depth) && candidate.depth >= 1
    ? candidate.depth : 1;
  const path = Array.isArray(candidate.path) && candidate.path.every(recursiveValidHandle)
    ? candidate.path.slice() : [String(lastScannedTarget || ''), candidate.value].filter(Boolean);
  if (depth > RECURSIVE_DEFAULT_LIMITS.maxDepth || path.length !== depth + 1 ||
      path[0].toLowerCase() !== String(lastScannedTarget || '').toLowerCase() ||
      path.at(-1).toLowerCase() !== candidate.value.toLowerCase()) {
    recursiveSetStatus('This lead is outside the configured depth/path limits and was not checked.');
    return;
  }
  const provenance = candidate.provenance && typeof candidate.provenance === 'object'
    ? candidate.provenance : { source: 'unknown', sourceUrl: null, observedAt: null };
  if (provenance.formerUse &&
      !window.confirm(`The former handle @${candidate.value} may now belong to someone else. Check this lead?`)) return;
  const key = recursiveLeadKey({ value: candidate.value, path });
  if (recursiveCheckedLeadIds.has(key)) {
    recursiveSetStatus('This exact lead path was already checked.');
    return;
  }
  const seed = {
    value: candidate.value,
    confirmed: true,
    depth,
    path,
    parent: typeof candidate.parent === 'string' ? candidate.parent : path.at(-2),
    label: typeof candidate.label === 'string' ? candidate.label.slice(0, 100) : 'User-confirmed lead',
    confirmationToken: typeof candidate.confirmationToken === 'string' ? candidate.confirmationToken : undefined,
    provenance: {
      ...provenance,
      sourcePlatform: candidate.sourcePlatform || provenance.sourcePlatform || 'unknown',
      sourceProfile: candidate.sourceProfile || provenance.sourceProfile || provenance.sourceUrl || 'unknown',
    },
  };
  const stop = document.getElementById('recursiveExpansionStop');
  const exportButton = document.getElementById('recursiveExpansionExport');
  const generation = ++recursiveRunGeneration;
  recursiveActiveController = new AbortController();
  const controller = recursiveActiveController;
  recursiveExpansionSnapshot = recursiveExpansionSnapshot || {
    format: 'probe-recursive-expansion',
    label: 'Separate bounded recursive expansion',
    username: String(lastScannedTarget || ''),
    caps: { ...RECURSIVE_DEFAULT_LIMITS },
    seeds: [],
    runs: [],
    events: recursiveExpansionEvents,
    partial: true,
    verdictContribution: 'none',
  };
  const { confirmationToken: _confirmationToken, ...exportableSeed } = seed;
  recursiveExpansionSnapshot.seeds.push(exportableSeed);
  recursiveActiveRun = { seed: exportableSeed, events: [], startedAt: new Date().toISOString() };
  recursiveExpansionSnapshot.runs.push(recursiveActiveRun);
  document.getElementById('recursiveExpansionProgress').textContent = '';
  document.getElementById('recursiveExpansionDenominator').textContent =
    'Waiting for the server to announce how many checks are planned (source denominator) before results arrive.';
  if (exportButton) exportButton.hidden = true;
  checkButton.disabled = true;
  for (const button of document.querySelectorAll('[data-recursive-lead-check]')) button.disabled = true;
  if (stop) stop.hidden = false;
  recursiveSetStatus(`You confirmed checking only @${candidate.value}; descendants remain unprobed until separately confirmed.`);
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken) throw new Error('Security challenge failed. Try again when ready.');
    if (generation !== recursiveRunGeneration || controller.signal.aborted) {
      const error = new Error('Expansion cancelled before the request was sent.');
      error.name = 'AbortError';
      throw error;
    }
    const response = await fetch('/api/recursive-expansion', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: String(lastScannedTarget || ''),
        seeds: [seed],
        cfToken,
        limits: { ...RECURSIVE_DEFAULT_LIMITS },
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      let payload = {};
      try { payload = await response.json(); } catch (_) {}
      throw new Error(typeof payload.error === 'string' ? payload.error : `Expansion request failed (HTTP ${response.status}).`);
    }
    await recursiveReadSse(response, generation);
    if (generation !== recursiveRunGeneration) return;
    if (!recursiveActiveRun?.events.some(event => event.type === 'finish')) {
      recursiveExpansionSnapshot.partial = true;
      recursiveSetStatus('Follow-up check partly done: the result stream ended early. Usernames not yet seen (unobserved nodes) are Unknown, not absent.');
      if (exportButton) exportButton.hidden = false;
    } else {
      recursiveCheckedLeadIds.add(key);
      checkButton.textContent = 'Checked this lead';
    }
  } catch (error) {
    if (generation !== recursiveRunGeneration) return;
    if (controller.signal.aborted) {
      recursiveExpansionSnapshot.partial = true;
      if (!recursiveActiveRun?.events.some(event => event.type === 'finish')) {
        recursiveExpansionSnapshot.finish = {
          partial: true,
          reasons: ['cancelled_by_investigator'],
          counts: { unprobedNodes: null, unprobedSources: null },
          verdictContribution: 'none',
        };
      }
      recursiveSetStatus('Follow-up check stopped by you. Partial results are kept. Usernames not checked or not yet discovered (unprobed/undiscovered nodes) are Unknown, not evidence of absence.');
      if (exportButton) exportButton.hidden = false;
    } else {
      recursiveExpansionSnapshot.partial = true;
      recursiveSetStatus(`Follow-up check unavailable (expansion): ${String(error.message || 'request failed').slice(0, 300)}. The original scan is unchanged.`);
      if (exportButton) exportButton.hidden = recursiveExpansionEvents.length === 0;
    }
  } finally {
    if (generation === recursiveRunGeneration) {
      if (recursiveActiveController === controller) recursiveActiveController = null;
      recursiveActiveRun = null;
      checkButton.disabled = false;
      for (const button of document.querySelectorAll('[data-recursive-lead-check]')) {
        button.disabled = recursiveCheckedLeadIds.has(button.dataset.leadKey || '');
      }
      for (const button of document.querySelectorAll('#recursiveExpansionCandidates button[data-lead-key]')) {
        button.disabled = recursiveCheckedLeadIds.has(button.dataset.leadKey || '');
      }
      if (stop) stop.hidden = true;
    }
  }
}

function stopRecursiveExpansion() {
  if (recursiveActiveController) recursiveActiveController.abort();
}

function exportRecursiveExpansion() {
  if (!recursiveExpansionSnapshot) return;
  const output = {
    ...recursiveExpansionSnapshot,
    events: recursiveExpansionEvents,
    exportedAt: new Date().toISOString(),
    verdictContribution: 'none',
    note: 'Separate lead exploration. Does not change the original scan, counts, verdicts or exports.',
  };
  const blob = new Blob([JSON.stringify(output, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const slug = String(output.username || 'scan').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 50) || 'scan';
  link.href = url;
  link.download = `recursive-expansion-${slug}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function notifyRecursiveScanStarted() {
  recursiveBaseScanGeneration++;
  recursiveRunGeneration++;
  recursiveBaseScanComplete = false;
  const active = recursiveActiveController;
  recursiveActiveController = null;
  if (active) active.abort();
  recursiveExpansionSnapshot = null;
  recursiveExpansionEvents = [];
  recursiveExpansionNodes = new Map();
  recursiveExpansionGroups = new Map();
  recursiveExpansionLeadData = new Map();
  recursiveCheckedLeadIds = new Set();
  recursiveActiveRun = null;
  const panel = document.getElementById('recursiveExpansionPanel');
  if (panel) panel.hidden = true;
  const disclosure = document.getElementById('recursiveExpansionDisclosure');
  if (disclosure) disclosure.open = false;
  document.getElementById('recursiveExpansionCandidates')?.replaceChildren();
  const manual = document.getElementById('recursiveExpansionManual');
  if (manual) manual.value = '';
  const stop = document.getElementById('recursiveExpansionStop');
  if (stop) stop.hidden = true;
  const exportButton = document.getElementById('recursiveExpansionExport');
  if (exportButton) exportButton.hidden = true;
  document.getElementById('recursiveExpansionNodes')?.replaceChildren();
  for (const id of ['recursiveExpansionEstimate', 'recursiveExpansionDenominator',
    'recursiveExpansionProgress', 'recursiveExpansionStatus']) {
    const element = document.getElementById(id);
    if (element) element.textContent = '';
  }
  return recursiveBaseScanGeneration;
}

function notifyRecursiveScanComplete(username, generation = recursiveBaseScanGeneration) {
  if (generation !== recursiveBaseScanGeneration) return;
  recursiveBaseScanComplete = true;
  if (String(username) !== String(lastScannedTarget)) return;
  const panel = document.getElementById('recursiveExpansionPanel');
  if (!panel || !recursiveExpansionAvailable) return;
  const heading = document.getElementById('recursiveExpansionHeading');
  if (heading) heading.textContent = `Explore linked username clues from @${String(username).slice(0, 50)}`;
  const sourceCount = Math.max(Number(scanTotal) || 0, Array.isArray(results) ? results.length : 0);
  const estimate = document.getElementById('recursiveExpansionEstimate');
  if (estimate) {
    estimate.textContent = `Each individual lead check can request up to ${sourceCount} source check${sourceCount === 1 ? '' : 's'}, subject to the unchanged limits of ${RECURSIVE_DEFAULT_LIMITS.maxNodes} nodes, depth ${RECURSIVE_DEFAULT_LIMITS.maxDepth}, breadth ${RECURSIVE_DEFAULT_LIMITS.maxBreadth}, ${RECURSIVE_DEFAULT_LIMITS.requests} requests and ${RECURSIVE_DEFAULT_LIMITS.perHost} per host. A source may involve zero, one, or multiple requests.`;
  }
  panel.hidden = false;
  recursiveRenderCandidates();
}

function initRecursiveExpansionUI() {
  const panel = document.getElementById('recursiveExpansionPanel');
  if (!panel) return;
  if (!document.getElementById('recursiveExpansionDisclosure')) {
    const disclosure = document.createElement('details');
    disclosure.id = 'recursiveExpansionDisclosure';
    disclosure.className = 'recursive-expansion-disclosure';
    const summary = document.createElement('summary');
    summary.textContent = 'Optional follow-up: explore linked username clues';
    const content = document.createElement('div');
    content.className = 'recursive-expansion-disclosure-content';
    while (panel.firstChild) content.append(panel.firstChild);
    disclosure.append(summary, content);
    panel.append(disclosure);
  }
  panel.hidden = true;
  document.getElementById('recursiveExpansionManual')?.addEventListener('input', recursiveRenderManualLead);
  document.getElementById('recursiveExpansionStop')?.addEventListener('click', stopRecursiveExpansion);
  document.getElementById('recursiveExpansionExport')?.addEventListener('click', exportRecursiveExpansion);
  fetch('/api/public-config', { cache: 'no-store', signal: AbortSignal.timeout(2500) })
    .then(response => response.ok ? response.json() : Promise.reject(new Error('Public config unavailable')))
    .then(config => {
      recursiveExpansionAvailable = config?.recursiveExpansionEnabled === true;
      if (!recursiveExpansionAvailable) {
        panel.hidden = true;
        return;
      }
      if (recursiveBaseScanComplete) notifyRecursiveScanComplete(lastScannedTarget);
    })
    .catch(() => {
      recursiveExpansionAvailable = false;
      panel.hidden = true;
    });
}
