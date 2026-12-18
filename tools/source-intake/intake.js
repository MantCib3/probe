'use strict';

// Source intake: propose -> test -> approve -> add. See README.md beside this
// file. State lives in this private directory (tools/ is never served).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..');
const STATE_DIR = path.join('tools', 'source-intake');
const CANDIDATES_FILE = 'source-candidates-public.json';
const LEGACY_CANDIDATES_FILE = 'source-candidates.json';
const PRIVATE_STATE_FILE = path.join('.local', 'source-intake', 'private-state.json');
const SCHEMA_VERSION = 2;
const PRIVATE_SCHEMA_VERSION = 1;

const MIN_POSITIVE = 2;
const MIN_NEGATIVE = 2;
const RUNS_REQUIRED = 3;
const MIN_RUN_SPACING_MS = 60 * 60 * 1000;
const MAX_SIGNAL_ATTEMPTS = 3;
const CHECK_SPACING_MS = 3000;
const VERDICTS = new Set(['found', 'not_found', 'blocked', 'unknown']);

// Catalog-bound fields are exactly the keys the catalog already uses (minus
// `defunct`, which the intake never writes). No new fields are introduced.
const BOUND_FIELDS = new Set([
  'name', 'usernameRule', 'url', 'urlMain', 'category', 'checkMethod', 'caveat', 'checkUrl', 'cors',
  'requestAdapter', 'expectedStatus', 'undetectable', 'notFoundStatus', 'apiUrl', 'positiveMsg', 'errorMsg',
  'skipBodyCheck', 'needsBrowser', 'credential', 'positiveMissingStatus', 'allowBrowserFallback', 'cfProxy',
  'authRedirectMeansFound', 'usernameInBody', 'abstainOn200', 'redirectMeansFound', 'authRedirectMeansNotFound',
  'redirectIdentityMarker', 'positiveIdentityMarkers', 'noArchiveFallback',
]);
const REQUIRED_FIELDS = ['name', 'url', 'urlMain', 'category', 'checkMethod'];
// A claimed detection signal is at least one of these, or checkMethod "status_code".
const SIGNAL_FIELDS = ['expectedStatus', 'notFoundStatus', 'positiveMsg', 'errorMsg', 'usernameInBody', 'requestAdapter',
  'redirectMeansFound', 'redirectIdentityMarker', 'positiveIdentityMarkers'];

class IntakeError extends Error {}
const refuse = message => { throw new IntakeError(message); };

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined && value[key] !== null) out[key] = canonical(value[key]);
    }
    return out;
  }
  return typeof value === 'string' ? value.normalize('NFC') : value;
}
const sha256 = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const contentHash = fields => sha256(fields);
const controlsHash = controls => sha256({ positive: controls.positive, negative: controls.negative });

function paths(root = REPO_ROOT) {
  const resolvedRoot = path.resolve(root);
  return {
    root: resolvedRoot,
    catalog: path.join(resolvedRoot, 'sites.json'),
    candidates: path.join(resolvedRoot, STATE_DIR, CANDIDATES_FILE),
    legacyCandidates: path.join(resolvedRoot, STATE_DIR, LEGACY_CANDIDATES_FILE),
    controls: path.join(resolvedRoot, PRIVATE_STATE_FILE),
  };
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const loadCatalog = p => JSON.parse(fs.readFileSync(p.catalog, 'utf8'));

function findCandidate(queue, id) {
  return queue.candidates.find(item => item.id === id) || refuse(`No candidate with id "${id}".`);
}

function assertPrivateDirectory(file) {
  const directory = path.dirname(file);
  if (!fs.existsSync(directory)) return false;
  if (fs.realpathSync(directory) !== directory) refuse('Private intake directory must not contain symlinks.');
  const stat = fs.statSync(directory);
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077)) ||
      (process.getuid && stat.uid !== process.getuid())) {
    refuse('Private intake directory must be owned by this user and accessible only to this user.');
  }
  return true;
}

function assertPrivateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 ||
      (process.platform !== 'win32' && (stat.mode & 0o077)) ||
      (process.getuid && stat.uid !== process.getuid())) {
    refuse('Private intake state must be a private, singly linked regular file.');
  }
}

function loadPrivateState(p) {
  if (!assertPrivateDirectory(p.controls) || !fs.existsSync(p.controls)) {
    return { schemaVersion: PRIVATE_SCHEMA_VERSION, sources: {} };
  }
  assertPrivateFile(p.controls);
  const state = readJson(p.controls, null);
  if (!state || state.schemaVersion !== PRIVATE_SCHEMA_VERSION || !state.sources || typeof state.sources !== 'object') {
    refuse('Private intake state is invalid.');
  }
  return state;
}

function savePrivateState(p, state) {
  const directory = path.dirname(p.controls);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(p.controls);
  if (fs.existsSync(p.controls)) assertPrivateFile(p.controls);
  const temporary = `${p.controls}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, p.controls);
    assertPrivateFile(p.controls);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    throw error;
  }
}

function summarizeCheck(check) {
  return {
    role: check.role,
    expected: check.expected,
    httpStatus: check.httpStatus,
    engineStatus: check.engineStatus,
    verdict: check.verdict,
    pass: check.pass,
    reasons: check.reasons,
  };
}

function summarizeAttempt(attempt) {
  return {
    id: attempt.id,
    hash: attempt.hash,
    result: attempt.result,
    runs: (Array.isArray(attempt.runs) ? attempt.runs : []).map(run => {
      const outcomes = { ...(run.outcomes || {}) };
      for (const check of run.checks || []) {
        const key = `${check.role}:${check.verdict}:${check.pass ? 'pass' : 'fail'}`;
        outcomes[key] = (outcomes[key] || 0) + 1;
      }
      return {
        number: run.number,
        startedAt: run.startedAt,
        productionReachabilityVerified: run.productionReachabilityVerified,
        pass: run.pass,
        checkCount: Array.isArray(run.checks) ? run.checks.length : (run.checkCount || 0),
        outcomes,
      };
    }),
  };
}

function redactControlText(text, controls) {
  let output = String(text);
  const values = [...new Set([...(controls?.positive || []), ...(controls?.negative || [])])]
    .filter(value => typeof value === 'string' && value.length)
    .sort((a, b) => b.length - a.length);
  for (const value of values) {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(^|[^A-Za-z0-9_.-])${escaped}(?=$|[^A-Za-z0-9_.-])`, 'gi');
    output = output.replace(pattern, '$1[redacted-control]');
  }
  return output;
}

function redactPublicStrings(value, controls) {
  if (typeof value === 'string') return redactControlText(value, controls);
  if (Array.isArray(value)) return value.map(item => redactPublicStrings(item, controls));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, redactPublicStrings(item, controls)]));
  }
  return value;
}

function publicCandidate(candidate) {
  const output = JSON.parse(JSON.stringify(candidate));
  output.controlSummary = {
    ...controlSummary(candidate),
    storage: 'gitignored-local',
  };
  output.history = (candidate.history || []).map(event => {
    const safe = {};
    for (const key of ['at', 'event', 'from', 'to', 'hash', 'voidedDecision', 'by']) {
      if (event[key] !== undefined) safe[key] = event[key];
    }
    return safe;
  });
  output.controlHistory = (candidate.controlHistory || []).map(event => {
    const safe = {};
    for (const key of ['at', 'event', 'previousExposure', 'positiveCount', 'negativeCount',
      'attemptCount', 'runCount', 'checkCount']) {
      if (event[key] !== undefined) safe[key] = event[key];
    }
    if (Array.isArray(event.attempts)) safe.attempts = event.attempts.map(summarizeAttempt);
    return safe;
  });
  output.signalAttempts = candidate.signalAttempts.map(summarizeAttempt);
  if (output.manualOnly) {
    output.manualOnly.reason = redactControlText(output.manualOnly.reason, candidate.controls);
    output.manualOnly.failedAttempts = (candidate.manualOnly.failedAttempts || []).map(attempt => ({
      id: attempt.id,
      hash: attempt.hash,
      firstFailure: attempt.firstFailure ? summarizeCheck(attempt.firstFailure) : null,
    }));
  }
  if (output.decision) {
    delete output.decision.controlsHash;
    if (output.decision.reason) output.decision.reason = redactControlText(output.decision.reason, candidate.controls);
  }
  if (output.notes) output.notes = redactControlText(output.notes, candidate.controls);
  delete output.controls;
  delete output.controlsHash;
  delete output.controlsExposure;
  delete output.retiredControlSets;
  const controlSets = [candidate.controls, ...(candidate.retiredControlSets || []).map(item => item.controls)];
  const allControls = {
    positive: controlSets.flatMap(controls => controls.positive),
    negative: controlSets.flatMap(controls => controls.negative),
  };
  return redactPublicStrings(output, allControls);
}

function controlSummary(candidate) {
  return {
    positiveCount: candidate.controls.positive.length,
    negativeCount: candidate.controls.negative.length,
    exposure: candidate.controlsExposure,
  };
}

