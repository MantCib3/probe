'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const cheerio = require('../lib/html-query');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('pivot and spelling-lead panels are removed; matching words and pictures take their place', () => {
  const $ = cheerio.load(read('index.html'));
  assert.equal($('#pivots, #npPivotLeads, #npResolveLinkSelect').length, 0);
  assert.equal($('#usernameVariantsDisclosure, #usernameVariantsButton').length, 0);
  assert.equal($('#bulkUsernames, #bulkScanBtn').length, 0);
  assert.equal($('#searchBox input').length, 1);
  assert.equal($('#npContentClues').length, 0);
  assert.equal($('#npContentCluesList').length, 1);
  assert.equal($('#npCompareAvatars').length, 1);
  assert.doesNotMatch($.text(), /\b372\b|\b52\b/);
});

test('bulk search advertises its three-username cap and removed pivot leads stay out of exports', () => {
  const html = read('index.html');
  const script = read('script.js');
  assert.doesNotMatch(html, /Bulk search \(up to 3 usernames\)/);
  assert.match(html, /Up to 3 usernames, comma-separated/);
  assert.doesNotMatch(script, /## Pivot leads/);
  assert.match(script, /Up to 3 usernames at a time/);
});
