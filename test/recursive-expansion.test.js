'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { expandGraph } = require('../client/recursive-expansion');

function confirmed(value) {
  return typeof value === 'string' ? { value, confirmed: true } : { ...value, confirmed: true };
}

function expand(options) {
  const scan = options.scan;
  return expandGraph({
    ...options,
    seeds: options.seeds.map(confirmed),
    scan: async (...args) => {
      const response = await scan(...args);
      return response && Array.isArray(response.seeds)
        ? { ...response, seeds: response.seeds.map(confirmed) } : response;
    },
  });
}

function fixture(graph, calls = []) {
  return async node => {
    calls.push(node.value);
    return { seeds: graph[node.id] || [] };
  };
}

test('breadth-first expansion preserves generic discovery paths, labels, and provenance', async () => {
  const graph = {
    alice: [{ value: 'Bob', label: 'link', provenance: { source: 'profile' } }, 'Carol'],
    bob: [{ value: 'Dave', label: 'mention', provenance: { source: 'post' } }],
    carol: [{ value: 'DAVE', label: 'also found', provenance: { source: 'bio' } }],
    dave: ['Eve'],
  };
  const calls = [];
  const result = await expand({
    seeds: [{ value: 'Alice', label: 'starting point', provenance: { type: 'manual' } }],
    scanBudget: 10, scan: fixture(graph, calls), maxDepth: 3,
  });
  assert.deepEqual(calls, ['Alice', 'Bob', 'Carol', 'Dave']);
  assert.deepEqual(result.nodes.map(n => [n.value, n.depth, n.path]), [
    ['Alice', 1, ['Alice']], ['Bob', 2, ['Alice', 'Bob']],
    ['Carol', 2, ['Alice', 'Carol']], ['Dave', 3, ['Alice', 'Bob', 'Dave']],
  ]);
  assert.deepEqual(result.edges[3], {
    from: 'carol', to: 'dave', label: 'also found', vetting: 'confirmed', provenance: { source: 'bio' },
  });
  assert.deepEqual(result.nodes.map(n => [n.parent, n.vetting]), [
    [null, 'confirmed'], ['alice', 'confirmed'], ['alice', 'confirmed'], ['bob', 'confirmed'],
  ]);
  assert.equal(result.nodes[0].label, 'starting point');
  assert.deepEqual(result.nodes[0].provenance, { type: 'manual' });
  assert.deepEqual(result.reasons, ['max_depth']);
  assert.equal(result.partial, true);
});

test('only explicitly vetted handles with the scan charset and 1-50 length are accepted', async () => {
  const calls = [];
  const good = 'x'.repeat(50);
  const response = {
    seeds: [
      { value: 'later_ok-1.', confirmed: true },
      { value: 'unconfirmed' }, { value: 'rejected', confirmed: false },
      { value: 'space here', confirmed: true }, { value: 'x'.repeat(51), confirmed: true },
    ],
  };
  const result = await expandGraph({
    seeds: [
      { value: 'A._-0', confirmed: true }, { value: good, confirmed: true },
      { value: '', confirmed: true }, { value: ' bad', confirmed: true },
      { value: 'é', confirmed: true }, { value: 'x'.repeat(51), confirmed: true },
      { value: 'unvetted' }, 'plain-string',
    ],
    scanBudget: 10,
    scan: node => { calls.push(node.value); return node.id === 'a._-0' ? response : { seeds: [] }; },
  });
  assert.deepEqual(calls, ['A._-0', good, 'later_ok-1.']);
  assert.deepEqual(result.nodes.map(n => n.value), calls);
  assert.equal(result.partial, false);
});