function assertNoControlValues(publicCandidates, candidates) {
  const serialized = JSON.stringify(publicCandidates).toLowerCase();
  for (const candidate of candidates) {
    const sets = [candidate.controls, ...(candidate.retiredControlSets || []).map(item => item.controls)];
    const values = sets.flatMap(controls => [...controls.positive, ...controls.negative]);
    for (const value of values) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(`(^|[^a-z0-9_.-])${escaped}(?=$|[^a-z0-9_.-])`, 'i');
      if (pattern.test(serialized)) refuse('Public intake projection contains a private control value.');
    }
  }
}

function privateCandidate(candidate, previous = {}) {
  return {
    ...previous,
    name: candidate.fields.name,
    candidateHash: candidate.hash,
    controls: candidate.controls,
    controlsHash: candidate.controlsHash,
    signalAttempts: candidate.signalAttempts,
    decisionControlsHash: candidate.decision?.controlsHash || null,
    manualOnlyFailedAttempts: candidate.manualOnly?.failedAttempts || [],
    exposure: candidate.controlsExposure || previous.exposure || 'private_local',
    retiredControlSets: candidate.retiredControlSets || previous.retiredControlSets || [],
  };
}

function loadQueue(p) {
  if (!fs.existsSync(p.candidates) && fs.existsSync(p.legacyCandidates)) {
    refuse('Legacy public intake data requires the migrate-private-controls command.');
  }
  const queue = readJson(p.candidates, { schemaVersion: SCHEMA_VERSION, candidates: [] });
  const privateState = loadPrivateState(p);
  queue.candidates = queue.candidates.map(candidate => {
    const stored = privateState.sources[candidate.id];
    if (!stored || !stored.controls || !stored.controlsHash || !Array.isArray(stored.signalAttempts)) {
      refuse(`Private control state is missing for candidate "${candidate.id}".`);
    }
    return {
      ...candidate,
      controls: stored.controls,
      controlsHash: stored.controlsHash,
      controlsExposure: stored.exposure || candidate.controlSummary?.exposure || 'private_local',
      signalAttempts: stored.signalAttempts,
      retiredControlSets: stored.retiredControlSets || [],
      decision: candidate.decision ? { ...candidate.decision, controlsHash: stored.decisionControlsHash } : null,
      manualOnly: candidate.manualOnly ? {
        ...candidate.manualOnly,
        failedAttempts: stored.manualOnlyFailedAttempts || [],
      } : null,
    };
  });
  return queue;
}

function saveQueue(p, queue) {
  const privateState = loadPrivateState(p);
  for (const candidate of queue.candidates) {
    privateState.sources[candidate.id] = privateCandidate(candidate, privateState.sources[candidate.id]);
  }
  savePrivateState(p, privateState);
  const candidates = queue.candidates.map(publicCandidate);
  assertNoControlValues(candidates, queue.candidates);
  writeJsonAtomic(p.candidates, {
    schemaVersion: SCHEMA_VERSION,
    candidates,
  });
}

function migratePrivateControls({ root, now = Date.now } = {}) {
  const p = paths(root);
  if (!fs.existsSync(p.legacyCandidates)) refuse('No legacy public intake file was found.');
  if (fs.existsSync(p.candidates)) refuse('The sanitized public intake file already exists.');
  const privateState = loadPrivateState(p);
  const queue = readJson(p.legacyCandidates, null);
  if (!queue || !Array.isArray(queue.candidates)) refuse('Legacy public intake file is invalid.');
  const at = new Date(now()).toISOString();
  let positiveCount = 0;
  let negativeCount = 0;
  let attemptCount = 0;
  let runCount = 0;
  let checkCount = 0;
  for (const candidate of queue.candidates) {
    if (!candidate.controls || !Array.isArray(candidate.controls.positive) ||
        !Array.isArray(candidate.controls.negative) || !Array.isArray(candidate.signalAttempts)) {
      refuse('Legacy candidate is missing control data; migration stopped without rewriting the public file.');
    }
    const existing = privateState.sources[candidate.id];
    if (existing && (existing.candidateHash !== candidate.hash ||
        existing.controlsHash !== candidate.controlsHash ||
        JSON.stringify(existing.controls) !== JSON.stringify(candidate.controls))) {
      refuse('Existing private state does not match the legacy candidate; migration stopped without rewriting the public file.');
    }
    positiveCount += candidate.controls.positive.length;
    negativeCount += candidate.controls.negative.length;
    attemptCount += candidate.signalAttempts.length;
    runCount += candidate.signalAttempts.reduce((count, attempt) => count + attempt.runs.length, 0);
    checkCount += candidate.signalAttempts.reduce((count, attempt) =>
      count + attempt.runs.reduce((runCountSoFar, run) => runCountSoFar + run.checks.length, 0), 0);
    candidate.controlsExposure = 'previously_public';
    candidate.retiredControlSets = [];
    candidate.controlHistory = [
      ...(candidate.controlHistory || []),
      {
        at,
        event: 'moved_to_private_after_public_exposure',
        positiveCount: candidate.controls.positive.length,
        negativeCount: candidate.controls.negative.length,
        attemptCount: candidate.signalAttempts.length,
        runCount: candidate.signalAttempts.reduce((count, attempt) => count + attempt.runs.length, 0),
        checkCount: candidate.signalAttempts.reduce((count, attempt) =>
          count + attempt.runs.reduce((runCountSoFar, run) => runCountSoFar + run.checks.length, 0), 0),
      },
    ];
    privateState.sources[candidate.id] = privateCandidate(candidate);
  }
  const publicCandidates = queue.candidates.map(publicCandidate);
  assertNoControlValues(publicCandidates, queue.candidates);
  savePrivateState(p, privateState);
  writeJsonAtomic(p.candidates, { schemaVersion: SCHEMA_VERSION, candidates: publicCandidates });
  fs.unlinkSync(p.legacyCandidates);
  return { candidates: queue.candidates.length, positiveCount, negativeCount, attemptCount, runCount, checkCount };
}

