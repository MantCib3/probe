'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { normalizeResult } = require('../lib/classifier');
const { CLASSIFIER_VERSION } = require('../lib/evidence-envelope');
const { SNAPSHOT_PATH, validSnapshot, wilson95, lookupCalibration } = require('../lib/calibration');
const { presentResult } = require('../lib/evidence-grade');
const { handleEmailCheck } = require('../lib/routes/intel');

const NOW = Date.parse('2026-06-02T00:00:00Z');
const CALIBRATION_FIELDS = ['value', 'intervalLow', 'intervalHigh', 'correct', 'n', 'scope', 'windowStart',
  'windowEnd', 'expiresAt', 'classifierVersion', 'basis', 'sentence'];

function entry(overrides = {}, { correct = 98, n = 100, status = 'found' } = {}) {
  const [intervalLow, intervalHigh] = wilson95(correct, n);
  return {
    sourceId: 'example', reasonCode: 'site_positive_message', correct, n,
    TP: status === 'found' ? correct : 0, FP: status === 'found' ? n - correct : 0,
    TN: status === 'found' ? 0 : correct, FN: status === 'found' ? 0 : n - correct,
    abstentions: 4, intervalLow, intervalHigh, sufficient: true, expiresAt: '2026-06-03T00:00:00Z',
    ...overrides,
  };
}

function pooledEntry(overrides = {}, counts = { correct: 196, n: 200 }) {
  const { sourceId: _sourceId, ...pooled } = entry(overrides, counts);
  return pooled;
}

function snapshot(sourceEntries = [entry()], pooledEntries = [pooledEntry()], overrides = {}) {
  return {
    schemaVersion: 1, generatedAt: '2026-06-01T00:00:00Z',
    window: { start: '2026-05-01T00:00:00Z', end: '2026-06-01T00:00:00Z' },
    classifierVersion: CLASSIFIER_VERSION, source_reason: sourceEntries, reason_pooled: pooledEntries,
    ...overrides,
  };
}

const QUERY = { status: 'found', sourceId: 'example', reasonCode: 'site_positive_message' };
const lookup = (data, query = QUERY) => lookupCalibration(query, { snapshot: data, now: NOW });

function classified(status, reasonCodes, confidence) {
  return normalizeResult({
    name: 'Example', category: 'social', url: 'https://example.test/alice', status, reasonCodes, confidence,
    evidence: { checkedAt: '2026-06-01T00:00:00Z', method: 'http', statusCode: 200, bodyHash: 'a'.repeat(64) },
  }, { sourceId: 'example', handle: 'alice' });
}

function assertNoBareConfidence(value, { frozenPath = true } = {}, at = '$') {
  if (!value || typeof value !== 'object') return;
  if (typeof value.confidence === 'number') {
    assert.equal(value.confidenceKind, 'uncalibrated_evidence_strength_bucket', at);
    assert.ok(['strong', 'moderate', 'weak', 'none'].includes(value.evidenceStrengthBucket), at);
    assert.ok(value.evidenceStrengthReason, at);
    assert.ok(['measured', 'uncalibrated'].includes(value.calibrationState), at);
  }
  for (const [key, item] of Object.entries(value)) {
    const where = `${at}.${key}`;
    if (key === 'calibration') {
      assert.deepEqual(Object.keys(item).sort(), [...CALIBRATION_FIELDS].sort(), where);
      for (const field of CALIBRATION_FIELDS) assert.ok(item[field] !== null && item[field] !== '', `${where}.${field}`);
      continue;
    }
    const frozen = frozenPath && key === 'confidence';
    if (typeof item === 'number' && !frozen) {
      assert.doesNotMatch(key, /confidence|probability|certainty|score|interval|calibrat|^value$/i, where);
    }
    assertNoBareConfidence(item, { frozenPath }, where);
  }
}

