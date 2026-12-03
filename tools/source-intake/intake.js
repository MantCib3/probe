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
const CANDIDATES_FILE = 'source-candidates.json';
const CONTROLS_FILE = 'source-controls.json';
const SCHEMA_VERSION = 1;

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
  return {
    root,
    catalog: path.join(root, 'sites.json'),
    candidates: path.join(root, STATE_DIR, CANDIDATES_FILE),
    controls: path.join(root, STATE_DIR, CONTROLS_FILE),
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

const loadQueue = p => readJson(p.candidates, { schemaVersion: SCHEMA_VERSION, candidates: [] });
const saveQueue = (p, queue) => writeJsonAtomic(p.candidates, queue);
const loadCatalog = p => JSON.parse(fs.readFileSync(p.catalog, 'utf8'));

function findCandidate(queue, id) {
  return queue.candidates.find(item => item.id === id) || refuse(`No candidate with id "${id}".`);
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
    if (!isValidUsername(name)) refuse(`Positive control "${name}" is not a valid username.`);
    const reason = incompatibleReason(fields, name);
    if (reason) refuse(`Positive control "${name}" breaks the platform rule: ${reason}`);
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
    duplicateCheck: { key: duplicates.key, checkedAt: at, hits: [] },
    signalAttempts: [], manualOnly: null, decision: null, added: null,
    history: [{ at, event: 'proposed', hash }],
  };
  queue.candidates.push(candidate);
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
  const { PROBE_DEADLINE_MS } = require('../../lib/config');
  return probeWithDeadline(site, username, PROBE_DEADLINE_MS).promise.then(normalizeResult);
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
  const attempts = candidate.signalAttempts;
  const allRuns = attempts.flatMap(attempt => attempt.runs);
  return {
    id: candidate.id, status: status(candidate), hash: candidate.hash, confirm: candidate.hash.slice(0, 12),
    fields: candidate.fields, controls: { positive: candidate.controls.positive, negative: candidate.controls.negative },
    evidence: evidenceFor(candidate),
    productionReachability: allRuns.length && allRuns.every(run => run.productionReachabilityVerified)
      ? 'verified' : 'UNVERIFIED (tested from a different egress than the nightly)',
    signalAttempts: attempts.map(attempt => ({ id: attempt.id, result: attempt.result,
      current: attempt.hash === candidate.hash,
      runs: attempt.runs.map(run => ({ number: run.number, startedAt: run.startedAt, egress: run.egress, pass: run.pass,
        checks: run.checks.map(check => `${check.role} ${check.username}: ${check.verdict} (HTTP ${check.httpStatus}, engine ${check.engineStatus}, ${check.reasons.join('+') || '-'}) expected ${check.expected}`) })) })),
    signalAttemptsUsed: `${signalAttemptsUsed(candidate)}/${MAX_SIGNAL_ATTEMPTS}`,
    manualOnly: candidate.manualOnly,
    decision: candidate.decision,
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

  const controls = readJson(p.controls, { schemaVersion: SCHEMA_VERSION, sources: {} });
  controls.sources[candidate.id] = { name: entry.name, hash, addedAt: new Date(now()).toISOString(),
    evidenceId: evidence.id, positive: candidate.controls.positive, negative: candidate.controls.negative };
  writeJsonAtomic(p.controls, controls);
  candidate.added = { at: new Date(now()).toISOString(), hash, catalogIndex: catalog.length };
  candidate.history.push({ at: candidate.added.at, event: 'added', hash });
  saveQueue(p, queue);
  return { candidate, entry, counts: counts.stdout.trim() };
}

module.exports = {
  BOUND_FIELDS, IntakeError, MAX_SIGNAL_ATTEMPTS, MIN_RUN_SPACING_MS, RUNS_REQUIRED,
  add, approvalScreen, canonical, contentHash, decide, duplicateKey, edit, findDuplicates, loadQueue, markManualOnly,
  paths, propose, status, test,
};
