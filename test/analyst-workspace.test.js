'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const profileFields = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-fields.js'), 'utf8');
const profileModel = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-model.js'), 'utf8');
const analystCore = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
const captureHonesty = fs.readFileSync(path.join(__dirname, '..', 'lib', 'capture-honesty.js'), 'utf8');
const tracePresentation = fs.readFileSync(path.join(__dirname, '..', 'lib', 'trace-presentation.js'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, '..', 'client', 'util.js'), 'utf8') + '\n' +
  profileFields + '\n' + profileModel + '\n' +
  '\n' + fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

function between(start, end) {
  const first = script.indexOf(start);
  const last = first >= 0 ? script.indexOf(end, first + start.length) : -1;
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return script.slice(first, last);
}

function functionSlice(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const source = re.test(analystCore) ? analystCore : script;
  const match = re.exec(source);
  assert.ok(match, `missing function ${name}`);
  const open = source.indexOf('{', match.index);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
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
      if (depth === 0) return source.slice(match.index, i + 1);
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
    analystBaselineAch: null,
    analystBaselineState: null,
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
    profileView: resultOrPin => resultOrPin?.profile
      ? { profile: resultOrPin.profile, enrichment: null } : null,
    ...extra,
  });
  vm.runInContext(captureHonesty + '\n' + tracePresentation, context);
  vm.runInContext(profileFields, context);
  vm.runInContext(between('const REASON_LABEL', '\nlet results') +
    between('function humanizeReasons(', '\nfunction pushCaseEvent('), context);
  const slices = [
    'stripControls',
    'safeUrl',
    'localId',
    'ensurePinId',
    'isIsoTimestamp',
  ];
  vm.runInContext(slices.map(functionSlice).join('\n'), context);
  const constantsStart = analystCore.indexOf('const CASE_BUNDLE_MAX_BYTES');
  const constantsEnd = analystCore.indexOf('function safeCaseUrl(', constantsStart);
  assert.ok(constantsStart >= 0 && constantsEnd > constantsStart);
  vm.runInContext(analystCore.slice(constantsStart, constantsEnd), context);
  const analystStart = analystCore.indexOf('function safeCaseUrl(');
  const analystEnd = analystCore.indexOf('\nfunction mergeDatedRecordLists(', analystStart);
  assert.ok(analystStart >= 0 && analystEnd > analystStart);
  vm.runInContext(analystCore.slice(analystStart, analystEnd), context);
  vm.runInContext(functionSlice('captureHonestyText'), context);
  vm.runInContext([
    'mergeDatedRecordLists', 'mergeHandlingPairs', 'prepareSlice3Import',
  ].map(functionSlice).join('\n'), context);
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
    ['analyticalConfidence', 'observationCredibility', 'sourceReliability']);
  assert.ok(vm.runInContext("ANALYST_ACTION_TYPES.includes('revert')", context));
  assert.ok(vm.runInContext("ANALYST_DISPOSITIONS.includes('unreviewed')", context));
  assert.equal(vm.runInContext('ANALYST_MAX_ACTIONS', context), 1000);
  assert.equal(vm.runInContext('ANALYST_MAX_STORAGE_BYTES', context), 512 * 1024);
  assert.deepEqual(JSON.parse(JSON.stringify(context.sanitiseAnalystState({
    analystVersion: 1,
    requirement: { decision: '# retain', deadline: '2026-12-31', stopCriteria: 'stop\nnow' },
    actions: [],
  }))), {
    analystVersion: 3,
    requirement: { decision: '# retain', deadline: '2026-12-31', stopCriteria: 'stop\nnow', updatedAt: null },
    actions: [],
    ach: { ratings: {}, diagnosticity: {}, hypothesisNotes: {}, assumptions: [], sensitivity: [] },
    caseHandling: null,
    caseHandlingNote: '',
    clusters: [],
    nextProbeTasks: [],
    nextProbeDismissals: [],
    clusterSuggestionDismissals: [],
    pivotLeadReviews: [],
  });
});

test('analyst sanitizers reject unknown fields, dispositions and grades', () => {
  const { context } = analystContext();
  assert.equal(context.sanitiseAnalystGrade({ sourceReliability: '<b>high</b>', secret: true }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(context.sanitiseAnalystGrade({ sourceReliability: 'high', secret: true }))),
    { sourceReliability: 'high', observationCredibility: null,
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

test('legacy identity assessments are discarded during analyst-state normalization', () => {
  const { context } = analystContext();
  const grade = context.sanitiseAnalystGrade({
    samePersonProbability: 'almost_certain',
    analyticalConfidence: 'high',
    gradedAt: '2026-12-18T00:00:00Z',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(grade)), {
    analyticalConfidence: 'high', sourceReliability: null, observationCredibility: null,
    gradedAt: '2026-12-18T00:00:00Z',
  });
  const ach = context.sanitiseAchState({
    ratings: { pin: { same_person: 'consistent', reused_handle: 'inconsistent' } },
    diagnosticity: {}, hypothesisNotes: { same_person: 'legacy note' }, assumptions: [], sensitivity: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ach.ratings)), { pin: { reused_handle: 'inconsistent' } });
  assert.deepEqual(JSON.parse(JSON.stringify(ach.hypothesisNotes)), {});
  assert.equal(vm.runInContext("ACH_HYPOTHESES.some(hypothesis => hypothesis.id === 'same_person')", context), false);
});

test('analyst state actions, grades, requirements and annotations preserve verdicts', () => {
  const pin = { localId: 'pin-1', name: 'Example', status: 'found', analystDisposition: 'unreviewed', analystGrade: null };
  const { context, storage } = analystContext({ pinnedItems: [pin] });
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
  const { context, storage } = analystContext({ pinnedItems: [pin] });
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
  assert.equal(context.loadAnalystState().analystVersion, 3);
});

test('analyst bundle roundtrip preserves workspace and remaps imported pin IDs', () => {
  const pin = {
    localId: 'pin-old', name: 'Example', status: 'found', url: 'https://example.test/alice',
    analystDisposition: 'confirmed',
    analystGrade: { sourceReliability: 'high', observationCredibility: null,
      analyticalConfidence: null, gradedAt: '2026-12-18T00:00:00Z' },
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
  context.analystState.clusters = [
    { id: 'one', label: 'Shared', createdAt: '2026-12-19T00:00:00Z' },
    { id: 'two', label: 'Shared', createdAt: '2026-12-19T00:00:00Z' },
  ];
  pin.analystCluster = { id: 'one', label: 'Shared' };
  pin.analystHandling = 'local_only';
  context.analystState.caseHandling = 'share_with_conditions';
  context.analystState.caseHandlingNote = 'Review first';
  context.analystState.nextProbeTasks = [{ id: 'task', sourceKey: 's', username: 'alice',
    label: 'Source @alice', status: 'unknown', createdAt: '2026-12-19T00:00:00Z' }];
  context.analystState.nextProbeDismissals = [{ key: 'alice|s2', sourceKey: 's2', username: 'alice',
    label: 'Other @alice', dismissedAt: '2026-12-19T00:00:00Z' }];
  context.analystState.clusterSuggestionDismissals = [{ key: 'dismissed', basis: 'shared_host',
    dismissedAt: '2026-12-19T00:00:00Z' }];
  const bundle = context.buildCaseBundle();
  assert.equal(Object.hasOwn(bundle, 'handlingNotice'), false);
  assert.equal(bundle.analyst.analystVersion, 3);
  assert.equal(bundle.analyst.requirement.decision, 'Identify account');
  assert.equal(bundle.pins[0].analystDisposition, 'confirmed');
  assert.equal(bundle.pins[0].analystGrade.sourceReliability, 'high');

  const parsed = context.parseCaseBundle(JSON.stringify(bundle));
  assert.equal(parsed.analyst.clusters.length, 2);
  assert.equal(parsed.analyst.nextProbeTasks.length, 1);
  assert.equal(parsed.analyst.nextProbeDismissals.length, 1);
  assert.equal(parsed.analyst.clusterSuggestionDismissals.length, 1);
  assert.equal(parsed.analyst.caseHandling, 'share_with_conditions');
  assert.equal(parsed.pins[0].analystHandling, 'local_only');
  assert.equal(parsed.pins[0].analystCluster.id, 'one');
  const merged = context.prepareSlice3Import({ analystVersion: 3, clusters: [
    { id: 'local', label: 'Shared', createdAt: '2026-12-19T00:00:00Z' },
  ] }, parsed.analyst);
  assert.equal(merged.clusters.filter(cluster => cluster.label === 'Shared').length, 3);
  assert.doesNotMatch(JSON.stringify(bundle), /"(?:score|total|rank|probability)"\s*:/i);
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
  assert.equal(legacy.analyst.analystVersion, 3);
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
    analystVersion: 2,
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
    analyticalConfidence: null,
    gradedAt: timestamp,
  });
  assert.equal(grade.sourceReliability, 'cannot_judge');
  assert.equal(context.sanitiseAnalystGrade(null), null);
  assert.equal(context.sanitiseAnalystGrade({
    sourceReliability: null, observationCredibility: null,
    analyticalConfidence: null, gradedAt: timestamp,
  }), null);
  assert.deepEqual(Object.keys(grade).sort(),
    ['analyticalConfidence', 'gradedAt', 'observationCredibility', 'sourceReliability']);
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
  assert.doesNotThrow(() => context.validateCaseBundle({ ...base, analyst: { analystVersion: 2 } }));
  assert.throws(() => context.validateCaseBundle({ ...base, analyst: { analystVersion: 99 } }),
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
  const orphanRatingAction = {
    id: 'orphan-rating', at: '2026-12-18T00:00:00Z', type: 'ach_rating_set',
    targetPinId: null, targetLabel: 'Expired source', reason: '',
    hypothesisId: 'reused_handle', before: null, after: 'inconsistent',
  };
  assert.equal(context.sanitiseAnalystAction(orphanRatingAction).targetPinId, null);
  const reload = context.sanitiseAnalystState({
    analystVersion: 2, requirement: null,
    actions: [orphanRatingAction], ach: { ratings: {}, diagnosticity: {}, hypothesisNotes: {},
      assumptions: [], sensitivity: [] },
  });
  assert.equal(reload.actions[0].targetPinId, null);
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
  assert.equal(await context.importCaseBundle({ size: 2, async text() { return '{}'; } }), true, context.lastWarning);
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
      analystVersion: 2,
      requirement: { decision: 'Assess safely', deadline: null, stopCriteria: 'stop', updatedAt: '2026-12-18T00:00:00Z' },
      actions: [{
        id: 'a', at: '2026-12-18T00:00:00Z', type: 'annotate', targetPinId: null,
        targetLabel: hostile, reason: hostile, field: null, prev: null, next: null, reverts: null,
      }],
      ach: { ratings: {}, diagnosticity: {}, hypothesisNotes: {},
        assumptions: [{ id: 'a', text: 'Assumption', basisPinIds: ['missing-basis-id'], status: 'untested', note: '' }],
        sensitivity: [{ id: 's', text: 'What if', targetPinId: 'missing-target-id', assumptionId: null,
          affectedHypothesisIds: [], outcome: 'unsure', note: '' }] },
    },
    pinnedItems: [{
      name: 'Source', url: null, status: 'unknown', analystDisposition: 'excluded',
      analystGrade: { sourceReliability: 'high', observationCredibility: 'possible',
        analyticalConfidence: 'low', gradedAt: '2026-12-18T00:00:00Z' },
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
  const start = script.indexOf('function exportMarkdown(');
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
  assert.match(exportedMarkdown, /Basis pins: unpinned evidence/);
  assert.match(exportedMarkdown, /Target pin: unpinned evidence/);
  assert.doesNotMatch(exportedMarkdown, /missing\\?-basis\\?-id|missing\\?-target\\?-id/);
  assert.match(exportedMarkdown, /## Handling/);
  assert.match(exportedMarkdown, /## Independence clusters/);
  assert.match(exportedMarkdown, /## Suggested next manual checks/);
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
  assert.match(script, /window\.confirm\('Delete all saved pins, captures and analyst grades, log, clusters, markings and tasks from this browser/);
  const analystFunctions = [
    'loadAnalystState', 'saveAnalystState', 'recordAnalystAction', 'setPinDisposition',
    'setPinGradeAxis', 'saveRequirement', 'annotatePin', 'revertAnalystAction',
    'buildCaseBundle', 'parseCaseBundle', 'importCaseBundle', 'exportCaseBundle',
  ].map(functionSlice).join('\n');
  assert.doesNotMatch(analystFunctions, /\bfetch\s*\(|XMLHttpRequest/);
});

test('ACH sanitizers enforce exact IDs, trimming and valid-after-invalid filtering', () => {
  const { context } = analystContext();
  const ratings = context.sanitiseAchRatings({
    ['x'.repeat(129)]: { reused_handle: 'consistent' },
    ['x'.repeat(128)]: { reused_handle: 'consistent', unknown: 'inconsistent' },
    constructor: { reused_handle: 'consistent' },
  });
  assert.equal(Object.hasOwn(ratings, 'x'.repeat(129)), false);
  assert.equal(ratings['x'.repeat(128)].reused_handle, 'consistent');
  assert.equal(Object.hasOwn(ratings, 'constructor'), false);
  const assumptions = Array(3).fill({ id: '', text: 'invalid' })
    .concat(Array(60).fill(null).map((_, i) => ({
      id: `a-${i}`, text: `  valid ${i}  `, basisPinIds: ['  pin  ', 'pin'],
      status: 'unknown', note: `  note ${i}  `,
    })));
  const ach = context.sanitiseAchState({ assumptions, sensitivity: [], ratings: {}, diagnosticity: {}, hypothesisNotes: {} });
  assert.equal(ach.assumptions.length, 50);
  assert.equal(ach.assumptions[0].text, 'valid 0');
  assert.deepEqual(ach.assumptions[0].basisPinIds, ['pin']);
  assert.equal(ach.assumptions[0].status, 'untested');
  assert.equal(context.sanitiseAchAssumption({ id: 'x'.repeat(129), text: 'no' }), null);
  assert.equal(context.sanitiseAchSensitivity({ id: 'x'.repeat(129), text: 'no' }), null);
});

test('ACH exact action payloads, summary, clear-at-cap and no verdict mutation', () => {
  const pin = { localId: 'pin-1', name: 'Source', username: 'alice', status: 'unknown', confidence: 0.2,
    reasonCodes: ['a'], evidence: { statusCode: 200 }, provenance: { method: 'manual' },
    analystDisposition: 'unreviewed', analystGrade: null };
  const snapshot = JSON.stringify(pin);
  const { context, storage } = analystContext({ pinnedItems: [pin] });
  assert.equal(context.setAchRating('pin-1', 'reused_handle', 'inconsistent'), true);
  assert.equal(context.setAchDiagnosticity('pin-1', 'high'), true);
  assert.equal(context.setAchHypothesisNote('reused_handle', '  Check | this\nline  '), true);
  const actions = context.analystState.actions;
  assert.deepEqual(Array.from(actions.slice(0, 3).map(action => action.type)),
    ['ach_rating_set', 'ach_diagnosticity_set', 'ach_hypothesis_note_set']);
  assert.equal(actions[0].before, null);
  assert.equal(actions[0].after, 'inconsistent');
  assert.equal(actions[0].targetLabel, 'Source @alice');
  assert.equal(actions[1].targetLabel, 'Source @alice');
  assert.equal(context.analystState.ach.hypothesisNotes.reused_handle, 'Check | this\nline');
  assert.equal(JSON.stringify(pin), snapshot);
  assert.equal(context.sanitiseAnalystAction({
    id: 'bad-diag', at: '2026-12-18T00:00:00Z', type: 'ach_diagnosticity_set',
    targetPinId: 'pin-1', before: null, after: 'unknown',
  }), null);
  const summary = context.achRatingsSummary(context.analystState.ach, ['pin-1']);
  const reusedHandle = summary.find(row => row.hypothesisId === 'reused_handle');
  assert.equal(reusedHandle.counts.inconsistent, 1);
  assert.equal(reusedHandle.counts.stronglyInconsistent, 0);
  assert.equal(reusedHandle.counts.neutralOrNotApplicable, 0);
  assert.equal(reusedHandle.counts.unrated, 0);
  assert.equal(context.revertAnalystAction(actions[2].id, ''), true);
  context.analystState.actions = Array.from({ length: 1000 }, (_, i) => context.sanitiseAnalystAction({
    id: `old-${i}`, at: `2026-12-18T00:${String(i % 60).padStart(2, '0')}:00Z`,
    type: 'annotate', targetPinId: null, targetLabel: '', reason: '', field: null,
    prev: null, next: null, reverts: null,
  })).filter(Boolean);
  context.analystBaselineState = JSON.stringify({
    requirement: context.analystState.requirement,
    ach: context.analystState.ach,
    caseHandling: null, caseHandlingNote: '', clusters: [], nextProbeTasks: [],
    nextProbeDismissals: [], clusterSuggestionDismissals: [], pivotLeadReviews: [],
  });
  const key = vm.runInContext('ANALYST_STORAGE_KEY', context);
  storage.set(key, JSON.stringify({
    analystVersion: 3,
    requirement: context.analystState.requirement,
    actions: context.analystState.actions,
    ach: context.analystState.ach,
  }));
  assert.equal(context.clearAchWorksheet(), true);
  assert.equal(context.analystState.actions.length, 1000);
  assert.deepEqual(context.analystState.ach, context.emptyAchState());
});

test('ACH migration preserves v1 requirement and actions', () => {
  const { context } = analystContext();
  const v1 = { analystVersion: 1,
    requirement: { decision: 'Assess', deadline: null, stopCriteria: '', updatedAt: null },
    actions: [{ id: 'a', at: '2026-12-18T00:00:00Z', type: 'annotate', reason: 'note' }] };
  const migrated = context.sanitiseAnalystState(v1);
  assert.equal(migrated.analystVersion, 3);
  assert.deepEqual(migrated.requirement, context.sanitiseAnalystRequirement(v1.requirement));
  assert.deepEqual(migrated.actions[0], context.sanitiseAnalystAction(v1.actions[0]));
  assert.deepEqual(migrated.ach, context.emptyAchState());
});

test('cross-tab ACH edits refuse a stale save without overwriting either state', () => {
  const { context, storage } = analystContext();
  context.loadAnalystState();
  const key = vm.runInContext('ANALYST_STORAGE_KEY', context);
  const remote = context.sanitiseAnalystState(null);
  remote.ach.ratings.remote = { reused_handle: 'consistent' };
  const remoteText = JSON.stringify(remote);
  storage.set(key, remoteText);
  context.analystState.ach.ratings.local = { reused_handle: 'inconsistent' };
  const localText = JSON.stringify(context.analystState);
  assert.equal(context.saveAnalystState(), false);
  assert.equal(storage.get(key), remoteText);
  assert.equal(JSON.stringify(context.analystState), localText);
});

test('clear uses an unrevertible omitted snapshot when the full snapshot cannot be saved', () => {
  const { context } = analystContext();
  context.loadAnalystState();
  assert.equal(context.setAchHypothesisNote('reused_handle', 'Working note'), true);
  const save = context.saveAnalystState;
  context.saveAnalystState = () => {
    const last = context.analystState.actions.at(-1);
    return last?.type === 'ach_cleared' && !last.beforeOmitted ? false : save();
  };
  assert.equal(context.clearAchWorksheet(), true);
  assert.deepEqual(context.analystState.ach, context.emptyAchState());
  const action = context.analystState.actions.at(-1);
  assert.equal(action.before, null);
  assert.equal(action.beforeOmitted, true);
  assert.equal(context.canRevertAnalystAction(action.id), false);
});

test('worksheet preserves open state and displays verdict labels', () => {
  const section = { open: true };
  const container = { innerHTML: '' };
  const { context } = analystContext({
    pinnedItems: [{ localId: 'pin', name: 'Source', status: 'not_found' },
      { localId: 'other', name: 'Other', status: 'custom' }],
    $: id => id === 'npAchWorksheet' ? container : section,
    STATUS_LABEL: { not_found: 'NOT FOUND' },
    escHtml: value => String(value),
    achSummaryHtml: () => '',
    bindAchWorksheetEvents() {},
  });
  vm.runInContext(functionSlice('renderAchWorksheet'), context);
  context.renderAchWorksheet();
  assert.equal(section.open, true);
  assert.match(container.innerHTML, /Source \[NOT FOUND\]/);
  assert.match(container.innerHTML, /Other \[CUSTOM\]/);
});

test('bundle import only deduplicates matching evidence identities', async () => {
  const existing = { localId: 'local', name: 'Source', username: 'alice',
    url: 'https://example.test/profile', analystDisposition: 'confirmed', analystGrade: { sourceReliability: 'high' } };
  const imported = [
    { localId: 'same', name: 'Source', username: 'alice', url: existing.url },
    { localId: 'different-user', name: 'Source', username: 'bob', url: existing.url },
    { localId: 'different-source', name: 'Other', username: 'alice', url: existing.url },
    { localId: 'empty-user', name: 'Source', username: '', url: existing.url },
  ];
  const context = importContext({ pins: imported, captures: [],
    analyst: { analystVersion: 2, requirement: null, actions: [], ach: null } });
  context.pinnedItems.push(existing);
  assert.equal(await context.importCaseBundle({ size: 2, async text() { return '{}'; } }), true);
  assert.deepEqual(Array.from(context.pinnedItems.map(pin => pin.localId)), ['local', 'different-user', 'different-source']);
  assert.equal(context.pinnedItems[0], existing);
  assert.equal(existing.analystDisposition, 'confirmed');
  assert.equal(existing.analystGrade.sourceReliability, 'high');
});

test('atomic ACH merge abort leaves local state byte-identical over the assumption cap', () => {
  const { context } = analystContext();
  context.analystState.ach = context.emptyAchState();
  for (let i = 0; i < 50; i++) {
    context.analystState.ach.assumptions.push({
      id: `local-${i}`, text: `Local ${i}`, basisPinIds: [],
      status: 'untested', note: '',
    });
  }
  const before = JSON.stringify(context.analystState);
  const imported = context.emptyAchState();
  imported.assumptions = [{ id: 'imported-over-limit', text: 'Imported',
    basisPinIds: [], status: 'untested', note: '' }];
  const merged = context.mergeAchStates(context.analystState.ach, imported);
  assert.equal(context.achWithinStructuralCaps(merged.ach), false);
  assert.equal(JSON.stringify(context.analystState), before);
});

test('ACH union pin cap is 200 and overlong mutation inputs are refused', () => {
  const { context } = analystContext();
  context.analystState.ach = context.emptyAchState();
  const ach = context.emptyAchState();
  for (let i = 0; i < 100; i++) ach.ratings[`rating-${i}`] = { reused_handle: 'consistent' };
  for (let i = 0; i < 100; i++) ach.diagnosticity[`diagnosticity-${i}`] = 'high';
  assert.equal(context.achWithinStructuralCaps(ach), true);
  ach.diagnosticity['diagnosticity-100'] = 'low';
  assert.equal(context.achWithinStructuralCaps(ach), false);
  assert.equal(context.setAchHypothesisNote('reused_handle', 'x'.repeat(2001)), false);
  assert.equal(context.addAchAssumption({ text: 'x'.repeat(1001), basisPinIds: [] }), null);
  assert.equal(context.addAchSensitivity({
    text: 'x'.repeat(1001), targetPinId: null, assumptionId: null,
    affectedHypothesisIds: [], outcome: 'unsure', note: '',
  }), null);
  assert.equal(context.setAchRating('x'.repeat(129), 'reused_handle', 'consistent'), false);
});

test('full-log clear refuses stale-tab overwrite and clear blocks earlier ACH undo', () => {
  const { context, storage } = analystContext();
  context.analystState = context.sanitiseAnalystState({
    analystVersion: 2,
    requirement: null,
    actions: Array.from({ length: 1000 }, (_, i) => ({
      id: `action-${i}`, at: `2026-12-18T00:${String(i % 60).padStart(2, '0')}:00Z`,
      type: 'annotate', targetPinId: null, targetLabel: '', reason: '', field: null,
      prev: null, next: null, reverts: null,
    })),
    ach: context.emptyAchState(),
  });
  context.analystBaselineState = JSON.stringify({ requirement: null, ach: context.emptyAchState() });
  storage.set(vm.runInContext('ANALYST_STORAGE_KEY', context), JSON.stringify({
    analystVersion: 2,
    requirement: null,
    actions: [],
    ach: { ratings: { 'remote-pin': { reused_handle: 'consistent' } },
      diagnosticity: {}, hypothesisNotes: {}, assumptions: [], sensitivity: [] },
  }));
  context.analystState.ach = { ratings: { 'local-pin': { reused_handle: 'inconsistent' } },
    diagnosticity: {}, hypothesisNotes: {}, assumptions: [], sensitivity: [] };
  assert.equal(context.clearAchWorksheet(), false);
  assert.equal(context.analystState.ach.ratings['local-pin'].reused_handle, 'inconsistent');

  const rating = context.sanitiseAnalystAction({
    id: 'rating-1', at: '2026-12-18T00:00:00Z', type: 'ach_rating_set',
    targetPinId: 'pin-1', targetLabel: 'Source', reason: '', hypothesisId: 'reused_handle',
    before: null, after: 'inconsistent',
  });
  const clear = context.sanitiseAnalystAction({
    id: 'clear-1', at: '2026-12-18T00:00:01Z', type: 'ach_cleared',
    before: { ratings: { 'pin-1': { reused_handle: 'inconsistent' } },
      diagnosticity: {}, hypothesisNotes: {}, assumptions: [], sensitivity: [] },
  });
  context.analystState.actions = [rating, clear];
  context.analystState.ach = context.emptyAchState();
  assert.equal(context.canRevertAnalystAction('rating-1'), false);
  assert.equal(context.canRevertAnalystAction('clear-1'), true);
});

test('ACH first import and re-import preserve linked pin entries idempotently', async () => {
  const bundle = {
    bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 2,
    caseId: 'case', title: 'Case', notesText: '', generatedAt: '2026-12-18T00:00:00Z',
    pins: [{ localId: 'old-pin', name: 'Source', url: 'https://example.test/source', status: 'found',
      evidence: null, provenance: null }],
    captures: [],
    analyst: { analystVersion: 2, requirement: null, actions: [
      { id: 'rating-action', at: '2026-12-18T00:00:00Z', type: 'ach_rating_set',
        targetPinId: 'old-pin', targetLabel: 'Source', reason: '', hypothesisId: 'reused_handle',
        before: null, after: 'inconsistent' },
      { id: 'clear-action', at: '2026-12-18T00:00:01Z', type: 'ach_cleared',
        targetPinId: null, targetLabel: '', reason: '', before: {
          ratings: { 'old-pin': { reused_handle: 'inconsistent' } },
          diagnosticity: { 'old-pin': 'high' },
          hypothesisNotes: { reused_handle: 'Before clear' },
          assumptions: [{ id: 'assumption-1', text: 'UTC', basisPinIds: ['old-pin'], status: 'untested', note: '' }],
          sensitivity: [{ id: 'sensitivity-1', text: 'Wrong pin', targetPinId: 'old-pin',
            assumptionId: 'assumption-1', affectedHypothesisIds: ['reused_handle'], outcome: 'would_change', note: '' }],
        }, beforeOmitted: false },
       { id: 'remove-action', at: '2026-12-18T00:00:02Z', type: 'ach_assumption_removed',
         targetPinId: null, targetLabel: '', reason: '', assumptionId: 'assumption-1',
         before: { id: 'assumption-1', text: 'UTC', basisPinIds: ['old-pin'], status: 'untested', note: '' },
         unlinkedSensitivityIds: ['sensitivity-1'] },
    ], ach: {
      ratings: { 'old-pin': { reused_handle: 'inconsistent' } },
      diagnosticity: { 'old-pin': 'high' },
      hypothesisNotes: { reused_handle: 'First import' },
      assumptions: [{ id: 'assumption-1', text: 'UTC', basisPinIds: ['old-pin'], status: 'untested', note: '' }],
      sensitivity: [{ id: 'sensitivity-1', text: 'Wrong pin', targetPinId: 'old-pin',
        assumptionId: 'assumption-1', affectedHypothesisIds: ['reused_handle'], outcome: 'would_change', note: '' }],
    } },
  };
  const nodes = {
    npTitle: { value: '' },
    npEditor: { textContent: '', innerText: '', append() {} },
  };
  const { context } = analystContext({
    pinnedItems: [], captures: {},
    $: id => nodes[id] || null,
  });
  context.window = { confirm: () => true };
  context.document = {
    createElement() { return {}; },
    createTextNode(value) { return { textContent: value }; },
  };
  context.pinStore = { async putPin() { return true; }, async putCapture() { return true; } };
  context.saveCaseNotes = () => true;
  context.updateNotepad = () => {};
  context.showCaseWarning = message => { context.lastWarning = message; };
  vm.runInContext([
    'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime', 'caseExportFilename',
    'exportEvidence', 'exportProfile', 'exportProvenance', 'exportResult',
    'exportMetadata', 'isIsoTimestamp', 'exportCapture', 'ensureCurrentCaseId',
  ].map(functionSlice).join('\n'), context);
  vm.runInContext([
    'validateCaseBundle', 'parseCaseBundle', 'remapAchReferences',
    'mergeAchStates', 'achWithinStructuralCaps', 'importCaseBundle',
  ].map(functionSlice).join('\n'), context);
  const firstText = JSON.stringify(bundle);
  assert.equal(await context.importCaseBundle({
    size: firstText.length,
    async text() { return firstText; },
  }), true);
  const newPinId = context.pinnedItems[0].localId;
  assert.equal(context.analystState.ach.ratings[newPinId].reused_handle, 'inconsistent');
  assert.equal(context.analystState.ach.diagnosticity[newPinId], 'high');
  assert.equal(context.analystState.ach.assumptions[0].basisPinIds[0], newPinId);
  assert.equal(context.analystState.ach.sensitivity[0].targetPinId, newPinId);
  const ratingAction = context.analystState.actions.find(action => action.id === 'rating-action');
  const clearAction = context.analystState.actions.find(action => action.id === 'clear-action');
  assert.equal(ratingAction.targetPinId, newPinId);
  assert.equal(clearAction.before.ratings[newPinId].reused_handle, 'inconsistent');
  assert.equal(clearAction.before.assumptions[0].basisPinIds[0], newPinId);
  assert.equal(clearAction.before.sensitivity[0].targetPinId, newPinId);
  const countAfterFirst = context.analystState.ach.assumptions.length;
  const secondText = JSON.stringify(bundle);
  assert.equal(await context.importCaseBundle({
    size: secondText.length,
    async text() { return secondText; },
  }), true);
  assert.equal(context.analystState.ach.assumptions.length, countAfterFirst);
  assert.equal(context.analystState.ach.ratings[newPinId].reused_handle, 'inconsistent');
  const removeAction = context.analystState.actions.find(action => action.id === 'remove-action');
  assert.deepEqual(Array.from(removeAction.unlinkedSensitivityIds), ['sensitivity-1']);
  context.analystState.ach.assumptions = [];
  context.analystState.ach.sensitivity.forEach(item => { item.assumptionId = null; });
  assert.equal(context.canRevertAnalystAction('remove-action'), true);
  assert.equal(context.revertAnalystAction('remove-action', 'restore import links'), true);
  assert.equal(context.analystState.ach.assumptions[0].id, 'assumption-1');
  assert.equal(context.analystState.ach.sensitivity[0].assumptionId, 'assumption-1');
});

test('ACH Markdown escapes notes and never reports rankings or scores', () => {
  assert.ok(script.includes('replace(/\\\\/g'));
  assert.match(script, /## Analysis of competing hypotheses/);
  assert.match(script, /This worksheet contains analyst-entered working notes/);
  const achStart = script.indexOf('## Analysis of competing hypotheses');
  const achEnd = script.indexOf('if (exportPins.length)', achStart);
  assert.doesNotMatch(script.slice(achStart, achEnd), /leading|most likely|%/i);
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

test('slice-3 sanitizers migrate v1/v2, allowlist state, and cap handling and cluster data', () => {
  const { context } = analystContext();
  const clean = context.sanitiseAnalystState({
    analystVersion: 2,
    requirement: { decision: 'retain' },
    ach: { ratings: { pin: { reused_handle: 'consistent' } } },
    caseHandling: 'share_with_conditions',
    caseHandlingNote: 'c'.repeat(600),
    clusters: [
      { id: 'group', label: '<b>Origin</b>', createdAt: '2026-12-19T00:00:00Z', note: 'n'.repeat(600), injected: true },
      { id: 'group', label: 'Duplicate', createdAt: '2026-12-19T00:00:00Z' },
    ],
    unknown: true,
  });
  assert.equal(clean.analystVersion, 3);
  assert.equal(clean.ach.ratings.pin.reused_handle, 'consistent');
  assert.equal(clean.caseHandlingNote.length, 500);
  assert.equal(clean.clusters.length, 1);
  assert.equal(clean.clusters[0].note.length, 500);
  assert.equal(Object.hasOwn(clean, 'unknown'), false);
  assert.equal(context.sanitiseAnalystHandling('private'), null);
  assert.deepEqual(JSON.parse(JSON.stringify(context.sanitiseHandlingPair({
    code: 'shareable', note: 'discard this',
  }))), { code: 'shareable', note: '' });
  assert.equal(context.sanitiseAnalystClusterRef({ id: '__proto__', label: 'Bad' }), null);
  assert.equal(context.sanitiseAnalystClusterRef({ id: 'safe', label: '' }), null);
  assert.equal(context.sanitiseAnalystState({
    analystVersion: 1, requirement: null, actions: [],
  }).clusters.length, 0);
});

test('slice-3 task and dismissal actions are username-scoped and latest-only revertible', () => {
  const { context } = analystContext();
  context.analystState = context.emptyAnalystState();
  context.lastScannedTarget = 'Target';
  context.$ = () => ({ value: 'Target' });
  context.saveAnalystState = () => true;
  context.showCaseWarning = message => { context.lastWarning = message; };
  const candidate = { name: 'Manual source', sourceId: 'manual-source',
    category: 'social', status: 'unknown', url: 'https://manual.example/',
    confidence: 0.4, reasonCodes: ['unchanged'], evidence: { detail: 'unchanged' } };
  const originalCandidate = JSON.stringify(candidate);
  assert.equal(context.taskNextProbe(candidate), true);
  assert.equal(context.pinnedItems.length, 0);
  assert.equal(context.analystState.nextProbeTasks.length, 1);
  assert.equal(context.analystState.actions[0].type, 'next_probe_task');
  const task = context.analystState.nextProbeTasks[0];
  const getCandidates = state => context.computeNextProbeRecommendations({
    results: [candidate], username: 'Target', pins: [], analystState: state,
  });
  assert.equal(getCandidates(context.analystState).totalCandidates, 0);
  assert.equal(context.setNextProbeTaskDone(task.id, true), true);
  assert.equal(getCandidates(context.analystState).totalCandidates, 1);
  assert.equal(context.setNextProbeTaskDone(task.id, false), true);
  assert.equal(context.canRevertAnalystAction(context.analystState.actions[0].id), false);

  context.analystState.nextProbeTasks = [];
  assert.equal(context.dismissNextProbe(candidate, ''), false);
  assert.equal(context.analystState.actions.length, 3);
  assert.equal(context.dismissNextProbe(candidate, 'not useful now'), true);
  const dismissal = context.analystState.nextProbeDismissals[0];
  assert.equal(getCandidates(context.analystState).totalCandidates, 0);
  assert.equal(context.restoreNextProbeDismissal(dismissal.key), true);
  assert.equal(getCandidates(context.analystState).totalCandidates, 1);
  const restoreAction = context.analystState.actions.at(-1);
  assert.equal(context.canRevertAnalystAction(restoreAction.id), true);
  assert.ok(context.revertAnalystAction(restoreAction.id));
  assert.equal(getCandidates(context.analystState).totalCandidates, 0);
  assert.equal(context.canRevertAnalystAction(restoreAction.id), false);
  assert.equal(JSON.stringify(candidate), originalCandidate);
});

test('slice-3 cluster imports remap colliding IDs and refuse list-cap overflow', () => {
  const { context } = analystContext();
  const existing = {
    analystVersion: 3, clusters: [{ id: 'cluster-a', label: 'Local',
      createdAt: '2026-12-19T00:00:00Z' }],
  };
  const imported = {
    analystVersion: 3, clusters: [
      { id: 'cluster-a', label: 'Imported', createdAt: '2026-12-19T00:01:00Z' },
      { id: 'cluster-b', label: 'Local', createdAt: '2026-12-19T00:02:00Z' },
    ],
  };
  const merged = context.prepareSlice3Import(existing, imported);
  assert.notEqual(merged.clusterIdMap.get('cluster-a'), 'cluster-a');
  assert.equal(merged.clusterIdMap.get('cluster-b'), 'cluster-b');
  assert.equal(merged.clusters.length, 3);
  assert.throws(() => context.prepareSlice3Import({
    analystVersion: 3, clusters: Array.from({ length: 100 }, (_, index) => ({
      id: `c${index}`, label: `Cluster ${index}`, createdAt: '2026-12-19T00:00:00Z',
    })),
  }, { analystVersion: 3, clusters: [{
    id: 'new', label: 'Over cap', createdAt: '2026-12-19T00:00:00Z',
  }] }), /list limit/);
});

test('slice-3 imports refuse over-cap merged tasks and dismissals without mutating input', () => {
  const { context } = analystContext();
  const at = '2026-12-19T00:00:00Z';
  const tasks = Array.from({ length: 200 }, (_, i) => ({
    id: `t${i}`, sourceKey: `s${i}`, username: 'user', label: `Source ${i}`,
    status: 'unknown', createdAt: at,
  }));
  const dismissals = Array.from({ length: 200 }, (_, i) => ({
    key: `user|s${i}`, sourceKey: `s${i}`, username: 'user',
    label: `Source ${i}`, dismissedAt: at,
  }));
  const suggestions = Array.from({ length: 200 }, (_, i) => ({
    key: `suggestion-${i}`, basis: 'shared_host', dismissedAt: at,
  }));
  for (const [field, values, extra] of [
    ['nextProbeTasks', tasks, { ...tasks[0], id: 'extra', sourceKey: 'extra' }],
    ['nextProbeDismissals', dismissals, { ...dismissals[0], key: 'user|extra', sourceKey: 'extra' }],
    ['clusterSuggestionDismissals', suggestions, { ...suggestions[0], key: 'extra' }],
  ]) {
    const existing = { analystVersion: 3, [field]: values };
    const incoming = { analystVersion: 3, [field]: [extra] };
    const before = JSON.stringify([existing, incoming]);
    assert.throws(() => context.prepareSlice3Import(existing, incoming), /list limit/);
    assert.equal(JSON.stringify([existing, incoming]), before);
  }
});

test('slice-3 whole-state baseline refuses stale handling writes without overwriting stored markings', () => {
  const { context, storage } = analystContext();
  const baseline = context.emptyAnalystState();
  const key = vm.runInContext('ANALYST_STORAGE_KEY', context);
  context.showCaseWarning = message => { context.lastWarning = message; };
  context.analystState = baseline;
  context.analystBaselineState = context.analystStateBaseline(baseline);
  storage.set(key, JSON.stringify({
    ...baseline, caseHandling: 'local_only', caseHandlingNote: '',
  }));
  context.analystState = { ...baseline, caseHandling: 'shareable' };
  assert.equal(context.saveAnalystState(), false);
  assert.equal(JSON.parse(storage.get(key)).caseHandling, 'local_only');
  assert.match(context.lastWarning, /changed in another tab.*markings/i);
});

test('slice-3 handling distinguishes unmarked, enforces checkpoints, and keeps case markings restrictive', () => {
  const { context } = analystContext();
  context.analystState = context.emptyAnalystState();
  context.saveAnalystState = () => true;
  const pin = { localId: 'pin', name: 'Source', status: 'unknown' };
  const verdict = JSON.stringify({ status: pin.status, confidence: pin.confidence, reasonCodes: pin.reasonCodes });
  context.pinnedItems = [pin];
  assert.equal(context.setPinHandling(pin, 'share_with_conditions', 'review first', ''), false);
  assert.equal(pin.analystHandling, undefined);
  assert.equal(context.setPinHandling(pin, 'share_with_conditions', 'review first', 'case reason'), true);
  assert.equal(context.analystState.caseHandling, null);
  assert.equal(context.effectiveHandlingCode(pin, context.analystState), 'share_with_conditions');
  assert.equal(context.planHandlingExport([pin], context.analystState).requiresCheckpoint, true);
  assert.equal(context.setCaseHandling('local_only', '', 'keep private'), true);
  const plan = context.planHandlingExport([pin], context.analystState);
  assert.equal(context.effectiveHandlingCode(pin, context.analystState), 'local_only');
  assert.equal(plan.redactionAvailable, false);
  assert.equal(context.planHandlingExport([{ name: 'Unmarked' }], context.emptyAnalystState()).unmarkedCount, 1);
  context.buildRedactedExport([pin], {}, context.analystState);
  assert.equal(JSON.stringify({ status: pin.status, confidence: pin.confidence, reasonCodes: pin.reasonCodes }), verdict);
});

test('handling checkpoint opens only for a pending export and remains closed after cancellation', () => {
  const { context } = analystContext();
  const cancel = { addEventListener(_type, handler) { this.handler = handler; } };
  const checkpoint = {
    dataset: {}, innerHTML: '',
    querySelector: () => cancel,
    querySelectorAll: () => [],
  };
  context.$ = id => id === 'npExportCheckpoint' ? checkpoint : null;
  context.escHtml = value => String(value);
  context.pinnedItems = [{ localId: 'private', analystHandling: 'local_only' }];
  context.analystState = context.emptyAnalystState();
  vm.runInContext(functionSlice('renderHandling'), context);
  vm.runInContext(functionSlice('exportCaseBundle'), context);
  context.renderHandling();
  assert.equal(checkpoint.innerHTML, '');
  assert.equal(context.exportCaseBundle(), null);
  assert.equal(checkpoint.dataset.exportKind, 'bundle');
  assert.match(checkpoint.innerHTML, /Before you export: sharing rules \(handling checkpoint\)/);
  cancel.handler();
  context.renderHandling();
  assert.equal(checkpoint.dataset.exportKind, undefined);
  assert.equal(checkpoint.innerHTML, '');
});

test('redacted Markdown includes safe handling, clusters and recommendation reasons', () => {
  let output = '';
  const { context } = analystContext({
    pinnedItems: [
      { localId: 'private', name: 'Secret pin', sourceId: 'private', status: 'found', analystHandling: 'local_only' },
      { localId: 'public', name: 'Public', status: 'found', analystCluster: { id: 'cluster', label: '<script>origin</script>' } },
    ],
    analystState: { analystVersion: 3, clusters: [{
      id: 'cluster', label: '<script>origin</script>', createdAt: '2026-12-19T00:00:00Z',
    }] },
    results: [{ name: '<script>candidate</script>', sourceId: 'candidate', category: 'forum', status: 'unknown' }],
    manualResults: [], lastScannedTarget: 'alice',
    $: id => id === 'npTitle' ? { value: 'Case' } : { innerText: '' },
    URL: { createObjectURL: blob => { output = blob.parts.join(''); return 'blob:fixture'; }, revokeObjectURL() {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    document: { createElement: () => ({ click() {} }) },
    safeFilenameSlug: () => 'case', mdUrl: () => '[url withheld]',
  });
  const start = script.indexOf('function markdownText(');
  const end = script.indexOf('\nfunction exportAllImages(', start);
  vm.runInContext(script.slice(start, end), context);
  context.analystState = context.sanitiseAnalystState(context.analystState);
  context.saveAnalystState = () => true;
  context.exportMarkdown('redacted');
  assert.match(output, /## Handling/);
  assert.match(output, /redacted; 1 local\\?-only pin/);
  assert.match(output, /## Independence clusters/);
  assert.match(output, /&lt;script&gt;origin&lt;\/script&gt;/);
  assert.match(output, /&lt;script&gt;candidate&lt;\/script&gt;/);
  assert.match(output, /Automatic check could not decide/);
  assert.doesNotMatch(output, /Secret pin|<script>/i);
  assert.doesNotMatch(output, /\b(?:score|total|rank|probability)\s*:/i);
});

test('next-probe candidates are status-aware, deduplicated and ranked without exposing points', () => {
  const { context } = analystContext();
  const pins = [
    { localId: 'confirmed', name: 'Source A', category: 'social', status: 'found', analystDisposition: 'confirmed' },
    { localId: 'graded', name: 'Source B', category: 'forum', status: 'found',
      analystGrade: { sourceReliability: 'high' } },
    { localId: 'rated', name: 'Source C', category: 'video', status: 'found' },
  ];
  const input = {
    username: 'Target',
    results: [
      { name: 'Social next', sourceId: 'social-next', category: 'social', status: 'unknown', url: 'https://social.example/u' },
      { name: 'Forum next', sourceId: 'forum-next', category: 'forum', status: 'blocked' },
      { name: 'Open category', sourceId: 'new-next', category: 'new', status: 'unknown' },
      { name: 'Decided', sourceId: 'decided', category: 'new', status: 'not_found' },
      { name: 'Manual duplicate', sourceId: 'manual-id', category: 'new', status: 'blocked' },
    ],
    manualResults: [{ name: 'Manual duplicate', sourceId: 'manual-id', category: 'new', status: 'unknown' }],
    pins,
    analystState: { analystVersion: 2, ach: { ratings: { rated: { reused_handle: 'consistent' } } } },
  };
  const result = JSON.parse(JSON.stringify(context.computeNextProbeRecommendations(input)));
  assert.equal(result.totalCandidates, 4);
  assert.deepEqual(result.recommendations.map(item => item.sourceKey),
    ['social-next', 'manual-id', 'new-next', 'forum-next']);
  const newCategory = result.recommendations.find(item => item.sourceKey === 'new-next');
  assert.deepEqual(newCategory.reasons, [
    'Automatic check could not decide (unknown). A manual check may resolve it.',
    "No confirmed or found pin yet in category 'new'; this would open a new category.",
    "Open hypotheses have no rated evidence in category 'new' yet; a result here could help discriminate between them.",
  ]);
  assert.match(result.recommendations.find(item => item.sourceKey === 'social-next').reasons[1], /already has confirmed pin/);
  assert.match(result.recommendations.find(item => item.sourceKey === 'manual-id').reasons[0], /unknown/);
  assert.ok(result.recommendations.find(item => item.sourceKey === 'manual-id').reasons
    .includes('Also listed with status blocked.'));
  assert.match(result.recommendations.find(item => item.sourceKey === 'forum-next').reasons[0], /blocked/);
  assert.equal(result.recommendations.every(item => !Object.hasOwn(item, 'points')
    && !Object.hasOwn(item, 'score')), true);
  assert.equal(context.computeNextProbeRecommendations({ username: '', results: input.results }).totalCandidates, 0);
  const manual = context.computeNextProbeRecommendations({ username: 'Target', results: [
    { name: 'Manual source', sourceId: 'manual-source', category: 'new', status: 'manual' },
  ] });
  assert.equal(manual.totalCandidates, 1);
  assert.match(manual.recommendations[0].reasons[0], /not checked/);
  const pinned = context.computeNextProbeRecommendations({ ...input,
    pins: [...pins, { name: 'Pinned', sourceId: 'new-next', category: 'new' }] });
  assert.equal(pinned.totalCandidates, 3);
  const dismissed = context.computeNextProbeRecommendations({ ...input,
    analystState: { analystVersion: 3, nextProbeDismissals: [{
      key: 'other|new-next', sourceKey: 'new-next', username: 'other',
      label: 'Open category @other', reason: 'skip', dismissedAt: '2026-12-19T00:00:00Z', restoredAt: null,
    }] } });
  assert.equal(dismissed.totalCandidates, 4);
  const active = context.computeNextProbeRecommendations({ ...input,
    analystState: { analystVersion: 3, nextProbeDismissals: [{
      key: 'target|new-next', sourceKey: 'new-next', username: 'target',
      label: 'Open category @target', reason: 'skip', dismissedAt: '2026-12-19T00:00:00Z', restoredAt: null,
    }] } });
  assert.equal(active.totalCandidates, 3);
});

test('cluster summary and origin suggestions are derived without assigning identity', () => {
  const { context } = analystContext({ linkedAccountsFor: () => [] });
  const pins = [
    { localId: 'p1', name: 'One', category: 'social', status: 'found', analystDisposition: 'confirmed',
      url: 'https://same.example/a', analystCluster: { id: 'c1', label: 'Origin' } },
    { localId: 'p2', name: 'Two', category: 'forum', status: 'found', analystDisposition: 'confirmed',
      url: 'https://same.example/b' },
    { localId: 'p3', name: 'Three', category: 'video', status: 'found', analystDisposition: 'confirmed',
      url: 'https://other.example/c' },
  ];
  const summary = JSON.parse(JSON.stringify(context.computeClusterSummary(pins, [
    { id: 'c1', label: 'Origin', createdAt: '2026-12-19T00:00:00Z' },
  ])));
  assert.equal(summary.distinctClusterCount, 1);
  assert.equal(summary.clusteredPinCount, 1);
  assert.equal(summary.unclusteredPinCount, 2);
  assert.equal(summary.unclusteredConfirmed, true);
  assert.equal(summary.singleClusterCorroboration, false);
  const suggestions = JSON.parse(JSON.stringify(context.computeClusterSuggestions(pins, { analystVersion: 3 })));
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].basis, 'shared_host');
  assert.equal(suggestions[0].pinIds.length, 2);
  assert.equal(suggestions[0].mergesClusters, false);
});

test('cluster suggestions scope account IDs by source and support exact profile and linked accounts', () => {
  const { context } = analystContext({
    linkedAccountsFor: links => links.includes('linked') ? [{ site: 'Other', username: 'target' }] : [],
  });
  const a = { localId: 'a', name: 'Source', sourceId: 'source', profile: { accountId: 'private-id', links: ['linked', 'https://other.example/target'] } };
  const b = { localId: 'b', name: 'Other', sourceId: 'other', username: 'target',
    url: 'https://other.example/target', profile: { accountId: 'private-id' } };
  let suggestions = context.computeClusterSuggestions([a, b], context.emptyAnalystState());
  assert.equal(suggestions.some(item => item.basis === 'shared_account_id'), false);
  assert.equal(suggestions.some(item => item.basis === 'linked_account'), true);
  assert.equal(suggestions.some(item => item.basis === 'profile_link'), true);
  a.profile.links = ['https://other.example/'];
  suggestions = context.computeClusterSuggestions([a, b], context.emptyAnalystState());
  assert.equal(suggestions.some(item => item.basis === 'profile_link'), false);
  b.sourceId = 'source';
  suggestions = context.computeClusterSuggestions([a, b], context.emptyAnalystState());
  const shared = suggestions.find(item => item.basis === 'shared_account_id');
  assert.equal(shared, undefined);
});

test('cluster confirmation, editing, dismissals and failed saves preserve pin verdicts', () => {
  const { context } = analystContext({ linkedAccountsFor: () => [] });
  context.analystState = context.emptyAnalystState();
  context.saveAnalystState = () => true;
  const pins = ['a', 'b', 'c'].map(localId => ({
    localId, name: localId, status: 'found', confidence: 0.7,
    reasonCodes: ['kept'], analystDisposition: 'confirmed', url: `https://same.example/${localId}`,
  }));
  context.pinnedItems = pins;
  const verdicts = JSON.stringify(pins.map(({ status, confidence, reasonCodes }) => ({ status, confidence, reasonCodes })));
  const first = context.createCluster('Same name');
  const second = context.createCluster('Same name');
  assert.notEqual(first.id, second.id);
  assert.equal(context.assignPinCluster(pins[0], first.id), true);
  assert.equal(context.renameCluster(first.id, 'Renamed'), true);
  assert.equal(pins[0].analystCluster.label, 'Renamed');
  assert.equal(context.assignPinCluster(pins[0], null), true);
  const suggestion = context.computeClusterSuggestions(pins, context.analystState)[0];
  assert.equal(context.dismissClusterSuggestion(suggestion, 'later'), true);
  assert.equal(context.computeClusterSuggestions(pins, context.analystState).length, 0);
  assert.equal(context.restoreClusterSuggestionDismissal(suggestion.key), true);
  assert.equal(context.confirmClusterSuggestion(suggestion, first.id), true);
  assert.equal(context.analystState.actions.filter(action => action.type === 'cluster_assign' && action.reason.startsWith('Confirmed suggestion:')).length, 3);
  let summary = context.computeClusterSummary(pins, context.analystState.clusters);
  assert.equal(summary.singleClusterCorroboration, true);
  context.assignPinCluster(pins[2], second.id);
  summary = context.computeClusterSummary(pins, context.analystState.clusters);
  assert.equal(summary.singleClusterCorroboration, false);
  assert.equal(JSON.stringify(pins.map(({ status, confidence, reasonCodes }) => ({ status, confidence, reasonCodes }))), verdicts);
  const before = JSON.stringify({ state: context.analystState, pins });
  const record = context.recordAnalystAction;
  let assignments = 0;
  context.recordAnalystAction = (...args) => {
    if (args[0].type === 'cluster_assign' && ++assignments === 2) return null;
    return record(...args);
  };
  assert.equal(context.confirmClusterSuggestion(suggestion, 'New cluster'), false);
  assert.equal(JSON.stringify({ state: context.analystState, pins }), before);
  context.recordAnalystAction = record;
  context.saveAnalystState = () => false;
  assert.equal(context.confirmClusterSuggestion(suggestion, 'New cluster'), false);
  assert.equal(JSON.stringify({ state: context.analystState, pins }), before);
});

test('failed handling revert restores current conditions', () => {
  const { context } = analystContext();
  context.analystState = context.emptyAnalystState();
  context.saveAnalystState = () => true;
  const pin = { localId: 'p', name: 'Pin' };
  context.pinnedItems = [pin];
  assert.equal(context.setPinHandling(pin, 'share_with_conditions', 'old note', 'reason'), true);
  assert.equal(context.setPinHandling(pin, 'share_with_conditions', 'current note', 'reason'), true);
  const action = context.analystState.actions.at(-1);
  context.saveAnalystState = () => false;
  assert.equal(context.revertAnalystAction(action.id), false);
  assert.equal(pin.analystHandlingNote, 'current note');
});

test('handling export planning and redaction remove local-only data and linked ACH records', () => {
  const { context } = analystContext();
  const pins = [
    { localId: 'private-id', name: 'Private Unique', username: 'private-user',
      sourceId: 'private-source', url: 'https://private.example/path', captureId: 'capture-private',
      analystHandling: 'local_only', analystHandlingNote: 'unique-private-note',
      analystCluster: { id: 'private-cluster', label: 'unique-private-cluster' } },
    { localId: 'public-id', name: 'Public', username: 'public-user',
      sourceId: 'public-source', url: 'https://public.example/path', analystHandling: 'shareable',
      analystCluster: { id: 'public-cluster', label: 'Public cluster' } },
  ];
  const state = {
    analystVersion: 3,
    clusters: [
      { id: 'private-cluster', label: 'unique-private-cluster', createdAt: '2026-12-19T00:00:00Z' },
      { id: 'public-cluster', label: 'Public cluster', createdAt: '2026-12-19T00:00:00Z' },
    ],
    ach: { ratings: { 'private-id': { reused_handle: 'consistent' }, 'public-id': { reused_handle: 'inconsistent' } } },
    actions: [
      { id: 'private-action', at: '2026-12-19T00:00:00Z', type: 'handling',
        targetPinId: 'private-id', targetLabel: 'Private Unique @private-user',
        reason: 'unique-private-action-reason', field: 'handling',
        prev: null, next: { code: 'local_only', note: 'unique-private-note' } },
      { id: 'public-action', at: '2026-12-19T00:00:01Z', type: 'handling',
        targetPinId: 'public-id', targetLabel: 'Public @public-user',
        reason: 'public action', field: 'handling',
        prev: null, next: { code: 'shareable', note: '' } },
      { id: 'ach-private-reference', at: '2026-12-19T00:00:02Z', type: 'ach_assumption_added',
        targetPinId: null, targetLabel: '', reason: 'basis', assumptionId: 'a1',
        after: { id: 'a1', text: 'assumption', basisPinIds: ['private-id'], status: 'untested', note: '' } },
    ],
  };
  const plan = JSON.parse(JSON.stringify(context.planHandlingExport(pins, state)));
  assert.equal(plan.requiresCheckpoint, true);
  assert.equal(plan.localOnlyPins.length, 1);
  assert.equal(plan.redactionAvailable, true);
  const redacted = context.buildRedactedExport(pins, {
    'https://private.example/path': { url: 'https://private.example/path', captureId: 'capture-private',
      metadata: { title: 'unique-private-capture' } },
    'private-id': { metadata: { title: 'unique-private-local-key' } },
    'capture-private': { metadata: { title: 'unique-private-capture-key' } },
    'https://public.example/path': { url: 'https://public.example/path', captureId: 'capture-public' },
  }, state);
  const serialized = JSON.stringify(redacted);
  for (const secret of ['Private Unique', 'private-user', 'private.example', 'capture-private',
    'private-id', 'unique-private-note', 'unique-private-cluster', 'unique-private-action-reason',
    'unique-private-capture', 'unique-private-local-key', 'unique-private-capture-key']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(redacted.pins.length, 1);
  assert.equal(Object.keys(redacted.captures).length, 1);
  assert.equal(redacted.analyst.ach.ratings['public-id'].reused_handle, 'inconsistent');
  assert.equal(redacted.analyst.clusters.length, 1);
  assert.equal(redacted.analyst.actions.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(redacted.analyst.actions.find(action =>
    action.id === 'ach-private-reference').after.basisPinIds)), []);
  assert.equal(context.planHandlingExport([], {
    analystVersion: 3, caseHandling: 'local_only',
  }).redactionAvailable, false);
  assert.equal(context.planHandlingExport([], { analystVersion: 3 }).requiresCheckpoint, false);
});

test('slice-3 recommendation and render paths remain browser-local and never auto-open', () => {
  const pureAndRender = ['computeNextProbeRecommendations', 'computeClusterSuggestions',
    'renderNextProbe', 'renderClusters', 'renderHandling']
    .map(functionSlice).join('\n');
  assert.doesNotMatch(pureAndRender, /\bfetch\s*\(|XMLHttpRequest|window\.open|rel=["']prefetch/i);
  assert.match(pureAndRender, /target="_blank" rel="noopener noreferrer"/);
  assert.match(pureAndRender, /safeUrl\(item\.url\)/);
  assert.doesNotMatch(script, /analystState[^;]*score\s*:/);
});
