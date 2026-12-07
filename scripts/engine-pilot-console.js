'use strict';

const readline = require('node:readline/promises');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { main: report } = require('./engine-pilot-report');

const ROOT = path.resolve(__dirname, '..');

async function menu({ question, output, dryRun, makeReport }) {
  while (true) {
    output('\nPROBE engine checks (local operator console)');
    output('1. Run offline setup test');
    output('2. Generate an anonymized report');
    output('3. Live check readiness');
    output('0. Exit');
    const choice = (await question('Choose an option: ')).trim();
    if (choice === '0') return;
    try {
      if (choice === '1') {
        await dryRun();
      } else if (choice === '2') {
        const ledger = (await question('Private ledger path: ')).trim();
        const cap = (await question('Attempt cap: ')).trim();
        const results = (await question('Candidate results path (optional): ')).trim();
        const events = (await question('Additional attempts log path (optional): ')).trim();
        const out = (await question('New report file path: ')).trim();
        if (!ledger || !/^[1-9]\d*$/.test(cap) || !out) {
          throw new Error('Ledger, a positive cap, and a new report file path are required');
        }
        const args = ['--ledger', ledger, '--cap', cap, '--out', out];
        if (results) args.push('--results', results);
        if (events) args.push('--events', events);
        await makeReport(args);
        output('Report saved. Review the report before sharing it; do not share the private inputs.');
      } else if (choice === '3') {
        output('B1, B2, and C live launchers are not built. No live checks can be started here.');
        output('See docs/testing/phase-4-operator-runbook.md for prerequisites and stop rules.');
      } else {
        output('Choose 0, 1, 2, or 3.');
      }
    } catch (error) {
      output(`Stopped: ${error.message}`);
    }
  }
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await menu({
      question: prompt => rl.question(prompt),
      output: message => console.log(message),
      dryRun: () => {
        const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'engine-pilot-dry-run.js')], {
          cwd: ROOT,
          stdio: 'inherit',
          env: { ...process.env, PROBE_ENGINE_EGRESS_ENABLED: '0' },
        });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error('Offline setup test failed');
      },
      makeReport: args => report(args),
    });
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-console] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { menu };
