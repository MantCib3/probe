'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { manualAttemptSummary } = require('../lib/manual-summary');
const { buildPartnerEnvelope } = require('../lib/partner-verdict');
const { isControlProbeEligible, applyControlOutcome } = require('../lib/control-probe');

function fixtures() {
  return [
    ...Array.from({ length: 20 }, () => ({ lane: 'manual', status: 'found', attempted: true })),
    ...Array.from({ length: 15 }, () => ({ lane: 'manual', status: 'blocked', attempted: true })),
    ...Array.from({ length: 12 }, () => ({ lane: 'manual', status: 'unknown', attempted: true })),
    ...Array.from({ length: 7 }, () => ({ lane: 'manual', status: 'manual', attempted: false,
      outcome: 'not_attempted_prohibited', reason: 'Robots prohibits /profiles/' })),
    ...Array.from({ length: 2 }, () => ({ lane: 'manual', status: 'manual', attempted: false,
      outcome: 'not_attempted_deadline' })),
  ];
}

test('manual arithmetic keeps single and bulk denominators and deadline entries exact', () => {
  const expected = { total: 56, attempted: 47, found: 20, blocked: 15, unknown: 12,
    prohibited: 7, deadline: 2, robotsUnverified: 0, notAttempted: 0 };
  assert.deepEqual(manualAttemptSummary([...fixtures(), { status: 'found' }]), expected);
  const bulk = manualAttemptSummary([...fixtures(), ...fixtures(), ...fixtures()]);
  for (const key of Object.keys(expected)) assert.equal(bulk[key], expected[key] * 3, key);
  assert.equal(bulk.attempted, bulk.found + bulk.blocked + bulk.unknown);
  assert.equal(bulk.total, bulk.attempted + bulk.prohibited + bulk.deadline);
  const unverified = manualAttemptSummary([{ lane: 'manual', status: 'manual',
    attempted: false, outcome: 'not_attempted_robots_unverified' }]);
  assert.equal(unverified.robotsUnverified, 1);
  assert.equal(unverified.prohibited, 0);
});

test('partner export excludes manual Founds from automatic verdict counts and retains attempt fields', () => {
  const manual = fixtures();
  Object.assign(manual[0], { attemptedAt: '2027-01-01T00:00:00Z',
    statusCode: 200, finalUrl: 'https://example.test/alice', reason: 'Profile marker matched',
    outcome: 'found', controlProbe: { eligible: true, outcome: 'control_inconclusive', demoted: false } });
  const envelope = buildPartnerEnvelope({ results: [...manual, { status: 'found' }, { status: 'not_found' }] });
  assert.equal(envelope.counts.found, 1);
  assert.equal(envelope.counts.not_found, 1);
  assert.equal(envelope.counts.manual, 56);
  assert.equal(envelope.manualAttempts.found, 20);
  assert.equal(envelope.results[0].lane, 'manual');
  assert.equal(envelope.results[0].attempted, true);
  assert.equal(envelope.results[0].attemptedAt, '2027-01-01T00:00:00Z');
  assert.equal(envelope.results[0].finalUrl, 'https://example.test/alice');
  assert.equal(envelope.results[0].reason, 'Profile marker matched');
  assert.equal(envelope.results[47].attempted, false);
  assert.equal(envelope.results[47].outcome, 'not_attempted_prohibited');
});

test('manual marker Founds use controls and a control Found demotes the lane outcome', () => {
  const live = { lane: 'manual', status: 'found', attempted: true,
    reasonCodes: ['manual_identity_marker'], profile: { name: 'Alice' },
    captureMetadata: { title: 'Synthetic returned page', description: 'A response, not verified identity' } };
  assert.equal(isControlProbeEligible({ undetectable: true }, live), true);
  assert.equal(isControlProbeEligible({ undetectable: true }, { ...live, status: 'unknown' }), false);
  assert.equal(isControlProbeEligible({ credential: {} }, live), false);
  const result = applyControlOutcome(live, 'found');
  assert.equal(result.status, 'unknown');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.attempted, true);
  assert.equal(result.sourceNeedsFix, true);
  assert.match(result.reason, /made-up control username also matched/);
  assert.equal(result.profile, undefined);
  assert.deepEqual(result.captureMetadata, live.captureMetadata);
  assert.equal(result.controlProbe.outcome, 'control_found');
  const inconclusive = applyControlOutcome(live, 'unknown');
  assert.equal(inconclusive.controlProbe.outcome, 'control_inconclusive');
  assert.equal(inconclusive.status, 'found');
});
