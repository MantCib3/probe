'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

function between(start, end) {
  const first = script.indexOf(start);
  const last = first >= 0 ? script.indexOf(end, first + start.length) : -1;
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return script.slice(first, last);
}

function functionSlice(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = re.exec(script);
  assert.ok(match, `missing function ${name}`);
  const open = script.indexOf('{', match.index);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = open; i < script.length; i++) {
    const ch = script[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return script.slice(match.index, i + 1);
    }
  }
  assert.fail(`unterminated function ${name}`);
}

function analystContext(extra = {}) {
  const storage = new Map();
  const context = vm.createContext({
    URL, Blob, setTimeout() {}, console,
    analystState: { analystVersion: 1, requirement: null, actions: [] },
    analystBaselineRequirement: null,
    analystCorruptRaw: null,
    pinnedItems: [],
    captures: {},
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    document: { createElement: () => ({ innerHTML: '', childNodes: [], remove() {}, replaceWith() {}, removeAttribute() {} }) },
    showCaseWarning() {},
    $: () => null,
    pinStore: { putPin() {}, deletePin() {} },
    renderAnalystLog() {},
    ...extra,
  });
  const slices = [
    'stripControls',
    'localId',
    'ensurePinId',
    'isIsoTimestamp',
  ];
  vm.runInContext(slices.map(functionSlice).join('\n'), context);
  const constantsStart = script.indexOf('const ANALYST_STORAGE_KEY');
  const constantsEnd = script.indexOf('function localId(', constantsStart);
  assert.ok(constantsStart >= 0 && constantsEnd > constantsStart);
  vm.runInContext(script.slice(constantsStart, constantsEnd), context);
  const analystStart = script.indexOf('function sanitiseAnalystGrade(');
  const analystEnd = script.indexOf('\nfunction exportEvidence(', analystStart);
  assert.ok(analystStart >= 0 && analystEnd > analystStart);
  vm.runInContext(script.slice(analystStart, analystEnd), context);
  return { context, storage };
}

function importContext(bundle, initialState = { analystVersion: 1, requirement: null, actions: [] }) {
  const { context } = analystContext({ analystState: initialState });
  const nodes = {
    npTitle: { value: '' },
    npEditor: { textContent: '', innerText: '', append() {} },
  };
  context.$ = id => nodes[id] || null;
  context.window = { confirm: () => true };
  context.document = {
    createElement() { return {}; },
    createTextNode(value) { return { textContent: value }; },
  };
  context.pinStore = { async putPin() { return true; }, async putCapture() { return true; } };
  context.saveCaseNotes = () => true;
  context.saveAnalystState = () => true;
  context.updateNotepad = () => {};
  context.showCaseWarning = message => { context.lastWarning = message; };
  context.parseCaseBundle = () => bundle;
  context.recordAnalystAction = action => { context.importEvent = action; return action; };
  vm.runInContext(functionSlice('importCaseBundle'), context);
  return context;
}

test('analyst constants and state use the closed slice 1 contract', () => {
  const { context } = analystContext();
  assert.deepEqual(Object.keys(vm.runInContext('ANALYST_AXES', context)).sort(),
    ['analyticalConfidence', 'observationCredibility', 'samePersonProbability', 'sourceReliability']);
  assert.ok(vm.runInContext("ANALYST_ACTION_TYPES.includes('revert')", context));
  assert.ok(vm.runInContext("ANALYST_DISPOSITIONS.includes('unreviewed')", context));
  assert.equal(vm.runInContext('ANALYST_MAX_ACTIONS', context), 1000);
  assert.equal(vm.runInContext('ANALYST_MAX_STORAGE_BYTES', context), 512 * 1024);
  assert.deepEqual(JSON.parse(JSON.stringify(context.sanitiseAnalystState({
    analystVersion: 1,
    requirement: { decision: '# retain', deadline: '2026-12-31', stopCriteria: 'stop\nnow' },
    actions: [],
  }))), {
    analystVersion: 1,
    requirement: { decision: '# retain', deadline: '2026-12-31', stopCriteria: 'stop\nnow', updatedAt: null },
    actions: [],
  });
});