test('source_reason wins over reason_pooled; any failed gate falls back to pooled', () => {
  const exact = lookup(snapshot());
  assert.equal(exact.scope, 'source_reason');
  assert.equal(exact.value, 0.98);
  assert.equal(exact.basis, 'nightly_controls');
  assert.equal(exact.sentence,
    'This kind of Found was right in 98 of 100 nightly control checks (95% interval 92–100%), measured to 2026-06-01.');
  for (const sources of [[], [entry({ sourceId: 'other' })], [entry({ sufficient: false })],
    [entry({ expiresAt: '2026-06-01T00:00:00Z' })]]) {
    const pooled = lookup(snapshot(sources));
    assert.equal(pooled.scope, 'reason_pooled');
    assert.equal(pooled.correct, 196);
    assert.match(pooled.sentence, /pooled across sources for this evidence type, not this source/);
    assert.doesNotMatch(pooled.sentence, /exists|probability|chance|same person/i);
  }
});

test('each gate failing independently yields no calibration', () => {
  const failures = {
    sourceN: snapshot([entry({}, { correct: 29, n: 29 })], []),
    pooledN: snapshot([], [pooledEntry({}, { correct: 99, n: 99 })]),
    width: snapshot([entry({}, { correct: 15, n: 30 })], []),
    expiry: snapshot([entry({ expiresAt: '2026-06-01T23:59:59Z' })], []),
    sufficient: snapshot([entry({ sufficient: false })], []),
    version: snapshot([entry()], [pooledEntry()], { classifierVersion: '0.9.0' }),
    schema: snapshot([entry()], [], { schemaVersion: 2 }),
    interval: snapshot([entry({ intervalLow: 0.97 })], []),
    counts: snapshot([entry({ correct: 100 })], []),
    mixedBranch: snapshot([entry({ TP: 97, TN: 1 })], []),
  };
  for (const [name, data] of Object.entries(failures)) {
    assert.equal(lookup(data), null, name);
    const shown = presentResult(classified('found', ['site_positive_message'], 0.92), { snapshot: data, now: NOW });
    assert.equal('calibration' in shown, false, name);
    assert.equal(shown.confidence, 0.92, name);
    assert.equal(shown.calibrationState, 'uncalibrated', name);
    assert.equal(shown.evidenceStrengthBucket, 'strong', name);
    assertNoBareConfidence(shown);
  }
});

test('Not found is calibrated only from Not found counts', () => {
  const data = snapshot([entry({}, { status: 'not_found' })], []);
  assert.match(lookup(data, { ...QUERY, status: 'not_found' }).sentence, /^This kind of Not found was right/);
  assert.equal(lookup(data), null);
});

test('a different legacy provenance decision never inherits measured calibration', () => {
  const result = classified('found', ['site_positive_message'], 0.9);
  result.provenance.decision = { status: 'not_found', confidence: 0.98, reasonCodes: ['http_404'] };
  const shown = presentResult(result, { snapshot: snapshot(), now: NOW });
  assert.equal(shown.calibrationState, 'measured');
  assert.equal(shown.provenance.decision.calibrationState, 'uncalibrated');
  assert.equal(shown.provenance.decision.evidenceStrengthBucket, 'strong');
  assert.match(shown.provenance.decision.evidenceStrengthReason, /404/);
});

test('historical Threads decisions never inherit a later profile-marker signal', () => {
  const result = classified('found', ['site_positive_message'], 0.9);
  result.name = 'Threads';
  result.evidenceSignal = 'threads_og_type_profile';
  result.provenance.source.name = 'Threads';
  result.provenance.decision = { status: 'found', confidence: 0.68, reasonCodes: ['site_expected_status'] };
  const shown = presentResult(result);
  assert.equal(shown.provenance.decision.evidenceStrengthBucket, 'weak');
  assert.match(shown.provenance.decision.evidenceStrengthReason, /source-specific evidence unavailable/);
  assert.equal(shown.provenance.decision.calibrationState, 'uncalibrated');
  result.provenance.decision.evidenceSignal = 'threads_og_type_profile';
  assert.equal(presentResult(result).provenance.decision.evidenceStrengthBucket, 'strong');
});

test('abstentions are never calibrated and carry grade none plus a reason', () => {
  for (const status of ['unknown', 'blocked', 'deleted', 'skipped', 'error']) {
    const shown = presentResult(classified(status, ['site_positive_message'], 0.3), { snapshot: snapshot(), now: NOW });
    assert.equal('calibration' in shown, false, status);
    assert.equal(shown.evidenceStrengthBucket, 'none', status);
    assert.ok(shown.evidenceStrengthReason, status);
    assertNoBareConfidence(shown);
  }
});

