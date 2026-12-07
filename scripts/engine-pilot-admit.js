'use strict';

const readline = require('node:readline/promises');
const { operatorRun } = require('../lib/engine-pilot-admission');

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!['--batch', '--manifest', '--candidate'].includes(key) ||
        index + 1 >= args.length || options[key.slice(2)] !== undefined) {
      throw new Error(`Unknown, duplicate, or incomplete option: ${key}`);
    }
    options[key.slice(2)] = args[index + 1];
  }
  if (!['small', 'full'].includes(options.batch) || !options.manifest || !options.candidate) {
    throw new Error('Usage: node scripts/engine-pilot-admit.js --batch small|full --manifest PRIVATE_PATH --candidate PRIVATE_ID');
  }
  return options;
}

async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await operatorRun(options.batch, options.manifest, options.candidate,
      env, prompt => rl.question(prompt));
    console.log(JSON.stringify(result, null, 2));
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-admit] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs };
