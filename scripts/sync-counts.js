'use strict';

// Single command to keep every published source count in sync with sites.json.
// Run after adding/removing/retiring a source:  node scripts/sync-counts.js
// CI / pre-commit check (no writes):             node scripts/sync-counts.js --check
//
// Only the exact tokens that test/source-count.test.js validates are rewritten.
<<<<<<< HEAD
// Dated editorial snapshots are not rewritten when the catalogue changes.
=======
// Deliberately historical write-ups are never touched.
>>>>>>> origin/main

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
    [/across \d+ sources automatically, with \d+ more manual-check links/g,
      `across ${automatic} sources automatically, with ${manual} more manual-check links`],
    [/<span id="siteCount">\d+<\/span>/g, `<span id="siteCount">${automatic}</span>`],
    [/<strong id="heroCount">\d+<\/strong>/g, `<strong id="heroCount">${automatic}</strong>`],
    [/<span class="step-count">\d*<\/span>/g, `<span class="step-count">${automatic}</span>`],
    [/<span class="manual-count">\d+<\/span>/g, `<span class="manual-count">${manual}</span>`],
    [/<strong class="manual-count">\d+<\/strong>/g, `<strong class="manual-count">${manual}</strong>`],
  ]],
  ['script.js', [
    [/document\.querySelectorAll\('#heroCount, #siteCount, \.step-count'\)\.forEach\(el => \{\s*el\.textContent = '\d+';/g,
      match => match.replace(/'\d+';$/, `'${automatic}';`)],
    [/document\.querySelectorAll\('\.manual-count'\)\.forEach\(el => \{\s*el\.textContent = '\d+';/g,
      match => match.replace(/'\d+';$/, `'${manual}';`)],
  ]],
  ['script.min.js', [
    [/document\.querySelectorAll\("#heroCount, #siteCount, \.step-count"\)\.forEach\(e=>\{e\.textContent="\d+"/g,
      match => match.replace(/"\d+"$/, `"${automatic}"`)],
    [/document\.querySelectorAll\("\.manual-count"\)\.forEach\(e=>\{e\.textContent="\d+"/g,
      match => match.replace(/"\d+"$/, `"${manual}"`)],
  ]],
  ['package.json', [[/across \d+ functional/g, `across ${total} functional`]]],
  ['llms.txt', [
    [/across \d+ functional/g, `across ${total} functional`],
    [/\d+ automatic checks and \d+ manual-only/g, `${automatic} automatic checks and ${manual} manual-only`],
    [/coverage is \d+ sources/g, `coverage is ${total} sources`],
  ]],
<<<<<<< HEAD
=======
  ['roadmap.html', [
    [/\d+ active sources: \d+ automatic checks and \d+ deliberate/g, `${total} active sources: ${automatic} automatic checks and ${manual} deliberate`],
  ]],
  ['blog/index.html', [
    [/with \d+ active sources: \d+ automatic checks and \d+ manual-only links/g,
      `with ${total} active sources: ${automatic} automatic checks and ${manual} manual-only links`],
    [/with \d+ active sources/g, `with ${total} active sources`],
    [/its \d+ functional/g, `its ${total} functional`],
    [/Maintaining \d+ Active Sources/g, `Maintaining ${total} Active Sources`],
    // Only the hero metric <strong>N</strong> immediately before this span.
    [/<strong>\d+<\/strong>(?=\s*<span>active sources we regularly check)/g, `<strong>${total}</strong>`],
  ]],
  ['blog/maintaining-a-source-catalog.html', [
    [/Maintaining \d+ active sources: \d+ automatic checks and \d+ manual-only links/g,
      `Maintaining ${total} active sources: ${automatic} automatic checks and ${manual} manual-only links`],
    [/Maintaining \d+ Active Sources/g, `Maintaining ${total} Active Sources`],
    [/maintains \d+ functional/g, `maintains ${total} functional`],
    [/<strong>\d+<\/strong><span>functional/g, `<strong>${total}</strong><span>functional`],
    [/<strong>\d+<\/strong><span>automatic/g, `<strong>${automatic}</strong><span>automatic`],
    [/<strong>\d+<\/strong><span>manual/g, `<strong>${manual}</strong><span>manual`],
    [/currently has \d+ automatic sources and \d+ that must be opened manually, for \d+ functional/g,
      `currently has ${automatic} automatic sources and ${manual} that must be opened manually, for ${total} functional`],
  ]],
>>>>>>> origin/main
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