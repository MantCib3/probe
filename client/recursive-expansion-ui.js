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
    for (const key of ['did', 'formerHandle', 'firstSeen', 'superseded']) {
      if (typeof details[key] === 'string' && details[key].length <= 300) formerUse[key] = details[key];
    }
    if (Object.keys(formerUse).length) provenance.formerUse = formerUse;
  }
  return provenance;
}

function recursiveFormerHandleClues(result) {
  if (result.name !== 'Bluesky' || result.status !== 'found' || !Array.isArray(result.clues)) return [];
  return result.clues.flatMap(clue => {
    const payload = clue?.payload;
    const provenance = clue?.provenance;
    const sourceUrl = recursiveHttpUrl(provenance?.sourceUrl);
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
        provenance: recursiveClueProvenance(`profile link listed by ${sourceName}`, sourceUrl, url, observedAt),
      });
    }
    for (const candidate of recursiveFormerHandleClues(result)) add(candidate);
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
  if (!candidates.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No linked-account or old-username (former-handle) clues were available in the completed scan. You can add a variant you have confirmed yourself.';
    list.append(empty);
    return;
  }
  for (const [index, candidate] of candidates.entries()) {
    const label = document.createElement('label');
    label.className = 'recursive-seed';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = String(index);
    checkbox.dataset.recursiveCandidate = 'true';
    checkbox.addEventListener('change', recursiveSyncStartButton);
    const name = document.createElement('span');
    name.textContent = `@${candidate.value} — ${recursiveDisplayText(candidate.label)}${candidate.provenance.formerUse ? ' — may now belong to someone else; select only after a fresh decision' : ''}`;
    label.append(checkbox, name);
    const provenance = document.createElement('small');
    const provenanceBits = [recursiveDisplayText(candidate.provenance.source)];
    if (candidate.provenance.sourceUrl) provenanceBits.push(`found at ${candidate.provenance.sourceUrl}`);
    if (candidate.provenance.clueUrl) provenanceBits.push(`clue page ${candidate.provenance.clueUrl}`);
    if (candidate.provenance.observedAt) provenanceBits.push(`seen ${candidate.provenance.observedAt}`);
    label.append(provenance);
    provenance.textContent = provenanceBits.join(' · ');
    list.append(label);
  }
}

function recursiveSyncStartButton() {
  const start = document.getElementById('recursiveExpansionStart');
  const optIn = document.getElementById('recursiveExpansionOptIn');
  const manual = document.getElementById('recursiveExpansionManual');
  if (!start || !optIn || !manual) return;
  const selected = document.querySelectorAll('#recursiveExpansionCandidates [data-recursive-candidate]:checked').length;
  const manualValues = manual.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  start.disabled = !optIn.checked || (selected === 0 && manualValues.length === 0) || !!recursiveActiveController;
}