const slug = name => String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Duplicate key: host (lowercase, no www.) + path pattern, ignoring scheme,
// query and trailing slash. `{}` stays as the placeholder.
function duplicateKey(urlTemplate) {
  let parsed;
  try { parsed = new URL(String(urlTemplate).replace(/\{\}/g, '__u__')); } catch (_) { return null; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = decodeURIComponent(parsed.pathname).toLowerCase().replace(/\/+$/, '') || '/';
  return `${host}${pathname}`.replace(/__u__/g, '{}');
}

function findDuplicates(fields, catalog, queue, selfId = null) {
  const key = duplicateKey(fields.url);
  const name = String(fields.name || '').toLowerCase();
  const hits = [];
  for (const site of catalog) {
    const sameKey = duplicateKey(site.url) === key;
    if (sameKey || String(site.name).toLowerCase() === name) {
      hits.push({ where: 'catalog', name: site.name, url: site.url, kind: site.defunct ? 'possible_revival' : 'active_duplicate',
        match: sameKey ? 'domain_path' : 'name' });
    }
  }
  for (const item of queue.candidates) {
    if (item.id === selfId) continue;
    if (duplicateKey(item.fields.url) === key || String(item.fields.name).toLowerCase() === name) {
      const rejected = item.decision && item.decision.decision === 'rejected';
      hits.push({ where: 'queue', id: item.id, name: item.fields.name, url: item.fields.url,
        kind: rejected ? 'previously_rejected' : 'queued_duplicate', reason: rejected ? item.decision.reason : null });
    }
  }
  return { key, hits };
}

function validateFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) refuse('Candidate fields must be an object.');
  for (const key of Object.keys(fields)) {
    if (!BOUND_FIELDS.has(key)) refuse(`Field "${key}" is not a catalog field; the intake only uses fields sites.json already uses.`);
  }
  for (const key of REQUIRED_FIELDS) if (typeof fields[key] !== 'string' || !fields[key].trim()) refuse(`Field "${key}" is required.`);
  if (!fields.url.includes('{}')) refuse('url must contain {} for the username.');
  for (const key of ['url', 'urlMain', 'apiUrl', 'checkUrl']) {
    if (fields[key] === undefined) continue;
    let parsed;
    try { parsed = new URL(String(fields[key]).replace(/\{\}/g, 'x')); } catch (_) { refuse(`${key} is not a valid URL.`); }
    if (!/^https?:$/.test(parsed.protocol)) refuse(`${key} must be http(s).`);
  }
  if (!fields.undetectable && !SIGNAL_FIELDS.some(key => fields[key] !== undefined) && fields.checkMethod !== 'status_code') {
    refuse(`Claim a detection signal (one of ${SIGNAL_FIELDS.join(', ')}, or checkMethod "status_code").`);
  }
  // The same validators the server runs over the catalog at startup.
  require('../../username-rules').validateCatalog([fields]);
  require('../../source-request-adapter').validateCatalog([fields]);
}

function negativeControl(fields, random = crypto.randomBytes) {
  const { isValidUsername } = require('../../lib/validation');
  const { incompatibleReason } = require('../../username-rules');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (const length of [16, 15, 14, 12, 10, 8]) {
    for (let tries = 0; tries < 20; tries++) {
      const bytes = random(length);
      // Leading letter: many platforms reject handles that start with a digit.
      let name = alphabet[bytes[0] % 26];
      for (let i = 1; i < length; i++) name += alphabet[bytes[i] % alphabet.length];
      if (isValidUsername(name) && !incompatibleReason(fields, name)) return name;
    }
  }
  return refuse('Could not generate a negative control that satisfies the platform username rule.');
}