test('status-only Found is weak whatever the internal bucket was', () => {
  const shown = presentResult(classified('found', ['site_status_code_200'], 0.9));
  assert.equal(shown.evidenceStrengthBucket, 'weak');
  assert.equal(shown.evidenceStrengthReason, 'Only an HTTP 200 status, no profile content matched');
});

test('presentation leaves verdicts, evidence, frozen provenance and order byte-identical', () => {
  const results = [classified('found', ['site_positive_message'], 0.92), classified('not_found', ['http_404'], 0.98),
    classified('unknown', ['rate_limited'], 0.3), classified('blocked', ['blocked_status'], 0.95)];
  const before = JSON.stringify(results);
  const project = ({ status, confidence, reasonCodes, evidence, provenance }) => ({
    status, confidence, reasonCodes, evidence, hash: provenance.evidenceHash,
    decision: { status: provenance.decision.status, confidence: provenance.decision.confidence,
      reasonCodes: provenance.decision.reasonCodes },
  });
  for (const data of [snapshot(), snapshot([], [])]) {
    const shown = results.map(result => presentResult(result, { snapshot: data, now: NOW }));
    assert.equal(JSON.stringify(shown.map(project)), JSON.stringify(results.map(project)));
  }
  assert.equal(JSON.stringify(results), before);
});

test('recursive guard rejects bare numbers and incomplete calibration objects', () => {
  const calibration = lookup(snapshot());
  assertNoBareConfidence({ calibration });
  for (const field of CALIBRATION_FIELDS) {
    const { [field]: _removed, ...incomplete } = calibration;
    assert.throws(() => assertNoBareConfidence({ calibration: incomplete }), field);
  }
  assert.throws(() => assertNoBareConfidence({ confidence: 0.9 }));
  assert.throws(() => assertNoBareConfidence({ nested: [{ intervalLow: 0.9 }] }));
  assert.throws(() => assertNoBareConfidence({ provenance: { decision: { confidence: 0.9 } } }, { frozenPath: false }));
});

test('committed snapshot is schema 1, aggregate-only, and rejects unexpected fields', () => {
  const committed = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  assert.equal(validSnapshot(committed), true);
  assert.equal(committed.classifierVersion, CLASSIFIER_VERSION);
  for (const bad of [
    snapshot([entry({ handle: 'alice' })], []),
    snapshot([], [{ ...pooledEntry(), sourceId: 'example' }]),
    snapshot([], [], { handles: [] }),
    snapshot([], [], { window: { start: '2026-05-01T00:00:00Z', end: '2026-06-01T00:00:00Z', handle: 'alice' } }),
  ]) {
    assert.equal(validSnapshot(bad), false);
    assert.equal(lookup(bad), null);
  }
});

test('intel responses carry labeled numeric confidence and bridge fields', () => {
  let body = '';
  handleEmailCheck({}, { writeHead() {}, write: chunk => { body += chunk; }, end() {} },
    new URL('http://localhost/api/email-check?q=alice@example.com'));
  const events = body.split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6)));
  assert.ok(events.some(event => event.type === 'result'));
  for (const event of events) assertNoBareConfidence(event);
});