function recursiveRenderNode(node, result = null) {
  if (!node || typeof node.id !== 'string') return;
  const nodeContainer = document.getElementById('recursiveExpansionNodes');
  if (!nodeContainer) return;
  let row = recursiveExpansionNodes.get(node.id);
  if (!row) {
    const parentKey = typeof node.parent === 'string' && node.parent ? node.parent : '__root__';
    let group = recursiveExpansionGroups.get(parentKey);
    if (!group) {
      group = document.createElement('section');
      group.className = 'recursive-parent-group';
      group.dataset.parentId = parentKey;
      const heading = document.createElement('h3');
      heading.className = 'recursive-parent-heading';
      const parentNode = recursiveExpansionNodes.get(parentKey);
      const parentValue = parentNode?.dataset.nodeValue || recursiveExpansionSnapshot?.username || lastScannedTarget || '';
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
    row.dataset.nodeId = node.id;
    row.dataset.nodeValue = String(node.value || '').slice(0, 50);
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
    waiting.textContent = node.depth >= 2
      ? 'Not probed. Make a fresh decision and enter this handle as a manual variant in a new run to check it.'
      : 'Waiting for source checks…';
    row.append(waiting);
    const results = document.createElement('ul');
    results.className = 'recursive-node-results';
    row.append(results);
    recursiveExpansionNodes.set(node.id, row);
    group.querySelector('.recursive-parent-nodes').append(row);
  }
  const username = String(recursiveExpansionSnapshot?.username || lastScannedTarget || '');
  const isOriginal = String(node.value || '').toLowerCase() === username.toLowerCase();
  const from = node.parent ? String(node.parent)
    : isOriginal ? null : username;
  row.querySelector('.recursive-node-title').textContent =
    `@${String(node.value || '').slice(0, 50)} · step ${Number(node.depth) || 0} out (depth ${Number(node.depth) || 0})` +
    (from ? ` · from @${from.slice(0, 50)}` : ' · original username');
  const path = Array.isArray(node.path) ? [...node.path] : [];
  if (username && path.length && String(path[0]).toLowerCase() !== username.toLowerCase()) path.unshift(username);
  row.querySelector('.recursive-node-path').textContent =
    `How we got here (path): ${path.map(value => `@${String(value).slice(0, 50)}`).join(' → ') || 'unavailable'}`;
  const provenance = node.provenance && typeof node.provenance === 'object' ? node.provenance : {};
  const kind = node.discoveryKind === 'former_username' ? 'former handle'
    : node.discoveryKind === 'profile_link' ? 'profile link'
      : node.label || 'investigator-selected starting point';
  row.querySelector('.recursive-node-justification').textContent =
    `Why this lead: ${from ? `from @${from}` : 'original scan input'}; ${kind}; where: ${provenance.sourceUrl || provenance.source || 'unknown'}; observed: ${provenance.observedAt || provenance.recordedAt || 'unknown'}.`;
  const provenanceText = [
    typeof node.label === 'string' ? recursiveDisplayText(node.label) : '',
    typeof provenance.source === 'string' ? recursiveDisplayText(provenance.source) : '',
    typeof provenance.sourceUrl === 'string' ? `found at ${provenance.sourceUrl}` : '',
    typeof provenance.clueUrl === 'string' ? `clue page ${provenance.clueUrl}` : '',
    typeof provenance.observedAt === 'string' ? `seen ${provenance.observedAt}` : '',
    typeof provenance.recordedAt === 'string' ? `recorded ${provenance.recordedAt}` : '',
    node.vetting === 'input_approved' ? 'you approved this starting point; that does not confirm identity' : 'lead not reviewed yet (unvetted)',
    !isOriginal ? 'discovered lead — not shown to be the same person' : '',
    node.warning || '',
  ].filter(Boolean);
  if (provenance.formerUse && typeof provenance.formerUse === 'object') {
    for (const [key, value] of Object.entries(provenance.formerUse)) {
      if (typeof value === 'string') provenanceText.push(`${key}: ${value}`);
    }
  }
  row.querySelector('.recursive-node-provenance').textContent = provenanceText.join(' · ');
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
      row.querySelector('.recursive-node-waiting').hidden = true;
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
  recursiveExpansionEvents.push(event);
  if (event.type === 'start') {
    const caps = event.caps && typeof event.caps === 'object' ? event.caps : RECURSIVE_DEFAULT_LIMITS;
    const perNode = Math.max(0, Number(event.plannedSourcesPerNode) || 0);
    const maxNodes = Math.max(0, Number(caps.maxNodes) || RECURSIVE_DEFAULT_LIMITS.maxNodes);
    const denominator = perNode * maxNodes;
    const deadlineMs = Number.isSafeInteger(event.deadlineMs) && event.deadlineMs > 0
      ? event.deadlineMs : 5 * 60 * 1000;
    const deadlineMinutes = Math.ceil(deadlineMs / 60000);
    const submittedSeeds = Array.isArray(recursiveExpansionSnapshot?.seeds)
      ? recursiveExpansionSnapshot.seeds : [];
    recursiveExpansionSnapshot = {
      format: 'probe-recursive-expansion',
      label: 'Separate bounded recursive expansion',
      username: String(event.username || ''),
      caps,
      deadlineMs,
      plannedSourcesPerNode: perNode,
      upfrontSourceDenominator: denominator,
      seeds: submittedSeeds,
      events: recursiveExpansionEvents,
      partial: false,
      verdictContribution: 'none',
    };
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

async function runRecursiveExpansion() {
  const optIn = document.getElementById('recursiveExpansionOptIn');
  if (!recursiveBaseScanComplete || !recursiveExpansionAvailable || !optIn?.checked || recursiveActiveController) return;
  const manual = document.getElementById('recursiveExpansionManual');
  const selectedIndexes = [...document.querySelectorAll('#recursiveExpansionCandidates [data-recursive-candidate]:checked')]
    .map(input => Number(input.value)).filter(Number.isInteger);
  const candidates = recursiveCandidatesFromScan();
  const seeds = [{
    value: String(lastScannedTarget || ''),
    confirmed: true,
    label: 'Username from completed scan',
    provenance: { source: 'investigator-supplied original scan input' },
  }];
  for (const index of selectedIndexes) {
    const candidate = candidates[index];
    if (candidate?.provenance.formerUse &&
        !window.confirm(`The former handle @${candidate.value} may now belong to someone else. Probe it anyway?`)) return;
    if (candidate) seeds.push({ ...candidate, confirmed: true });
  }
  const manualValues = (manual?.value || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  const seen = new Set(seeds.map(seed => seed.value.toLowerCase()));
  for (const value of manualValues) {
    if (!recursiveValidHandle(value) || seen.has(value.toLowerCase())) continue;
    const former = candidates.find(candidate => candidate.value.toLowerCase() === value.toLowerCase() &&
      candidate.provenance?.formerUse) || recursiveExpansionEvents.find(event =>
      event.type === 'node' && event.node?.discoveryKind === 'former_username' &&
      String(event.node.value).toLowerCase() === value.toLowerCase());
    if (former && !window.confirm(`The former handle @${value} may now belong to someone else. Probe it anyway?`)) return;
    seen.add(value.toLowerCase());
    seeds.push({
      value,
      confirmed: true,
      label: 'Manual investigator-confirmed variant',
      provenance: {
        source: 'investigator-supplied; manually confirmed',
        recordedAt: new Date().toISOString(),
      },
    });
  }
  if (!seeds.some(seed => seed.value.toLowerCase() !== String(lastScannedTarget).toLowerCase())) {
    recursiveSetStatus('Choose a linked or former-username clue, or enter a spelling you have confirmed yourself (manual variant), before starting.');
    return;
  }
  const start = document.getElementById('recursiveExpansionStart');
  const stop = document.getElementById('recursiveExpansionStop');
  const exportButton = document.getElementById('recursiveExpansionExport');
  const generation = ++recursiveRunGeneration;
  recursiveActiveController = new AbortController();
  const controller = recursiveActiveController;
  recursiveExpansionEvents = [];
  recursiveExpansionNodes = new Map();
  recursiveExpansionGroups = new Map();
  recursiveExpansionSnapshot = {
    format: 'probe-recursive-expansion',
    label: 'Separate bounded recursive expansion',
    username: String(lastScannedTarget || ''),
    limits: { ...RECURSIVE_DEFAULT_LIMITS },
    seeds,
    events: recursiveExpansionEvents,
    partial: true,
    verdictContribution: 'none',
  };
  document.getElementById('recursiveExpansionNodes')?.replaceChildren();
  document.getElementById('recursiveExpansionProgress').textContent = '';
  document.getElementById('recursiveExpansionDenominator').textContent =
    'Waiting for the server to announce how many checks are planned (source denominator) before results arrive.';
  if (exportButton) exportButton.hidden = true;
  if (start) start.disabled = true;
  if (stop) stop.hidden = false;
  recursiveSetStatus('Challenge requested; starting only after this explicit opt-in…');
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
        seeds,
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
    if (!recursiveExpansionSnapshot.finish) {
      recursiveExpansionSnapshot.partial = true;
      recursiveSetStatus('Follow-up check partly done: the result stream ended early. Usernames not yet seen (unobserved nodes) are Unknown, not absent.');
      if (exportButton) exportButton.hidden = false;
    }
  } catch (error) {
    if (generation !== recursiveRunGeneration) return;
    if (controller.signal.aborted) {
      recursiveExpansionSnapshot.partial = true;
      if (!recursiveExpansionSnapshot.finish) {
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
      if (stop) stop.hidden = true;
      recursiveSyncStartButton();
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
  const panel = document.getElementById('recursiveExpansionPanel');
  if (panel) panel.hidden = true;
  document.getElementById('recursiveExpansionCandidates')?.replaceChildren();
  const manual = document.getElementById('recursiveExpansionManual');
  if (manual) manual.value = '';
  const optIn = document.getElementById('recursiveExpansionOptIn');
  if (optIn) optIn.checked = false;
  const start = document.getElementById('recursiveExpansionStart');
  if (start) start.disabled = true;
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
  const estimatedSlots = sourceCount * RECURSIVE_DEFAULT_LIMITS.maxNodes;
  const estimate = document.getElementById('recursiveExpansionEstimate');
  if (estimate) {
    estimate.textContent = `Rough estimate from this completed scan: up to ${RECURSIVE_DEFAULT_LIMITS.maxNodes} usernames (nodes) × ${sourceCount} sources per scan = ${estimatedSlots} possible source checks. This is a rough estimate, not guaranteed coverage. Newly discovered leads require a fresh decision before probing. Actual requests may be fewer or more per source, subject to the 600-request / 10-per-host caps. The server will announce its exact planned total per username (per-node denominator) before follow-up results.`;
  }
  panel.hidden = false;
  recursiveRenderCandidates();
  recursiveSyncStartButton();
}

function initRecursiveExpansionUI() {
  const panel = document.getElementById('recursiveExpansionPanel');
  if (!panel) return;
  panel.hidden = true;
  document.getElementById('recursiveExpansionOptIn')?.addEventListener('change', recursiveSyncStartButton);
  document.getElementById('recursiveExpansionManual')?.addEventListener('input', recursiveSyncStartButton);
  document.getElementById('recursiveExpansionStart')?.addEventListener('click', () => { void runRecursiveExpansion(); });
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
