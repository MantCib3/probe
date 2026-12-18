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

test('analyst constants and state use the closed slice 1 contract', () => {
  const { context } = analystContext();
  assert.deepEqual(Object.keys(vm.runInContext('ANALYST_AXES', context)).sort(),
    ['analyticalConfidence', 'observationCredibility', 'samePersonProbability', 'sourceReliability']);
  assert.ok(vm.runInContext("ANALYST_ACTION_TYPES.includes('revert')", context));
  assert.ok(vm.runInContext("ANALYST_DISPOSITIONS.includes('unreviewed')", context));
  assert.equal(vm.runInContext('ANALYST_MAX_ACTIONS', context), 1000);
  assert.equal(vm.runInContext('ANALYST_MAX_STORAGE_BYTES', context), 512 * 1024);
  assert.deepEqual(context.sanitiseAnalystState({
    analystVersion: 1,
    requirement: { decision: '# retain', deadline: '2026-12-31', stopCriteria: 'stop\nnow' },
    actions: [],
  }), {
    analystVersion: 1,
    requirement: { decision: '# retain', deadline: '2026-12-31', stopCriteria: 'stop now' },
    actions: [],
  });
});

test('analyst sanitizers reject unknown fields, dispositions and grades', () => {
  const { context } = analystContext();
  assert.equal(context.sanitiseAnalystGrade({ sourceReliability: '<b>high</b>', secret: true }), null);
  assert.deepEqual(context.sanitiseAnalystGrade({ sourceReliability: 'high', secret: true }),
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
  const actions = Array.from({ length: context.ANALYST_MAX_ACTIONS + 50 }, (_, i) => ({
    id: `action-${i}`, type: 'annotate', pinId: `pin-${i}`, text: 'x', timestamp: '2026-12-18T00:00:00Z',
  }));
  vm.runInContext(`analystState = { analystVersion: 1, requirement: null, actions: ${JSON.stringify(actions)} }`, context);
  assert.equal(context.saveAnalystState(), false);
  assert.equal(storage.size, 0);

  vm.runInContext(`analystState = { analystVersion: 1,
    requirement: { decision: 'verify', deadline: null, stopCriteria: null, updatedAt: null },
    actions: ${JSON.stringify(actions.slice(0, context.ANALYST_MAX_ACTIONS).map((action, i) => ({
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
  assert.equal(context.loadAnalystState().actions.length, context.ANALYST_MAX_ACTIONS);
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
  assert.deepEqual(legacy.analyst.actions, []);
});