test('analyst sanitizers reject unknown fields, dispositions and grades', () => {
  const { context } = analystContext();
  assert.equal(context.sanitiseAnalystGrade({ sourceReliability: '<b>high</b>', secret: true }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(context.sanitiseAnalystGrade({ sourceReliability: 'high', secret: true }))),
    { sourceReliability: 'high', observationCredibility: null, samePersonProbability: null,
      analyticalConfidence: null, gradedAt: null });
  assert.equal(context.sanitiseAnalystGrade({ unknownAxis: 'high' }), null);
  assert.equal(context.sanitiseAnalystRequirement({
    decision: 'answer',
    deadline: 'not-a-date',
    stopCriteria: '<script>bad</script>',
    secret: 'drop',
  }).deadline, null);
  assert.equal(context.sanitiseAnalystRequirement({
    decision: 'answer', deadline: '2026-12-31', stopCriteria: 'stop',
  }).deadline, '2026-12-31');
  assert.equal(context.sanitiseAnalystAction({
    id: 'action-1',
    type: 'grade',
    targetPinId: 'pin-1',
    field: 'grade',
    prev: 'secret',
    next: { sourceReliability: 'high' },
    at: 'not-a-date',
  }), null);
});

test('analyst state actions, grades, requirements and annotations preserve verdicts', () => {
  const pin = { localId: 'pin-1', name: 'Example', status: 'found', analystDisposition: 'unreviewed', analystGrade: null };
  const { context } = analystContext({ pinnedItems: [pin] });
  context.setPinDisposition(pin, 'confirmed', 'matches');
  context.setPinGradeAxis(pin, 'sourceReliability', 'high');
  context.saveRequirement({ decision: 'identify the account', deadline: '2026-12-31', stopCriteria: 'two independent sources' });
  context.annotatePin(pin, 'Handle alone is not enough.');

  assert.equal(pin.status, 'found');
  assert.equal(pin.analystDisposition, 'confirmed');
  assert.equal(pin.analystGrade.sourceReliability, 'high');
  assert.equal(context.analystState.requirement.decision, 'identify the account');
  assert.equal(context.analystState.actions.length, 4);
  assert.equal(context.analystState.actions.every(action => Object.keys(action).every(key => key !== 'secret')), true);
});

test('analyst revert reverses state and action changes without changing verdict', () => {
  const pin = { localId: 'pin-1', status: 'not_found', analystDisposition: 'unreviewed', analystGrade: null };
  const { context } = analystContext({ pinnedItems: [pin] });
  context.setPinDisposition(pin, 'rejected', 'false result');
  const action = context.analystState.actions[0];
  const result = context.revertAnalystAction(action.id, 'corrected review');
  assert.equal(result, true);
  assert.equal(pin.status, 'not_found');
  assert.equal(pin.analystDisposition, 'unreviewed');
  assert.equal(context.analystState.actions.length, 2);
  assert.equal(context.analystState.actions[1].type, 'revert');
});

test('analyst state has storage and action bounds and can round-trip', () => {
  const { context, storage } = analystContext();
  const maxActions = vm.runInContext('ANALYST_MAX_ACTIONS', context);
  const actions = Array.from({ length: maxActions + 50 }, (_, i) => ({
    id: `action-${i}`, type: 'annotate', pinId: `pin-${i}`, text: 'x', timestamp: '2026-12-18T00:00:00Z',
  }));
  vm.runInContext(`analystState = { analystVersion: 1, requirement: null, actions: ${JSON.stringify(actions)} }`, context);
  assert.equal(context.saveAnalystState(), false);
  assert.equal(storage.size, 0);

  const largeReason = 'r'.repeat(1000);
  const oversized = Array.from({ length: maxActions }, (_, i) => ({
    id: `large-${i}`, at: '2026-12-18T00:00:00Z', type: 'annotate',
    targetPinId: null, targetLabel: '', reason: largeReason,
    field: null, prev: null, next: null, reverts: null,
  }));
  context.analystState = { analystVersion: 1, requirement: null, actions: oversized };
  assert.equal(context.saveAnalystState(), false);
  assert.equal(storage.size, 0);

  vm.runInContext(`analystState = { analystVersion: 1,
    requirement: { decision: 'verify', deadline: null, stopCriteria: null, updatedAt: null },
    actions: ${JSON.stringify(actions.slice(0, maxActions).map((action, i) => ({
      id: action.id,
      at: `2026-12-18T00:${String(i % 60).padStart(2, '0')}:00Z`,
      type: 'annotate',
      targetPinId: null,
      targetLabel: '',
      reason: 'x',
      field: null,
      prev: null,
      next: null,
      reverts: null,
    })))} }`, context);
  assert.equal(context.saveAnalystState(), true);
  assert.equal(context.loadAnalystState().actions.length, maxActions);
  assert.equal(context.loadAnalystState().analystVersion, 1);
});

test('analyst bundle roundtrip preserves workspace and remaps imported pin IDs', () => {
  const pin = {
    localId: 'pin-old', name: 'Example', status: 'found', url: 'https://example.test/alice',
    analystDisposition: 'confirmed',
    analystGrade: { sourceReliability: 'high', observationCredibility: null,
      samePersonProbability: 'likely', analyticalConfidence: null, gradedAt: '2026-12-18T00:00:00Z' },
  };
  const { context } = analystContext({
    pinnedItems: [pin],
    captures: {},
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    $: id => id === 'npTitle' ? { value: 'Analyst case' } : { innerText: 'Notes' },
  });
  context.currentCaseId = 'case-fixture';
  context.localStorage.setItem('probe_case_id', 'case-fixture');
  const slices = [
    'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime', 'caseExportFilename',
    'exportEvidence', 'exportProfile', 'exportProvenance', 'exportResult',
    'exportMetadata', 'isIsoTimestamp', 'exportCapture', 'ensureCurrentCaseId',
    'ensurePinId',
  ];
  vm.runInContext(slices.map(functionSlice).join('\n'), context);
  vm.runInContext([
    'buildCaseBundle', 'validateCaseBundle', 'parseCaseBundle',
  ].map(functionSlice).join('\n'), context);
  context.saveRequirement({
    decision: 'Identify account',
    deadline: '2026-12-31',
    stopCriteria: 'Two sources',
  });
  context.setPinDisposition(pin, 'confirmed', 'identity confirmed');
  const bundle = context.buildCaseBundle();
  assert.equal(bundle.analyst.analystVersion, 1);
  assert.equal(bundle.analyst.requirement.decision, 'Identify account');
  assert.equal(bundle.pins[0].analystDisposition, 'confirmed');
  assert.equal(bundle.pins[0].analystGrade.sourceReliability, 'high');

  const parsed = context.parseCaseBundle(JSON.stringify(bundle));
  assert.equal(parsed.analyst.requirement.decision, 'Identify account');
  assert.notEqual(parsed.pins[0].localId, 'pin-old');
  for (const action of parsed.analyst.actions) {
    if (action.field === 'disposition' || action.field === 'grade') {
      assert.equal(action.targetPinId, parsed.pins[0].localId);
    }
  }

  const oldBundle = JSON.parse(JSON.stringify(bundle));
  delete oldBundle.analyst;
  const legacy = context.parseCaseBundle(JSON.stringify(oldBundle));
  assert.equal(legacy.analyst.analystVersion, 1);
  assert.equal(legacy.analyst.requirement, null);
  assert.deepEqual(Array.from(legacy.analyst.actions), []);
});

test('sanitizers cap, deduplicate, stably sort and neutralize hostile analyst input', () => {
  const { context } = analystContext();
  const action = (id, at, reason) => ({
    id, at, type: 'annotate', targetPinId: 'pin\u202E1', targetLabel: '<script>target</script>',
    reason, field: null, prev: { hostile: true }, next: { hostile: true }, reverts: 'ignored',
    unknown: 'discard',
  });
  const result = context.sanitiseAnalystState({
    analystVersion: 99,
    requirement: {
      decision: '<script>'.padEnd(1000, 'd'),
      stopCriteria: 'stop\u202Enow',
      deadline: '2026-02-30',
      updatedAt: 'bad',
      extra: true,
    },
    actions: [
      action('a', '2026-12-18T00:00:02Z', 'last'),
      action('b', '2026-12-18T00:00:01Z', 'first'),
      action('a', '2026-12-18T00:00:03Z', 'duplicate'),
    ],
  });
  assert.deepEqual(result.actions.map(entry => entry.id), ['b', 'a']);
  assert.equal(result.actions[1].reason, 'last');
  assert.equal(result.actions[0].targetPinId, 'pin1');
  assert.equal(result.actions[0].targetLabel, '<script>target</script>');
  assert.deepEqual(result.actions[0].prev, null);
  assert.deepEqual(result.actions[0].next, null);
  assert.equal(Object.hasOwn(result.actions[0], 'unknown'), false);
  assert.equal(result.requirement.deadline, null);
  assert.equal(result.requirement.updatedAt, null);
  assert.equal(result.requirement.decision.length, 1000);
  assert.equal(result.something, undefined);
  assert.equal(context.sanitiseAnalystAction({ ...action('x', '2026-12-18T00:00:00Z', 'x'), type: 'unknown' }), null);
  assert.equal(context.sanitiseAnalystAction({ ...action('x', '2026-12-18T00:00:00Z', 'x'), field: 'disposition', prev: 'found' }).prev, null);
  const capped = context.sanitiseAnalystAction({
    ...action('capped', '2026-12-18T00:00:00Z', 'r'.repeat(1500)),
    targetLabel: 'l'.repeat(500),
  });
  assert.equal(capped.reason.length, 1000);
  assert.equal(capped.targetLabel.length, 300);
});

test('cannot_judge remains distinct from ungraded and grades never produce a composite', () => {
  const { context } = analystContext();
  const timestamp = '2026-12-18T00:00:00Z';
  const grade = context.sanitiseAnalystGrade({
    sourceReliability: 'cannot_judge',
    observationCredibility: null,
    samePersonProbability: null,
    analyticalConfidence: null,
    gradedAt: timestamp,
  });
  assert.equal(grade.sourceReliability, 'cannot_judge');
  assert.equal(context.sanitiseAnalystGrade(null), null);
  assert.equal(context.sanitiseAnalystGrade({
    sourceReliability: null, observationCredibility: null,
    samePersonProbability: null, analyticalConfidence: null, gradedAt: timestamp,
  }), null);
  assert.deepEqual(Object.keys(grade).sort(),
    ['analyticalConfidence', 'gradedAt', 'observationCredibility', 'samePersonProbability', 'sourceReliability']);
  const bundle = { analyst: context.sanitiseAnalystState({ actions: [], requirement: null, score: 9 }) };
  const visit = value => {
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, child]) => [key, ...visit(child)]);
  };
  assert.equal(visit(bundle.analyst).some(key => /^(score|total|rank|average)$/i.test(key)), false);
});

test('grading and dispositions work independently of verdict status and preserve verdict fields', () => {
  const statuses = ['found', 'not_found', 'unknown', 'blocked'];
  const pins = statuses.map((status, index) => ({
    localId: `pin-${index}`, name: `pin ${index}`, status, confidence: index / 4,
    reasonCodes: ['unchanged'], evidence: { checkedAt: '2026-12-18T00:00:00Z' },
    provenance: { evidenceHash: `hash-${index}` },
  }));
  const before = JSON.stringify(pins.map(({ status, confidence, reasonCodes, evidence, provenance }) =>
    ({ status, confidence, reasonCodes, evidence, provenance })));
  const { context } = analystContext({ pinnedItems: pins });
  for (const pin of pins) {
    context.setPinGradeAxis(pin, 'sourceReliability', 'cannot_judge');
    context.setPinDisposition(pin, 'excluded', 'analyst view');
  }
  assert.deepEqual(pins.map(pin => pin.status), statuses);
  assert.ok(pins.every(pin => pin.analystGrade.sourceReliability === 'cannot_judge'));
  assert.equal(JSON.stringify(pins.map(({ status, confidence, reasonCodes, evidence, provenance }) =>
    ({ status, confidence, reasonCodes, evidence, provenance }))), before);
  const legacy = { name: 'legacy', status: 'blocked', confidence: 0.4, reasonCodes: ['blocked'], evidence: { method: 'http' }, provenance: { source: 'fixture' } };
  const legacyVerdict = JSON.stringify(Object.fromEntries(['status', 'confidence', 'reasonCodes', 'evidence', 'provenance']
    .map(key => [key, legacy[key]])));
  delete legacy.analystGrade;
  delete legacy.analystDisposition;
  assert.equal(JSON.stringify(Object.fromEntries(['status', 'confidence', 'reasonCodes', 'evidence', 'provenance']
    .map(key => [key, legacy[key]]))), legacyVerdict);
});

test('action log snapshots remain append-only across disposition, annotation and grade actions', () => {
  const pin = { localId: 'pin-1', name: 'Source', username: 'alice', status: 'unknown' };
  const { context } = analystContext({ pinnedItems: [pin] });
  context.setPinDisposition(pin, 'confirmed', 'reviewed');
  context.annotatePin(pin, 'additional context');
  context.setPinGradeAxis(pin, 'sourceReliability', 'moderate');
  const [disposition, annotation, grade] = context.analystState.actions;
  assert.deepEqual([disposition.type, annotation.type, grade.type], ['confirm', 'annotate', 'grade']);
  assert.equal(disposition.targetLabel, 'Source @alice');
  assert.equal(disposition.field, 'disposition');
  assert.equal(disposition.prev, 'unreviewed');
  assert.equal(disposition.next, 'confirmed');
  assert.equal(annotation.field, null);
  assert.equal(annotation.reason, 'additional context');
  assert.equal(grade.field, 'grade');
  assert.equal(grade.prev, null);
  const snapshot = JSON.stringify(disposition);
  context.setPinDisposition(pin, 'rejected', 'changed review');
  assert.equal(JSON.stringify(disposition), snapshot);
});

test('reverts reject stale imported requirements and preserve append-only history', () => {
  const { context } = analystContext();
  context.saveRequirement({ decision: 'current', deadline: '', stopCriteria: '' });
  const currentEntry = context.analystState.actions.at(-1);
  context.analystState.actions.push(context.sanitiseAnalystAction({
    id: 'imported-requirement', at: '2026-12-18T00:00:00Z', type: 'requirement',
    targetPinId: null, targetLabel: '', reason: '', field: 'requirement',
    prev: { decision: 'old', deadline: null, stopCriteria: '', updatedAt: '2026-12-17T00:00:00Z' },
    next: { decision: 'old imported value', deadline: null, stopCriteria: '', updatedAt: '2026-12-18T00:00:00Z' },
    reverts: null,
  }));
  assert.equal(context.canRevertAnalystAction('imported-requirement'), false);
  assert.equal(context.revertAnalystAction('imported-requirement', ''), false);
  assert.equal(context.canRevertAnalystAction(currentEntry.id), false);
  assert.equal(context.revertAnalystAction(currentEntry.id, ''), false);
  assert.equal(context.analystState.requirement.decision, 'current');
});

test('latest-only pin reverts append new entries and requirement revert restores the prior header', () => {
  const pin = { localId: 'pin-revert', status: 'found' };
  const { context } = analystContext({ pinnedItems: [pin] });
  context.setPinDisposition(pin, 'confirmed', 'first');
  const first = context.analystState.actions[0];
  context.setPinDisposition(pin, 'rejected', 'second');
  const latest = context.analystState.actions[1];
  assert.equal(context.revertAnalystAction(first.id, ''), false);
  assert.equal(context.revertAnalystAction(latest.id, ''), true);
  assert.equal(pin.analystDisposition, 'confirmed');
  assert.equal(context.revertAnalystAction(latest.id, ''), false);
  assert.equal(context.analystState.actions[2].reverts, latest.id);
  assert.equal(context.revertAnalystAction(context.recordAnalystAction({ type: 'export' }).id, ''), false);

  const { context: requirementContext } = analystContext();
  requirementContext.saveRequirement({ decision: 'before', deadline: '', stopCriteria: '' });
  const prior = requirementContext.analystState.actions[0];
  requirementContext.saveRequirement({ decision: 'after', deadline: '', stopCriteria: '' });
  const current = requirementContext.analystState.actions[1];
  assert.equal(requirementContext.revertAnalystAction(current.id, ''), true);
  assert.equal(requirementContext.analystState.requirement.decision, 'before');
  assert.equal(requirementContext.analystState.actions[2].reverts, current.id);
  assert.equal(requirementContext.revertAnalystAction(prior.id, ''), false);
});

