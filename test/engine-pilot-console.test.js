'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { menu } = require('../scripts/engine-pilot-console');

test('operator console offers offline work and does not launch live checks', async () => {
  const answers = ['3', '1', '2', 'ledger.jsonl', '60', 'phase4-b1', '', '', 'observations.jsonl', 'report.json', '0'];
  const messages = [];
  let dryRuns = 0;
  let reportArgs;
  await menu({
    question: async () => answers.shift(),
    output: message => messages.push(message),
    dryRun: async () => { dryRuns++; },
    makeReport: async args => { reportArgs = args; },
  });
  assert.equal(dryRuns, 1);
  assert.deepEqual(reportArgs, ['--ledger', 'ledger.jsonl', '--cap', '60', '--out', 'report.json',
    '--batch', 'phase4-b1', '--observations', 'observations.jsonl']);
  assert.ok(messages.some(message => message.includes('No live checks can be started')));
});

test('operator console rejects invalid report inputs', async () => {
  const answers = ['2', 'ledger.jsonl', '0', '', '', '', '', 'report.json', '0'];
  const messages = [];
  await menu({
    question: async () => answers.shift(),
    output: message => messages.push(message),
    dryRun: async () => { throw new Error('unexpected'); },
    makeReport: async () => { throw new Error('unexpected'); },
  });
  assert.ok(messages.some(message => message.includes('positive cap')));
});

test('operator console checks a private manifest without enabling live work', async () => {
  const answers = ['4', 'private-manifest.json', '0'];
  const messages = [];
  let checked;
  await menu({
    question: async () => answers.shift(), output: message => messages.push(message),
    checkSetup: async manifest => { checked = manifest; return { status: 'passed' }; },
  });
  assert.equal(checked, 'private-manifest.json');
  assert.ok(messages.some(message => message.includes('does not authorize live checks')));
});
