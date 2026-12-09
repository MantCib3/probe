'use strict';

const readline = require('node:readline/promises');
const { operatorRun, MAX_SLICE_SIZE } = require('../lib/engine-pilot-pivot-full');

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!['--batch', '--manifest', '--offset', '--limit'].includes(key) ||
        index + 1 >= args.length || options[key.slice(2)] !== undefined) {
      throw new Error(`Unknown, duplicate, or incomplete option: ${key}`);
    }
    options[key.slice(2)] = args[index + 1];
  }
  if (options.batch !== 'pivot-full' || !options.manifest) {
    throw new Error('Usage: node scripts/engine-pilot-pivot-full.js --batch pivot-full --manifest PRIVATE_PATH [--offset N] [--limit N]');
  }
  for (const key of ['offset', 'limit']) {
    if (options[key] !== undefined && !/^(0|[1-9]\d*)$/.test(options[key])) {
      throw new Error(`Invalid ${key}`);
    }
  }
  options.offset = Number(options.offset ?? 0);
  options.limit = Number(options.limit ?? MAX_SLICE_SIZE);
  if (!Number.isSafeInteger(options.offset) || !Number.isSafeInteger(options.limit) ||
      options.limit < 1 || options.limit > MAX_SLICE_SIZE) throw new Error('Invalid host slice');
  return options;
}

async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await operatorRun(options.batch, options.manifest, env,
      prompt => rl.question(prompt), { offset: options.offset, limit: options.limit });
    console.log(JSON.stringify({ ...result, offset: options.offset, limit: options.limit }));
  } finally { rl.close(); }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-pivot-full] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs };
