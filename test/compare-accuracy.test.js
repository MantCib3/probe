'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregate, MAX_CONTROLS } = require('../tools/compare-accuracy');

const tools = ['probe', 'maigret-default'];
const row = (id, truth, probe, competitor = probe) => ({
  id, source: 'Example', truth, reviewed: true,
  outcomes: { probe, 'maigret-default': competitor },
});

test('paired reviewed controls preserve all outcomes and aggregate by source', () => {
  const controls = [
    row('a', 'present', 'Found', 'Unknown'), row('b', 'absent', 'Found'),
    row('c', 'absent', 'Not found'), row('d', 'present', 'Not found'),
    row('e', 'present', 'Unknown'), row('f', 'absent', 'Blocked'),
    row('g', 'absent', 'Abstained'),
  ];
  const result = aggregate({ tools, controls }, ['Example']);
  assert.deepEqual(result.tools.probe, { trueFound: 1, falseFound: 1, trueNotFound: 1,
    falseNotFound: 1, unknown: 1, blocked: 1, abstained: 1, reviewed: 7,
    undecidedByTruth: { present: { unknown: 1, blocked: 0, abstained: 0 },
      absent: { unknown: 0, blocked: 1, abstained: 1 } } });
  assert.deepEqual(result.probeBySource.Example, result.tools.probe);
  assert.equal(result.tools['maigret-default'].unknown, 2);
  assert.equal(result.tools['maigret-default'].reviewed, 7);
  assert.doesNotMatch(JSON.stringify(result), /"id"|"truth"|"outcomes"/);
});

test('rejects missing outcomes, invented verdicts, unreviewed and duplicate controls', () => {
  const valid = row('a', 'present', 'Found');
  for (const controls of [
    [{ ...valid, reviewed: false }], [valid, valid],
    [{ ...valid, outcomes: { probe: 'Found' } }],
    [{ ...valid, outcomes: { probe: 'Error', 'maigret-default': 'Found' } }],
    [{ ...valid, source: 'unlisted' }], Array(MAX_CONTROLS + 1).fill(valid),
    [{ ...valid, username: 'private' }],
  ]) assert.throws(() => aggregate({ tools, controls }, ['Example']));
  assert.throws(() => aggregate({ tools: ['probe', 'probe'], controls: [valid] }, ['Example']));
});
