'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const cheerio = require('cheerio');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('research tools share a panel with manual pivots before search engines', () => {
  const $ = cheerio.load(read('index.html'));
  const shell = $('#researchBody .pivot-shell');
  assert.equal(shell.length, 1);
  assert.deepEqual(shell.children().map((_, el) => $(el).attr('class')).get(),
    ['pivot-combined', 'dork-column']);
  assert.equal(shell.find('.pivot-combined h3').text(), 'Check by hand (manual pivots)');
  assert.equal(shell.find('.dork-column h3').text(), 'Search engines');
  for (const id of ['pivotList', 'dorkTabs', 'dorkSearchBtn', 'dorkStatus', 'dorkResultsList']) {
    assert.equal(shell.find(`#${id}`).length, 1, id);
  }
});

test('pivot panel stays unscrolled with a responsive divider and usable links', () => {
  const $ = cheerio.load(read('index.html'));
  const css = read('styles.css');
  const rule = selector => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `missing ${selector}`);
    return match[1];
  };
  assert.match(rule('.pivot-shell'), /border:\s*1px solid var\(--border\)/);
  assert.match(rule('.pivot-shell'), /border-radius:\s*var\(--radius\)/);
  assert.match(rule('.pivot-shell'), /margin:\s*1rem auto 0/);
  assert.doesNotMatch(rule('.pivot-combined'), /(?:max-height|overflow)\s*:/);
  assert.match(rule('.dork-column'), /border-left:\s*1px solid var\(--border\)/);
  assert.match(css, /@media \(max-width: 900px\)\s*\{[\s\S]*?\.pivot-shell\s*\{\s*flex-direction:\s*column/);
  assert.match(css, /\.dork-column\s*\{\s*border-left:\s*0;\s*border-top:\s*1px solid var\(--border\)/);
  assert.match(rule('.wmn-source-link'), /min-width:\s*24px/);
  assert.match(rule('.wmn-source-link'), /min-height:\s*24px/);
  assert.equal($('#npResolveLinkSelect').length, 1);
  assert.match($('#npPivotLeads').text(), /select one link and confirm/i);
  assert.match($('#npPivotLeads').text(), /no scans run automatically or in bulk/i);

  const script = read('script.js');
  const list = { innerHTML: '' };
  const context = vm.createContext({
    $: () => list, lastScannedTarget: '', safeUrl: value => value, escHtml: value => value,
  });
  const start = script.indexOf('const PIVOT_SOURCES =');
  const end = script.indexOf('\n/* ── Dork results', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(`${script.slice(start, end)}\nrenderPivotSources();`, context);
  assert.equal(cheerio.load(list.innerHTML)('.wmn-source-link').length, 11);
});
