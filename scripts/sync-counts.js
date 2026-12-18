'use strict';

// Single command to keep every published source count in sync with sites.json.
// Run after adding/removing/retiring a source:  node scripts/sync-counts.js
// CI / pre-commit check (no writes):             node scripts/sync-counts.js --check
//
// Only the exact tokens that test/source-count.test.js validates are rewritten.
// Dated editorial snapshots are not rewritten when the catalogue changes.

const fs = require('node:fs');
const path = require('node:path');
const { activeSourceCounts } = require('../lib/source-counts');

const root = process.env.SYNC_ROOT || path.join(__dirname, '..');
const checkOnly = process.argv.includes('--check');

const staticSites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8')).filter(site => !site.defunct);
const { total, automatic, manual } = activeSourceCounts(staticSites, []);

// [file, [[regex, replacement], ...]]. Each regex matches exactly one published
// token (with the number as plain \d+) so running this is safe and idempotent.
const rules = [
  ['index.html', [
    [/across \d+ functional/g, `across ${total} functional`],
    [/<span id="siteCount">\d+<\/span>/g, `<span id="siteCount">${total}</span>`],
    [/<strong id="heroCount">\d+<\/strong>/g, `<strong id="heroCount">${total}</strong>`],
  ]],
  ['script.js', [[/el\.textContent = '\d+';/g, `el.textContent = '${total}';`]]],
  ['script.min.js', [[/textContent="\d+"/g, `textContent="${total}"`]]],
  ['package.json', [[/across \d+ functional/g, `across ${total} functional`]]],
  ['llms.txt', [
    [/across \d+ functional/g, `across ${total} functional`],
    [/\d+ automatic checks and \d+ manual-only/g, `${automatic} automatic checks and ${manual} manual-only`],
    [/coverage is \d+ sources/g, `coverage is ${total} sources`],
  ]],
];

const changed = [];
for (const [file, replacements] of rules) {
  const filePath = path.join(root, file);
  const original = fs.readFileSync(filePath, 'utf8');
  let updated = original;
  for (const [find, to] of replacements) updated = updated.replace(find, to);
  if (updated !== original) {
    changed.push(file);
    if (!checkOnly) fs.writeFileSync(filePath, updated);
  }
}

if (checkOnly) {
  if (changed.length) {
    console.error(`Source counts out of date (${total}/${automatic}/${manual}) in: ${changed.join(', ')}. Run: node scripts/sync-counts.js`);
    process.exit(1);
  }
  console.log(`Source counts in sync: ${total} total, ${automatic} automatic, ${manual} manual.`);
} else {
  console.log(changed.length
    ? `Updated counts (${total} total / ${automatic} automatic / ${manual} manual) in: ${changed.join(', ')}`
    : `Counts already in sync: ${total}/${automatic}/${manual}.`);
}