test('concurrent analyst tabs merge unique actions and refuse divergent requirement overwrites', () => {
  const { context, storage } = analystContext();
  context.loadAnalystState();
  const remoteAction = {
    id: 'remote-action', at: '2026-12-18T00:00:00Z', type: 'annotate',
    targetPinId: null, targetLabel: '', reason: 'from another tab',
    field: null, prev: null, next: null, reverts: null,
  };
  const key = vm.runInContext('ANALYST_STORAGE_KEY', context);
  storage.set(key, JSON.stringify({
    analystVersion: 1, requirement: null, actions: [remoteAction],
  }));
  context.annotatePin(null, 'from this tab');
  assert.equal(context.analystState.actions.length, 2);
  assert.ok(context.analystState.actions.some(action => action.id === 'remote-action'));

  context.saveRequirement({ decision: 'first tab', deadline: '', stopCriteria: '' });
  const remote = JSON.parse(storage.get(key));
  remote.requirement = {
    decision: 'second tab', deadline: null, stopCriteria: '',
    updatedAt: '2026-12-18T00:00:01Z',
  };
  storage.set(key, JSON.stringify(remote));
  assert.equal(context.saveRequirement({ decision: 'overwrite', deadline: '', stopCriteria: '' }), false);
  assert.equal(context.analystState.requirement.decision, 'first tab');
});

test('corrupt analyst storage is backed up and preserved until a successful mutation', () => {
  const { context, storage } = analystContext();
  const key = vm.runInContext('ANALYST_STORAGE_KEY', context);
  storage.set(key, '{not json');
  context.loadAnalystState();
  assert.equal(storage.get(key), '{not json');
  assert.equal(storage.get(`${key}_backup`), '{not json');
  context.annotatePin(null, 'repair via mutation');
  assert.equal(JSON.parse(storage.get(key)).actions.length, 1);
  assert.equal(storage.get(`${key}_backup`), '{not json');
});

test('bundle validation rejects unsupported and oversized analyst state; orphan targets retain labels', () => {
  const { context } = analystContext();
  const slices = [
    'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime', 'exportEvidence',
    'exportProfile', 'exportProvenance', 'exportResult', 'exportMetadata',
    'isIsoTimestamp', 'exportCapture', 'localId',
  ];
  vm.runInContext(slices.map(functionSlice).join('\n'), context);
  vm.runInContext(['validateCaseBundle', 'parseCaseBundle'].map(functionSlice).join('\n'), context);
  const base = { bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 2,
    generatedAt: '2026-12-18T00:00:00Z', pins: [], captures: [] };
  assert.throws(() => context.validateCaseBundle({ ...base, analyst: { analystVersion: 2 } }),
    /Unsupported analyst workspace version/);
  assert.throws(() => context.validateCaseBundle({ ...base, analyst: { analystVersion: 1, actions: Array(1001).fill({}) } }),
    /Analyst action log/);
  const orphan = {
    id: 'orphan', at: '2026-12-18T00:00:00Z', type: 'annotate',
    targetPinId: 'gone-pin', targetLabel: 'Expired source @alice', reason: '',
    field: null, prev: null, next: null, reverts: null,
  };
  const parsed = context.parseCaseBundle(JSON.stringify({ ...base,
    analyst: { analystVersion: 1, requirement: null, actions: [orphan], unknown: true },
  }));
  assert.equal(parsed.analyst.actions[0].targetPinId, null);
  assert.equal(parsed.analyst.actions[0].targetLabel, 'Expired source @alice');
  assert.equal(Object.hasOwn(parsed.analyst, 'unknown'), false);
});

