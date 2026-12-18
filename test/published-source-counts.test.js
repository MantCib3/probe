'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const root = path.join(__dirname, '..');
const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
const active = sites.filter(site => !site.defunct);
const manual = active.filter(site => site.undetectable).length;
const counts = { total: active.length, automatic: active.length - manual, manual };

// Only current coverage claims are checked. Dated campaign reports, historical
// blog articles and disposition documents retain their original denominators.
// Social image pixels and their generator are not text claims checked here.
const claims = {
  'index.html': [
    [/across (\d+) functional/g, ['total']],
    [/<span id="siteCount">(\d+)<\/span>/g, ['total']],
    [/<strong id="heroCount">(\d+)<\/strong>/g, ['total']],
  ],
  'script.js': [[/el\.textContent = '(\d+)';/g, ['total']]],
  'script.min.js': [[/textContent="(\d+)"/g, ['total']]],
  'package.json': [[/across (\d+) functional/g, ['total']]],
  'llms.txt': [
    [/across (\d+) functional/g, ['total']],
    [/(\d+) automatic checks and (\d+) manual-only/g, ['automatic', 'manual']],
    [/coverage is (\d+) sources/g, ['total']],
  ],
};

for (const [file, patterns] of Object.entries(claims)) {
  test(`${file} current source claims match the catalogue`, () => {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    const errors = [];
    for (const [pattern, kinds] of patterns) {
      const matches = [...content.matchAll(pattern)];
      if (!matches.length) errors.push(`${file}: no current claim matched ${pattern}`);
      for (const match of matches) {
        kinds.forEach((kind, index) => {
          const claimed = Number(match[index + 1]);
          if (claimed !== counts[kind]) {
            errors.push(`${file}: claimed ${kind} count ${claimed}, computed ${counts[kind]}`);
          }
        });
      }
    }
    assert.deepEqual(errors, []);
  });
}