for (const filename of ['script.js', 'script.min.js']) {
  test(`${filename}: cards, pins and exports carry only the complete calibration object`, () => {
    const context = vm.createContext({
      URL, evidence: null,
      document: { getElementById: () => null, addEventListener() {}, createElement: () => ({ dataset: {}, style: {} }) },
    });
    const sources = filename === 'script.js'
      ? ['client/util.js', 'client/profile-fields.js', 'client/profile-model.js', 'client/evidence-grade.js', 'client/analyst-core.js', filename]
      : [filename];
    for (const source of sources) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '..', source), 'utf8'), context);
    }
    const run = (code, value) => { context.input = value; return vm.runInContext(code, context); };
    const legacy = { name: 'Example', status: 'found', confidence: 0.9,
      reasonCodes: ['site_status_code_200'], provenance: { decision: {
        status: 'found', confidence: 0.9, reasonCodes: ['site_status_code_200'],
      } } };
    const legacyExport = JSON.parse(run('JSON.stringify(exportResult(input))', legacy));
    const sharedGrade = presentResult(classified('found', ['site_status_code_200'], 0.9));
    assert.equal(legacyExport.evidenceStrengthBucket, sharedGrade.evidenceStrengthBucket);
    assert.equal(legacyExport.evidenceStrengthReason, sharedGrade.evidenceStrengthReason);
    assert.equal(legacyExport.provenance.decision.evidenceStrengthReason, sharedGrade.evidenceStrengthReason);
    const historical = { ...legacy, name: 'Threads', evidenceSignal: 'threads_og_type_profile',
      reasonCodes: ['site_positive_message'], provenance: { source: { name: 'Threads' },
        decision: { status: 'found', confidence: 0.68, reasonCodes: ['site_expected_status'] } } };
    const historicalExport = JSON.parse(run('JSON.stringify(exportResult(input))', historical));
    assert.match(historicalExport.provenance.decision.evidenceStrengthReason, /source-specific evidence unavailable/);
    assert.equal(historicalExport.provenance.decision.evidenceStrengthBucket, 'weak');
    const nested = { name: 'Nested', status: 'found', confidence: 0.9,
      extra: { confidence: 0.72, count: 42, nested: [{ confidence: 0.68, legacyConfidence: 0.7, score: 7 }] } };
    nested.extra.loop = nested.extra;
    nested.extra.again = nested.extra.nested[0];
    const nestedHtml = run('makeCard(input).innerHTML', nested);
    const nestedJson = nestedHtml.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/)[1]
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const nestedView = JSON.parse(nestedJson);
    assert.equal('confidence' in nestedView, false);
    assert.equal('confidence' in nestedView.extra, false);
    assert.equal('confidence' in nestedView.extra.nested[0], false);
    assert.equal('legacyConfidence' in nestedView.extra.nested[0], false);
    assert.equal(nestedView.extra.count, 42);
    assert.equal(nestedView.extra.nested[0].score, 7);
    assert.equal(nestedView.extra.loop, '[Circular]');
    assert.deepEqual(nestedView.extra.again, nestedView.extra.nested[0]);
    const future = '2999-01-01T00:00:00Z';
    for (const [data, calibrated] of [[snapshot([entry({ expiresAt: future })]), true], [snapshot([], []), false]]) {
      const wire = JSON.parse(JSON.stringify(presentResult(
        classified('found', ['site_positive_message'], 0.92), { snapshot: data, now: NOW })));
      const result = run('scanResultFromMessage(input)', wire);
      const html = run('makeCard(input).innerHTML', result);
      const json = html.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/)[1]
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      const response = JSON.parse(json);
      assertNoBareConfidence(response, { frozenPath: false });
      assert.match(html, /<div class="card-evidence-line">strong — Profile page returned and the account marker matched in page content<\/div>/);
      assert.doesNotMatch(html, /Evidence strength: strong/);
      assert.equal(response.evidenceStrengthBucket, 'strong');
      assert.equal(response.evidenceStrengthReason, wire.evidenceStrengthReason);
      assert.equal(html.includes('nightly control checks'), calibrated);
      const exported = JSON.parse(run('JSON.stringify(exportResult(input))', result));
      assertNoBareConfidence(exported);
      assert.equal(exported.evidenceStrengthBucket, 'strong');
      assert.equal(exported.evidenceStrengthReason, wire.evidenceStrengthReason);
      assert.equal(Boolean(exported.calibration), calibrated);
      if (calibrated) assert.equal(exported.calibration.sentence, wire.calibration.sentence);
      const csv = run('buildCsvRows([input])', result);
      assert.equal(csv.includes('nightly control checks'), calibrated);
      assert.doesNotMatch(csv, /0\.92/);
      if (calibrated) {
        for (const tampered of [{ n: undefined }, { expiresAt: '2000-01-01T00:00:00Z' }, { sentence: 'Same person: 99%' },
          { value: 0.5 }, { basis: 'guess' }]) {
          const copy = { ...result, calibration: { ...wire.calibration, ...tampered } };
          assert.equal('calibration' in JSON.parse(run('JSON.stringify(exportResult(input))', copy)), false);
        }
      }
    }
  });
}