test('bundle imports deduplicate/sort actions, preserve existing requirements and abort over-limit merges', async () => {
  const action = (id, at) => ({
    id, at, type: 'annotate', targetPinId: null, targetLabel: '',
    reason: id, field: null, prev: null, next: null, reverts: null,
  });
  const importedRequirement = {
    decision: 'from import', deadline: null, stopCriteria: '',
    updatedAt: '2026-12-18T00:00:00Z',
  };
  const bundle = {
    pins: [], captures: [],
    analyst: {
      analystVersion: 1,
      requirement: importedRequirement,
      actions: [action('duplicate', '2026-12-18T00:00:02Z'), action('new', '2026-12-18T00:00:01Z')],
    },
  };
  const context = importContext(bundle, {
    analystVersion: 1,
    requirement: { decision: 'local', deadline: null, stopCriteria: '', updatedAt: '2026-12-17T00:00:00Z' },
    actions: [action('duplicate', '2026-12-18T00:00:02Z'), action('old', '2026-12-18T00:00:00Z')],
  });
  assert.equal(await context.importCaseBundle({ size: 2, async text() { return '{}'; } }), true);
  assert.equal(context.analystState.requirement.decision, 'local');
  assert.deepEqual(context.analystState.actions.map(entry => entry.id), ['old', 'new', 'duplicate']);
  assert.equal(context.importEvent.type, 'import');

  const requirementContext = importContext(bundle);
  assert.equal(await requirementContext.importCaseBundle({ size: 2, async text() { return '{}'; } }), true);
  assert.equal(requirementContext.analystState.requirement.decision, 'from import');

  const tooManyActions = Array.from({ length: 1000 }, (_, index) =>
    action(`existing-${index}`, `2026-12-18T00:${String(index % 60).padStart(2, '0')}:00Z`));
  const overLimit = importContext({
    pins: [{ localId: 'incoming-pin', name: 'Incoming', status: 'found' }],
    captures: [],
    analyst: { analystVersion: 1, requirement: null, actions: [action('one-more', '2026-12-18T00:00:00Z')] },
  }, { analystVersion: 1, requirement: null, actions: tooManyActions });
  assert.equal(await overLimit.importCaseBundle({ size: 2, async text() { return '{}'; } }), false);
  assert.equal(overLimit.pinnedItems.length, 0);
  assert.equal(overLimit.analystState.actions.length, 1000);
  assert.match(overLimit.lastWarning, /exceed the analyst log limit/);
});

