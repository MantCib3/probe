'use strict';

const path = require('node:path');
const { importHistory } = require('../lib/engine-pilot-history');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!['--ledger', '--attestation', '--b1-ledger', '--phase2b-final',
      '--phase2b-first', '--phase2b-rerun', '--phase3a'].includes(key) ||
        index + 1 >= args.length) throw new Error(`Unknown or incomplete option: ${key}`);
    options[key.slice(2)] = args[index + 1];
  }
  const required = ['ledger', 'attestation', 'b1-ledger', 'phase2b-final', 'phase2b-first',
    'phase2b-rerun', 'phase3a'];
  if (required.some(key => !options[key])) throw new Error('All four audited logs, prior B1 ledger, target ledger and attestation are required');
  return options;
}

function main(args = process.argv.slice(2), env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED === '1') {
    throw new Error('History import requires PROBE_ENGINE_EGRESS_ENABLED=0');
  }
  const options = parseArgs(args);
  const result = importHistory({
    ledgerPath: options.ledger,
    attestationPath: options.attestation,
    pilotLedgerPath: options['b1-ledger'],
    files: [options['phase2b-final'], options['phase2b-first'], options['phase2b-rerun'], options.phase3a],
    roots: [ROOT, path.dirname(ROOT)],
  });
  console.log(JSON.stringify({ status: 'passed', networkRequests: 0, ...result }, null, 2));
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    console.error(`[engine-pilot-import-history] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs };
