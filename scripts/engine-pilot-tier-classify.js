'use strict';

const readline = require('node:readline/promises');
const { closeSetup, loadTierClassifySetup, runTierClassification } = require('../lib/engine-pilot-tier-classify');

const PHRASE = 'GO TIER CLASSIFY 11000';

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!['--manifest', '--offset', '--limit'].includes(key) ||
        index + 1 >= args.length || options[key.slice(2)] !== undefined) {
      throw new Error('Unknown, duplicate, or incomplete option');
    }
    options[key.slice(2)] = args[index + 1];
  }
  if (!options.manifest) throw new Error('Usage: node scripts/engine-pilot-tier-classify.js --manifest PRIVATE_PATH [--offset N] [--limit N]');
  for (const key of ['offset', 'limit']) {
    if (options[key] !== undefined && !/^(0|[1-9]\d*)$/.test(options[key])) throw new Error(`Invalid ${key}`);
  }
  const offset = Number(options.offset ?? 0);
  const limit = Number(options.limit ?? 200);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > 200) throw new Error('Invalid tier classification host slice');
  return { manifest: options.manifest, offset, limit };
}

async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  const setup = loadTierClassifySetup(options.manifest, env, options);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (await rl.question(`Type ${PHRASE} to continue: `) !== PHRASE) {
      throw new Error('Operator confirmation did not match; no requests were sent');
    }
    return await runTierClassification(setup);
  } finally {
    rl.close();
    closeSetup(setup);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-tier-classify] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs, PHRASE };
