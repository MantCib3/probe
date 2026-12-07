'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { analyzePilot } = require('../lib/engine-pilot-report');

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (name === '--help') {
      options.help = true;
      continue;
    }
    if (!['--ledger', '--results', '--events', '--observations', '--cap', '--batch', '--out'].includes(name) ||
        index + 1 >= args.length) {
      throw new Error(`Unknown or incomplete option: ${name}`);
    }
    options[name.slice(2)] = args[++index];
  }
  return options;
}

function writeJson(filePath, value) {
  const output = `${JSON.stringify(value, null, 2)}\n`;
  if (!filePath || filePath === '-') {
    process.stdout.write(output);
    return;
  }
  const destination = path.resolve(filePath);
  fs.writeFileSync(destination, output, { flag: 'wx', mode: 0o600 });
}

function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  if (options.help) {
    console.log('Usage: node scripts/engine-pilot-report.js --ledger PATH --cap N [--batch ID] [--results PATH] [--events PATH] [--observations PATH] [--out PATH|-]');
    return;
  }
  const ledgerPath = options.ledger || env.PROBE_ENGINE_LEDGER_PATH;
  if (!ledgerPath) throw new Error('Set --ledger or PROBE_ENGINE_LEDGER_PATH to the private ledger');
  const report = analyzePilot({
    ledgerPath,
    resultsPath: options.results,
    eventsPath: options.events,
    observationsPath: options.observations,
    cap: Number(options.cap),
    batchId: options.batch,
  });
  writeJson(options.out, report);
  if (options.out && options.out !== '-') console.log(`Anonymized report written to ${path.resolve(options.out)}`);
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    console.error(`[engine-pilot-report] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs };
