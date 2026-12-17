'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { auditSources } = require('../scripts/source-signal-audit');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const { active, automatic, manual } = auditSources(JSON.parse(read('sites.json')));
const counts = { active, automatic, manual };

// Only current claims are included. Dated campaign articles, disposition records,
// and historical social cards retain their original denominators.
// Each pattern checks every occurrence, including metadata and duplicated text.
const claims = {
  'index.html': [
    [/across (\d+) functional/g, ['active'], 4],
    [/<span id="siteCount">(\d+)<\/span>/g, ['active'], 1],
    [/<strong id="heroCount">(\d+)<\/strong>/g, ['active'], 1],
  ],
  'script.js': [[/el\.textContent = '(\d+)';/g, ['active'], 1]],
  'script.min.js': [[/textContent="(\d+)"/g, ['active'], 1]],
  'package.json': [[/across (\d+) functional/g, ['active'], 1]],
  'llms.txt': [
    [/across (\d+) functional/g, ['active'], 1],
    [/Maintaining (\d+) sources/g, ['active'], 1],
    [/(\d+) automatic checks and (\d+) manual-only/g, ['automatic', 'manual'], 2],
    [/coverage is (\d+) sources/g, ['active'], 1],
  ],
  'roadmap.html': [
    [/(\d+) active sources: (\d+) automatic checks and (\d+) deliberate manual-only/g, ['active', 'automatic', 'manual'], 1],
  ],
  'blog/index.html': [
    [/(\d+) active sources: (\d+) automatic checks and (\d+) manual-only links/g, ['active', 'automatic', 'manual'], 2],
    [/its (\d+) functional/g, ['active'], 2],
    [/Maintaining (\d+) Active Sources/g, ['active'], 2],
    [/<strong>(\d+)<\/strong>\s*<span>active sources we regularly check/g, ['active'], 1],
  ],
  'blog/maintaining-a-source-catalog.html': [
    [/Maintaining (\d+) Active Sources/g, ['active'], 5],
    [/maintains (\d+) functional/g, ['active'], 1],
    [/Maintaining (\d+) active sources: (\d+) automatic checks and (\d+) manual-only links/g, ['active', 'automatic', 'manual'], 2],
    [/<strong>(\d+)<\/strong><span>functional/g, ['active'], 1],
    [/<strong>(\d+)<\/strong><span>automatic/g, ['automatic'], 1],
    [/<strong>(\d+)<\/strong><span>manual/g, ['manual'], 1],
    [/currently has (\d+) automatic sources and (\d+) that must be opened manually, for (\d+) functional/g, ['automatic', 'manual', 'active'], 1],
  ],
  'social/render-cards.js': [
    [/title: 'MAINTAINING<br>(\d+) ACTIVE<br>SOURCES'/g, ['active'], 1],
    [/metric: '(\d+)', metricLabel: 'ACTIVE SOURCES'/g, ['active'], 2],
    [/stats: \[\['(\d+)', 'AUTOMATIC'\], \['(\d+)', 'MANUAL ONLY'\]\]/g, ['automatic', 'manual'], 2],
  ],
};

for (const [file, patterns] of Object.entries(claims)) {
  test(`${file} current source claims match the catalogue`, () => {
    const content = read(file);
    for (const [pattern, kinds, minimum] of patterns) {
      const matches = [...content.matchAll(pattern)];
      assert.ok(matches.length >= minimum, `${file}: expected at least ${minimum} claims matching ${pattern}, found ${matches.length}`);
      for (const match of matches) {
        kinds.forEach((kind, index) => {
          const claimed = Number(match[index + 1]);
          assert.equal(claimed, counts[kind],
            `${file}: claimed ${kind} count ${claimed}, computed ${counts[kind]}`);
        });
      }
    }
  });
}
