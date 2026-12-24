'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const exceptions = {
  'styles.css': {
    '.session-dot': '50%',
    '.hamburger': '50%',
    '.hamburger span': '999px',
    '#scanBtn': '0',
    '#nameScanBtn': '0',
    '.quick-pill': '999px',
    '.result-card::before': 'var(--radius) 0 0 var(--radius)',
    '.status-badge': '50%',
    '.status-badge::before': '50%',
    '.profile-avatar': '50%',
    '.pivot-tab, .dork-tab': '999px',
    '.manual-check-count': '999px',
    '.fab': '50%',
    '.side-panel[data-edge="right"] .sp-tab': 'var(--radius) 0 0 var(--radius)',
    '.side-panel[data-edge="left"] .sp-tab': '0 var(--radius) var(--radius) 0',
    '.side-panel[data-edge="top"] .sp-tab': '0 0 var(--radius) var(--radius)',
    '.side-panel[data-edge="bottom"] .sp-tab': 'var(--radius) var(--radius) 0 0',
    '.side-panel[data-edge="right"] .sp-inner': 'var(--radius) 0 0 var(--radius)',
    '.side-panel[data-edge="left"] .sp-inner': '0 var(--radius) var(--radius) 0',
    '.side-panel[data-edge="top"] .sp-inner': '0 0 var(--radius) var(--radius)',
    '.side-panel[data-edge="bottom"] .sp-inner': 'var(--radius) var(--radius) 0 0',
    '.sp-detach-bar': 'var(--radius) var(--radius) 0 0',
    '.np-drag-bar': 'var(--radius) var(--radius) 0 0',
    '.np-cluster-badge, .np-handling-badge': '999px',
  },
  'editorial.css': {
    '.legend-dot': '50%',
    '.roadmap-stop::before': '50%',
  },
};

test('rectangular corners use the search-bar radius token', () => {
  const styles = read('styles.css');
  assert.match(styles, /:root\s*\{[^}]*--radius\s*:\s*6px\s*;/);
  assert.match(styles, /\.search-box\s*\{[^}]*border-radius\s*:\s*var\(--radius\)\s*;/);

  for (const [file, allowed] of Object.entries(exceptions)) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal((css.match(/--radius\s*:/g) || []).length, file === 'styles.css' ? 1 : 0, file);
    for (const [, rawSelector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = rawSelector.trim().replace(/\s+/g, ' ');
      for (const [, property, rawValue] of body.matchAll(/(?:^|;)\s*(border(?:-[\w-]+)?-radius)\s*:\s*([^;}]*)/g)) {
        const value = rawValue.trim().replace(/\s*!important\s*$/, '');
        assert.ok(
          value === 'var(--radius)' || (property === 'border-radius' && value === allowed[selector]),
          `${file}: ${selector} has unexpected ${property}: ${rawValue.trim()}`,
        );
      }
    }
  }
});