test('Markdown exports requirement, separate grade axes and escaped hostile log fields', () => {
  const hostile = '<script># forged\n[link](javascript:alert(1))</script>';
  let exportedMarkdown = '';
  const anchor = { click() {} };
  const context = analystContext({
    analystState: {
      analystVersion: 1,
      requirement: { decision: 'Assess safely', deadline: null, stopCriteria: 'stop', updatedAt: '2026-12-18T00:00:00Z' },
      actions: [{
        id: 'a', at: '2026-12-18T00:00:00Z', type: 'annotate', targetPinId: null,
        targetLabel: hostile, reason: hostile, field: null, prev: null, next: null, reverts: null,
      }],
    },
    pinnedItems: [{
      name: 'Source', url: null, status: 'unknown', analystDisposition: 'excluded',
      analystGrade: { sourceReliability: 'high', observationCredibility: 'possible',
        samePersonProbability: null, analyticalConfidence: 'low', gradedAt: '2026-12-18T00:00:00Z' },
    }],
    $: id => id === 'npTitle' ? { value: 'Case' } : { innerText: '' },
    URL: { createObjectURL: blob => {
      exportedMarkdown = blob.parts.join('');
      return 'blob:fixture';
    }, revokeObjectURL() {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    document: { createElement: () => anchor },
    safeFilenameSlug: value => value || 'case',
    mdUrl: () => '[url withheld]',
  });
  const start = script.indexOf('function exportMarkdown() {');
  const end = script.indexOf('\nfunction exportAllImages(', start);
  assert.ok(start >= 0 && end > start);
  const markdownStart = script.indexOf('function markdownText(');
  assert.ok(markdownStart >= 0 && start > markdownStart);
  vm.runInContext([script.slice(markdownStart, start), script.slice(start, end)].join('\n'), context.context);
  context.context.exportMarkdown();
  assert.match(exportedMarkdown, /## Requirement/);
  assert.match(exportedMarkdown, /## Analyst log/);
  assert.match(exportedMarkdown, /Source reliability: high/);
  assert.match(exportedMarkdown, /Observation credibility: possible/);
  assert.match(exportedMarkdown, /Disposition: excluded/);
  assert.match(exportedMarkdown, /&lt;script&gt;/);
  assert.doesNotMatch(exportedMarkdown, /<script>/i);
  assert.doesNotMatch(exportedMarkdown, /^# forged$/m);
  assert.doesNotMatch(exportedMarkdown, /\[link\]\(javascript:/);
});

test('analyst controls, clear behavior and offline analyst functions stay browser-local', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  for (const text of ['npReqSave', 'npAnnotateCase', 'npActionLog']) {
    assert.ok(html.includes(text), `missing analyst UI control ${text}`);
  }
  for (const text of ['data-grade-axis', 'data-disposition']) {
    assert.ok(script.includes(text), `missing analyst UI control ${text}`);
  }
  assert.match(script, /localStorage\.removeItem\(ANALYST_STORAGE_KEY\)/);
  assert.match(script, /localStorage\.removeItem\(`\$\{ANALYST_STORAGE_KEY\}_backup`\)/);
  assert.match(script, /if \(reason === null \|\| !reason\.trim\(\)\) return;/);
  assert.match(script, /if \(text === null \|\| !text\.trim\(\)\) return;/);
  assert.match(script, /window\.confirm\('Delete all saved pins, captures, requirement and analyst log from this browser/);
  const analystFunctions = [
    'loadAnalystState', 'saveAnalystState', 'recordAnalystAction', 'setPinDisposition',
    'setPinGradeAxis', 'saveRequirement', 'annotatePin', 'revertAnalystAction',
    'buildCaseBundle', 'parseCaseBundle', 'importCaseBundle', 'exportCaseBundle',
  ].map(functionSlice).join('\n');
  assert.doesNotMatch(analystFunctions, /\bfetch\s*\(|XMLHttpRequest/);
});

test('clear-saved removes analyst state and backup without deleting case title or notes', async () => {
  const { context, storage } = analystContext({
    window: { confirm: () => true },
    pinStore: { async clearAll() {} },
    updateNotepad() {},
    requirementForm: { dataset: { requirementSnapshot: 'saved' } },
  });
  const key = vm.runInContext('ANALYST_STORAGE_KEY', context);
  storage.set(key, JSON.stringify({
    analystVersion: 1, requirement: null, actions: [],
  }));
  storage.set(`${key}_backup`, 'backup');
  storage.set('probe_case_title', 'keep title');
  storage.set('probe_case_content', '<p>keep notes</p>');
  const start = script.indexOf('if (npClearSaved) npClearSaved.addEventListener(');
  const end = script.indexOf('\n\n  updateDorkPanel', start);
  assert.ok(start >= 0 && end > start);
  context.npClearSaved = {
    addEventListener(_type, handler) { this.handler = handler; },
  };
  vm.runInContext(script.slice(start, end), context);
  await context.npClearSaved.handler();
  assert.equal(storage.has(key), false);
  assert.equal(storage.has(`${key}_backup`), false);
  assert.equal(storage.get('probe_case_title'), 'keep title');
  assert.equal(storage.get('probe_case_content'), '<p>keep notes</p>');
  assert.equal(context.analystState.actions.length, 0);
  assert.equal(context.requirementForm.dataset.requirementSnapshot, undefined);
});