function validateControls(fields, positive) {
  const { isValidUsername } = require('../../lib/validation');
  const { incompatibleReason } = require('../../username-rules');
  if (!Array.isArray(positive) || positive.length < MIN_POSITIVE) refuse(`At least ${MIN_POSITIVE} positive controls are required.`);
  for (const name of positive) {
    if (!isValidUsername(name)) refuse('A positive control is not a valid username.');
    const reason = incompatibleReason(fields, name);
    if (reason) refuse(`A positive control breaks the platform rule: ${reason}`);
  }
  if (new Set(positive.map(name => name.toLowerCase())).size !== positive.length) refuse('Positive controls must be distinct.');
}

function currentAttempt(candidate) {
  return candidate.signalAttempts.find(attempt => attempt.hash === candidate.hash) || null;
}

const signalAttemptsUsed = candidate => candidate.signalAttempts.filter(attempt => attempt.runs.length).length;

function status(candidate) {
  if (candidate.added) return 'added';
  if (candidate.decision) return candidate.decision.decision;
  if (candidate.manualOnly && candidate.manualOnly.hash === candidate.hash) return 'manual_only_awaiting_approval';
  const attempt = currentAttempt(candidate);
  if (!attempt || !attempt.runs.length) return 'proposed';
  if (attempt.result === 'failed') return 'signal_failed';
  if (attempt.result === 'passed') return 'passed_awaiting_approval';
  return `testing (${attempt.runs.length}/${RUNS_REQUIRED} runs passed)`;
}

function propose({ root, input, now = Date.now, random } = {}) {
  const p = paths(root);
  const fields = canonical(input && input.fields);
  validateFields(fields);
  if (fields.undetectable) refuse('Propose the claimed signal; manual-only is decided from test evidence, not at propose time.');
  validateControls(fields, input.positiveControls);
  const queue = loadQueue(p);
  const duplicates = findDuplicates(fields, loadCatalog(p), queue);
  if (duplicates.hits.length) {
    const lines = duplicates.hits.map(hit => `${hit.kind}: ${hit.where} "${hit.name}" ${hit.url}${hit.reason ? ` (rejected: ${hit.reason})` : ''}`);
    refuse(`Duplicate check failed for ${duplicates.key}:\n  ${lines.join('\n  ')}`);
  }
  const id = slug(fields.name);
  if (!id) refuse('Name produces an empty id.');
  const at = new Date(now()).toISOString();
  const negative = Array.from({ length: MIN_NEGATIVE }, () => negativeControl(fields, random));
  const controls = { positive: [...input.positiveControls], negative, negativeGeneratedAt: at };
  const hash = contentHash(fields);
  const candidate = {
    id, proposedAt: at, proposedBy: String(input.proposedBy || 'unknown'), notes: input.notes ? String(input.notes) : null,
    fields, hash, controls, controlsHash: controlsHash(controls),
    controlsExposure: 'private_local', retiredControlSets: [], controlHistory: [],
    duplicateCheck: { key: duplicates.key, checkedAt: at, hits: [] },
    signalAttempts: [], manualOnly: null, decision: null, added: null,
    history: [{ at, event: 'proposed', hash }],
  };
  queue.candidates.push(candidate);
  saveQueue(p, queue);
  return candidate;
}

function rotateControls({ root, id, positiveControls, now = Date.now, random } = {}) {
  const p = paths(root);
  const queue = loadQueue(p);
  const candidate = findCandidate(queue, id);
  if (candidate.added || candidate.decision) refuse(`Candidate is ${status(candidate)}; controls cannot be rotated.`);
  validateControls(candidate.fields, positiveControls);
  const at = new Date(now()).toISOString();
  const oldRuns = candidate.signalAttempts.flatMap(attempt => attempt.runs);
  const oldChecks = oldRuns.flatMap(run => run.checks);
  candidate.retiredControlSets.push({
    exposure: candidate.controlsExposure,
    controls: candidate.controls,
    controlsHash: candidate.controlsHash,
    signalAttempts: candidate.signalAttempts,
    retiredAt: at,
  });
  candidate.controlHistory.push({
    at,
    event: 'controls_replaced',
    previousExposure: candidate.controlsExposure,
    positiveCount: candidate.controls.positive.length,
    negativeCount: candidate.controls.negative.length,
    attemptCount: candidate.signalAttempts.length,
    runCount: oldRuns.length,
    checkCount: oldChecks.length,
    attempts: candidate.signalAttempts.map(summarizeAttempt),
  });
  candidate.controls = {
    positive: [...positiveControls],
    negative: Array.from({ length: MIN_NEGATIVE }, () => negativeControl(candidate.fields, random)),
    negativeGeneratedAt: at,
  };
  candidate.controlsHash = controlsHash(candidate.controls);
  candidate.controlsExposure = 'private_local';
  candidate.signalAttempts = [];
  candidate.manualOnly = null;
  candidate.decision = null;
  candidate.history.push({ at, event: 'controls_rotated', hash: candidate.hash });
  saveQueue(p, queue);
  return candidate;
}

// Any change to catalog-bound fields re-hashes the candidate; evidence and
// decisions bound to the old hash stop counting and it returns to "proposed".
function edit({ root, id, fields: patch, now = Date.now } = {}) {
  const p = paths(root);
  const queue = loadQueue(p);
  const candidate = findCandidate(queue, id);
  if (candidate.added) refuse('Candidate is already in the catalog; the intake never edits catalog entries.');
  const fields = canonical({ ...candidate.fields, ...patch });
  validateFields(fields);
  const duplicates = findDuplicates(fields, loadCatalog(p), queue, id);
  if (duplicates.hits.length) refuse(`Edit would duplicate: ${duplicates.hits.map(hit => hit.name).join(', ')}`);
  const hash = contentHash(fields);
  if (hash === candidate.hash) return candidate;
  candidate.history.push({ at: new Date(now()).toISOString(), event: 'edited', from: candidate.hash, to: hash,
    voidedDecision: candidate.decision ? candidate.decision.decision : null });
  candidate.fields = fields;
  candidate.hash = hash;
  candidate.decision = null;
  saveQueue(p, queue);
  return candidate;
}

function defaultProbe(site, username) {
  const { probeWithDeadline } = require('../../lib/probe-engine');
  const { normalizeResult } = require('../../lib/classifier');
  const { PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT } = require('../../lib/config');
  return probeWithDeadline(site, username, PROBE_DEADLINE_MS).promise.then(result => normalizeResult(result, {
    catalogueHash: LAB_RUNTIME_FINGERPRINT.catalogueHash,
    metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
    sourceId: site.sourceId, handle: username,
  }));
}

// One run = the full control set, once. Runs for the same hash must be at
// least an hour apart; the first failing run fails the signal for that hash.
async function test({ root, id, now = Date.now, probe = defaultProbe, sleep, egress,
  minRunSpacingMs = MIN_RUN_SPACING_MS, checkSpacingMs = CHECK_SPACING_MS } = {}) {
  const wait = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const p = paths(root);
  const queue = loadQueue(p);
  const candidate = findCandidate(queue, id);
  if (candidate.added || candidate.decision) refuse(`Candidate is ${status(candidate)}; testing is closed.`);
  if (candidate.fields.undetectable) refuse('Manual-only candidates have no signal to test.');
  if (candidate.controlsExposure !== 'private_local') {
    refuse('This control set was previously public; rotate the controls before testing.');
  }
  if (controlsHash(candidate.controls) !== candidate.controlsHash) refuse('Controls changed outside the intake; re-propose.');
  let attempt = currentAttempt(candidate);
  if (!attempt) {
    if (signalAttemptsUsed(candidate) >= MAX_SIGNAL_ATTEMPTS) {
      refuse(`${MAX_SIGNAL_ATTEMPTS} signal attempts already used; mark the candidate manual-only.`);
    }
    attempt = { id: `${candidate.id}@${candidate.hash.slice(0, 12)}`, hash: candidate.hash, fields: candidate.fields,
      controlsHash: candidate.controlsHash, runs: [], result: 'in_progress' };
    candidate.signalAttempts.push(attempt);
  }
  if (attempt.result !== 'in_progress') refuse(`Signal ${attempt.id} already ${attempt.result}; no retries. Edit the signal or mark manual-only.`);
  const last = attempt.runs[attempt.runs.length - 1];
  if (last && now() - Date.parse(last.startedAt) < minRunSpacingMs) {
    const minutes = Math.ceil((minRunSpacingMs - (now() - Date.parse(last.startedAt))) / 60000);
    refuse(`Run ${attempt.runs.length + 1} must start at least 1 hour after the previous run (${minutes} min to go).`);
  }
  const egressLabel = egress || `local:${os.hostname()}`;
  const run = { number: attempt.runs.length + 1, startedAt: new Date(now()).toISOString(), egress: egressLabel,
    productionReachabilityVerified: egressLabel === 'render-staging', checks: [] };
  const plan = [
    ...candidate.controls.positive.map(username => ({ role: 'positive', username, expected: 'found' })),
    ...candidate.controls.negative.map(username => ({ role: 'negative', username, expected: 'not_found' })),
  ];
  const site = { ...candidate.fields };
  for (const [index, check] of plan.entries()) {
    if (index) await wait(checkSpacingMs);
    let result;
    try { result = await probe(site, check.username); } catch (error) {
      result = { status: 'error', statusCode: 0, reasonCodes: [`intake_probe_threw:${error.code || error.name}`] };
    }
    const verdict = VERDICTS.has(result.status) ? result.status : 'unknown';
    run.checks.push({
      at: new Date(now()).toISOString(), role: check.role, username: check.username,
      url: site.url.replace(/\{\}/g, encodeURIComponent(check.username)),
      httpStatus: Number.isInteger(result.statusCode) ? result.statusCode : 0,
      engineStatus: result.status || null, verdict, expected: check.expected, pass: verdict === check.expected,
      reasons: Array.isArray(result.reasonCodes) ? result.reasonCodes.slice(0, 6) : [],
    });
  }
  run.pass = run.checks.every(check => check.pass);
  attempt.runs.push(run);
  if (!run.pass) attempt.result = 'failed';
  else if (attempt.runs.length >= RUNS_REQUIRED) attempt.result = 'passed';
  candidate.history.push({ at: new Date(now()).toISOString(), event: `run_${run.number}_${run.pass ? 'pass' : 'fail'}`, hash: attempt.hash });
  saveQueue(p, queue);
  return { candidate, attempt, run };
}

