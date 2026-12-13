'use strict';

const fs = require('node:fs');
const { suppressionDigest } = require('../lib/suppression');

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: suppression-hash [--source sourceId] [username]\nUse stdin to avoid keeping usernames in shell history.');
    return;
  }
  let source;
  const index = args.indexOf('--source');
  if (index !== -1) {
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error('A source ID is required.');
    source = args[index + 1];
    args.splice(index, 2);
  }
  if (args.length > 1 || args.some(arg => arg.startsWith('--'))) throw new Error('Invalid arguments.');
  if (!process.env.SUPPRESSION_HMAC_KEY) throw new Error('SUPPRESSION_HMAC_KEY is required.');
  const username = args.length ? args[0] : fs.readFileSync(0, 'utf8');
  if (!username.trim()) throw new Error('A username is required.');
  process.stdout.write(`${suppressionDigest(process.env.SUPPRESSION_HMAC_KEY, username, source)}\n`);
}

try { main(); }
catch (error) { console.error(`[suppression-hash] ${error.message}`); process.exitCode = 1; }
