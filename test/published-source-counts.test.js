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

const claims = {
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
          if (claimed !== counts[kind]) errors.push(`${file}: claimed ${kind} count ${claimed}, computed ${counts[kind]}`);
        });
      }
    }
    assert.deepEqual(errors, []);
  });
}

test('homepage omits source-count clutter and the runtime does not reinsert it', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'script.js'), 'utf8');
  assert.doesNotMatch(html, /id="(?:siteCount|heroCount)"|class="(?:step-count|manual-count)"/);
  assert.doesNotMatch(html, /(?:\d+) automatic · (?:\d+) manual/);
  assert.doesNotMatch(script, /\b(?:automaticCount|manualCount)\b|searchHint\.innerHTML/);
});

test('homepage does not claim the total catalogue is automatically checked', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'index.html'), 'utf8'),
    new RegExp(`checks\\s+${counts.total}\\b`, 'i'));
});