// Manual-only is decided from evidence (at least one failed signal attempt).
// Like the catalog's existing manual-only entries, the tested fields stay and
// undetectable: true is added, which re-hashes the candidate.
function markManualOnly({ root, id, reason, now = Date.now } = {}) {
  const p = paths(root);
  const queue = loadQueue(p);
  const candidate = findCandidate(queue, id);
  if (candidate.added || candidate.decision) refuse(`Candidate is ${status(candidate)}.`);
  if (candidate.controlsExposure !== 'private_local') {
    refuse('This control set was previously public; rotate the controls before recording a manual-only decision.');
  }
  const failed = candidate.signalAttempts.filter(attempt => attempt.result === 'failed');
  if (!failed.length) refuse('Manual-only needs at least one failed signal attempt on record.');
  const current = currentAttempt(candidate);
  if (current && current.result === 'in_progress') refuse('The current signal is still being tested.');
  if (!reason || !String(reason).trim()) refuse('A reason is required.');
  const fields = canonical({ ...candidate.fields, undetectable: true });
  validateFields(fields);
  const hash = contentHash(fields);
  const at = new Date(now()).toISOString();
  candidate.history.push({ at, event: 'marked_manual_only', from: candidate.hash, to: hash });
  candidate.fields = fields;
  candidate.hash = hash;
  candidate.manualOnly = {
    hash, determinedAt: at, reason: String(reason),
    failedAttempts: failed.map(attempt => ({ id: attempt.id, hash: attempt.hash,
      firstFailure: attempt.runs.flatMap(run => run.checks).find(check => !check.pass) || null })),
  };
  saveQueue(p, queue);
  return candidate;
}

function evidenceFor(candidate) {
  if (candidate.controlsExposure !== 'private_local') {
    return { ok: false, why: 'controls were previously public and have not been replaced' };
  }
  if (candidate.manualOnly && candidate.manualOnly.hash === candidate.hash) {
    return { id: `${candidate.id}@${candidate.hash.slice(0, 12)}:manual-only`, ok: true, kind: 'manual_only' };
  }
  const attempt = currentAttempt(candidate);
  if (!attempt || !attempt.runs.length) return { ok: false, why: 'no test evidence for the current content hash' };
  if (attempt.controlsHash !== controlsHash(candidate.controls)) return { ok: false, why: 'controls changed after testing' };
  if (attempt.result !== 'passed') return { ok: false, why: `signal ${attempt.result} (${attempt.runs.length}/${RUNS_REQUIRED} runs)` };
  return { id: attempt.id, ok: true, kind: 'signal' };
}

function approvalScreen(candidate) {
  const safe = publicCandidate(candidate);
  const allRuns = candidate.signalAttempts.flatMap(attempt => attempt.runs);
  return {
    id: candidate.id, status: status(candidate), hash: candidate.hash, confirm: candidate.hash.slice(0, 12),
    fields: safe.fields, controlSummary: safe.controlSummary,
    evidence: evidenceFor(candidate),
    productionReachability: allRuns.length && allRuns.every(run => run.productionReachabilityVerified)
      ? 'verified' : 'UNVERIFIED (tested from a different egress than the nightly)',
    signalAttempts: safe.signalAttempts,
    controlHistory: safe.controlHistory || [],
    signalAttemptsUsed: `${signalAttemptsUsed(candidate)}/${MAX_SIGNAL_ATTEMPTS}`,
    manualOnly: safe.manualOnly,
    decision: safe.decision,
  };
}

function decide({ root, id, decision, approver, confirm, reason, now = Date.now } = {}) {
  const p = paths(root);
  const queue = loadQueue(p);
  const candidate = findCandidate(queue, id);
  if (!['approved', 'rejected'].includes(decision)) refuse('Decision must be approved or rejected.');
  if (!approver || !String(approver).trim()) refuse('--approver is required.');
  if (candidate.added) refuse('Candidate is already added.');
  if (candidate.decision) refuse(`Candidate already ${candidate.decision.decision}.`);
  if (confirm !== candidate.hash.slice(0, 12)) refuse(`--confirm must be the first 12 characters of the current content hash (${candidate.hash.slice(0, 12)}).`);
  const evidence = evidenceFor(candidate);
  if (decision === 'approved' && !evidence.ok) refuse(`Approval refused: ${evidence.why}.`);
  if (decision === 'rejected' && (!reason || !String(reason).trim())) refuse('A rejection needs --reason.');
  candidate.decision = { decision, approver: String(approver), at: new Date(now()).toISOString(), hash: candidate.hash,
    controlsHash: candidate.controlsHash, evidenceId: evidence.ok ? evidence.id : null, reason: reason ? String(reason) : null };
  candidate.history.push({ at: candidate.decision.at, event: decision, hash: candidate.hash, by: candidate.decision.approver });
  saveQueue(p, queue);
  return candidate;
}

function add({ root, id, now = Date.now } = {}) {
  const p = paths(root);
  const queue = loadQueue(p);
  const candidate = findCandidate(queue, id);
  if (candidate.added) refuse('Candidate is already added.');
  if (!candidate.decision || candidate.decision.decision !== 'approved') refuse('Add refused: candidate is not approved.');
  const hash = contentHash(candidate.fields);
  if (hash !== candidate.hash || hash !== candidate.decision.hash) refuse('Add refused: content hash does not match the approval.');
  if (controlsHash(candidate.controls) !== candidate.decision.controlsHash) refuse('Add refused: controls changed after approval.');
  const evidence = evidenceFor(candidate);
  if (!evidence.ok || evidence.id !== candidate.decision.evidenceId) refuse('Add refused: approval evidence is no longer current.');

  const before = fs.readFileSync(p.catalog, 'utf8');
  const catalog = JSON.parse(before);
  const duplicates = findDuplicates(candidate.fields, catalog, { candidates: [] });
  if (duplicates.hits.length) refuse(`Add refused: catalog now has ${duplicates.hits.map(hit => hit.name).join(', ')}.`);
  const entry = { ...candidate.fields };
  const next = [...catalog, entry];
  const active = next.filter(site => !site.defunct);
  require('../../username-rules').validateCatalog(active);
  require('../../source-request-adapter').validateCatalog(active);
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  // Append-only: the existing bytes must be an untouched prefix of the new file.
  const prefix = before.replace(/\n\]\n?$/, '');
  if (!serialized.startsWith(`${prefix},\n`)) refuse('Add refused: existing catalog bytes would change.');
  fs.writeFileSync(p.catalog, serialized);

  const counts = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-counts.js')],
    { env: { ...process.env, SYNC_ROOT: p.root }, encoding: 'utf8' });
  if (counts.status !== 0) {
    fs.writeFileSync(p.catalog, before);
    refuse(`Add rolled back: count sync failed: ${counts.stderr || counts.stdout}`);
  }

  candidate.added = { at: new Date(now()).toISOString(), hash, catalogIndex: catalog.length };
  candidate.history.push({ at: candidate.added.at, event: 'added', hash });
  saveQueue(p, queue);
  return { candidate, entry, counts: counts.stdout.trim() };
}

module.exports = {
  BOUND_FIELDS, IntakeError, MAX_SIGNAL_ATTEMPTS, MIN_RUN_SPACING_MS, RUNS_REQUIRED,
  add, approvalScreen, canonical, contentHash, decide, duplicateKey, edit, findDuplicates, loadQueue,
  markManualOnly, migratePrivateControls, paths, propose, rotateControls, status, test,
};