test('depth is bounded, supports zero, and validates all configuration', async () => {
  const graph = { a: ['b'], b: ['c'], c: ['d'], d: ['e'] };
  const scan = fixture(graph);
  const zero = await expand({ seeds: ['a'], scan, scanBudget: 10, maxDepth: 0 });
  assert.deepEqual(zero.nodes.map(n => n.id), []);
  assert.deepEqual(zero.reasons, ['max_depth']);
  const standard = await expand({ seeds: ['a'], scan, scanBudget: 10 });
  assert.deepEqual(standard.nodes.map(n => n.id), ['a', 'b']);
  assert.deepEqual(standard.nodes.map(n => n.depth), [1, 2]);
  const three = await expand({ seeds: ['a'], scan, scanBudget: 10, maxDepth: 3 });
  assert.deepEqual(three.nodes.map(n => n.id), ['a', 'b', 'c']);
  assert.deepEqual(three.reasons, ['max_depth']);
  for (const options of [
    { maxDepth: 4 }, { maxDepth: -1 }, { maxDepth: 1.5 },
    { maxBreadth: 101 }, { maxNodes: 1001 }, { scanBudget: -1 },
    { scanBudget: undefined }, { scanned: 'a' },
  ]) {
    await assert.rejects(expand({ seeds: ['a'], scan, scanBudget: 10, ...options }));
  }
});

test('per-node breadth and global node caps report truncation without scanning omitted seeds', async () => {
  const calls = [];
  const scan = fixture({ a: ['b', 'c', 'd'], b: ['e', 'f'], c: ['g'] }, calls);
  const result = await expand({ seeds: ['a'], scan, scanBudget: 10, maxBreadth: 2, maxNodes: 4, maxDepth: 3 });
  assert.deepEqual(calls, ['a', 'b', 'c', 'e']);
  assert.deepEqual(result.nodes.map(n => n.id), ['a', 'b', 'c', 'e']);
  assert.deepEqual(result.reasons, ['max_breadth', 'max_nodes']);
  const noRoots = await expand({ seeds: ['a'], scan, scanBudget: 1, maxNodes: 0 });
  assert.deepEqual(noRoots.nodes, []);
  assert.deepEqual(noRoots.reasons, ['max_nodes']);
  const noBreadth = await expand({ seeds: ['a'], scan, scanBudget: 1, maxBreadth: 0 });
  assert.deepEqual(noBreadth.reasons, ['max_breadth']);
});

test('case-insensitive deduplication handles self-links, cycles, and already scanned seeds', async () => {
  const calls = [];
  const result = await expand({
    seeds: ['A', 'a', 'Old'], scanned: ['OLD'],
    scan: fixture({ a: ['A', 'b', 'B', 'old'], b: ['a', 'b'] }, calls),
    scanBudget: 10,
  });
  assert.deepEqual(calls, ['A', 'b']);
  assert.deepEqual(result.nodes.map(n => [n.id, n.status]), [
    ['a', 'scanned'], ['old', 'scanned'], ['b', 'scanned'],
  ]);
  assert.deepEqual(result.edges.map(e => [e.from, e.to]), [
    ['a', 'a'], ['a', 'b'], ['a', 'old'], ['b', 'a'], ['b', 'b'],
  ]);
  assert.equal(result.partial, false);
});

test('scan budget counts adapter calls, including failed calls, not network requests', async () => {
  const calls = [];
  const result = await expand({ seeds: ['a'], scan: fixture({ a: ['b', 'c'] }, calls), scanBudget: 1 });
  assert.deepEqual(calls, ['a']);
  assert.equal(result.scans, 1);
  assert.equal(result.stopReason, 'scan_budget');
  assert.deepEqual(result.nodes.map(n => n.status), ['scanned', 'queued', 'queued']);
  const noBudget = await expand({ seeds: ['a'], scan: fixture({}, calls), scanBudget: 0 });
  assert.equal(noBudget.scans, 0);
  assert.equal(noBudget.partial, true);
  const exact = await expand({ seeds: ['a'], scan: fixture({}), scanBudget: 1 });
  assert.equal(exact.partial, false);
  const failure = await expand({ seeds: ['a'], scanBudget: 1, scan: () => { throw Error('failed'); } });
  assert.equal(failure.scans, 1);
  assert.equal(failure.stopReason, 'scan_error');
  assert.equal(failure.nodes[0].status, 'error');
});

test('adapter stop and partial responses retain discoveries without further scans', async () => {
  for (const [field, reason] of [['stop', 'adapter_stop'], ['partial', 'adapter_partial']]) {
    const calls = [];
    const result = await expand({
      seeds: ['a'], scanBudget: 5,
      scan: async node => { calls.push(node.id); return { seeds: ['b'], [field]: true }; },
    });
    assert.deepEqual(calls, ['a']);
    assert.equal(result.stopReason, reason);
    assert.equal(result.partial, true);
    assert.deepEqual(result.nodes.map(n => n.status), ['scanned', 'queued']);
    assert.equal(result.edges[0].to, 'b');
  }
  const invalid = await expand({ seeds: ['a'], scanBudget: 1, scan: () => ({ seeds: 'bad' }) });
  assert.equal(invalid.stopReason, 'scan_error');
});

test('aborting before and during scans returns partial results and ignores late adapter results', async () => {
  const pre = new AbortController();
  pre.abort();
  const before = await expand({ seeds: ['a'], scanBudget: 1, signal: pre.signal, scan: () => assert.fail() });
  assert.equal(before.stopReason, 'aborted');
  assert.equal(before.scans, 0);
  const empty = await expand({ seeds: [], scanBudget: 1, signal: pre.signal, scan: () => assert.fail() });
  assert.equal(empty.stopReason, 'aborted');

  const controller = new AbortController();
  let resolveScan;
  const pending = expand({
    seeds: ['a'], scanBudget: 2, signal: controller.signal,
    scan(node, { signal }) {
      assert.equal(signal, controller.signal);
      return new Promise(resolve => { resolveScan = resolve; });
    },
  });
  controller.abort();
  const result = await pending;
  assert.equal(result.stopReason, 'aborted');
  assert.equal(result.nodes[0].status, 'cancelled');
  resolveScan({ seeds: ['late'] });
  await Promise.resolve();
  assert.deepEqual(result.nodes.map(n => n.id), ['a']);
});

test('results and adapter arguments isolate nested provenance and leave scan verdicts untouched', async () => {
  const provenance = { source: { detail: 'original' } };
  const response = { verdict: { status: 'found', score: 42 }, seeds: [
    { value: 'b', label: 'related', provenance },
  ], partial: true };
  const before = structuredClone(response);
  const seed = { value: 'a', provenance: { input: ['unchanged'] } };
  const result = await expand({
    seeds: [seed], scanBudget: 1,
    scan(node) {
      node.path.push('changed');
      node.provenance.input.push('changed');
      return response;
    },
  });
  assert.deepEqual(response, before);
  assert.deepEqual(seed.provenance, { input: ['unchanged'] });
  provenance.source.detail = 'later change';
  assert.equal(result.nodes[1].provenance.source.detail, 'original');
  result.edges[0].provenance.source.detail = 'edge change';
  assert.equal(result.nodes[1].provenance.source.detail, 'original');
  assert.deepEqual(result.nodes[0].path, ['a']);
  assert.equal('verdict' in result.nodes[0], false);
  assert.deepEqual(result.nodes[0].scanResult.verdict, before.verdict);
  assert.equal(result.nodes[1].scanResult, null);
  result.nodes[0].scanResult.verdict.status = 'separate';
  assert.deepEqual(response, { ...before, seeds: [{ ...before.seeds[0], provenance }] });
});

test('each scanned node retains its own unchanged verdict payload', async () => {
  const responses = {
    first: { verdict: { status: 'found', details: ['original'] }, seeds: [{ value: 'second', confirmed: true }] },
    second: { verdict: { status: 'not_found', details: ['other'] }, seeds: [] },
  };
  const before = structuredClone(responses);
  const result = await expandGraph({
    seeds: [{ value: 'first', confirmed: true }], scanBudget: 2,
    scan: node => responses[node.id],
  });
  assert.deepEqual(responses, before);
  assert.deepEqual(result.nodes.map(n => n.scanResult.verdict), [before.first.verdict, before.second.verdict]);
  responses.first.verdict.details.push('later');
  assert.deepEqual(result.nodes[0].scanResult.verdict, before.first.verdict);
  result.nodes[0].scanResult.verdict.details.push('local');
  assert.deepEqual(result.nodes[1].scanResult.verdict, before.second.verdict);
});

test('browser global works without CommonJS or network APIs', async () => {
  const context = vm.createContext({});
  const source = fs.readFileSync(path.join(__dirname, '../client/recursive-expansion.js'), 'utf8');
  vm.runInContext(source, context);
  const result = await context.RecursiveExpansion.expandGraph({
    seeds: [{ value: 'a', confirmed: true }], scanBudget: 1, scan: async () => ({ seeds: [] }),
  });
  assert.equal(result.nodes[0].id, 'a');
  assert.equal(result.partial, false);
});
