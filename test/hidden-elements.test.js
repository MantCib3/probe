'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('hidden attribute wins over class display rules in stylesheet', () => {
  // .toggle-label sets display:flex, which overrides the UA [hidden] rule
  // unless the stylesheet reasserts it. Engine toggle shipped visible live.
  for (const file of ['styles.css', 'styles.min.css']) {
    assert.match(read(file), /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/, file);
  }
});

test('gated engine toggle and paid panel ship hidden in markup', () => {
  const html = read('index.html');
  assert.match(html, /<label class="toggle-label" hidden>\s*<input type="checkbox" id="includeEngineSources">/);
  assert.match(html, /<details id="paid" class="paid-panel" hidden>/);
});
