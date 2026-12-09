'use strict';

const readline = require('node:readline/promises');
const { operatorRun } = require('../lib/engine-pilot-pivot');

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!['--batch', '--manifest'].includes(key) || index + 1 >= args.length ||
        options[key.slice(2)] !== undefined) throw new Error('Invalid pivot options');
    options[key.slice(2)] = args[index + 1];
  }
  if (options.batch !== 'pivot' || !options.manifest) {
    throw new Error('Usage: node scripts/engine-pilot-pivot.js --batch pivot --manifest PRIVATE_PATH');
  }
  return options;
}

async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(JSON.stringify(await operatorRun(options.batch, options.manifest, env,
      prompt => rl.question(prompt))));
  } finally { rl.close(); }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-pivot] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs };
