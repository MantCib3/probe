'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function load() {
  const elements = {};
  for (const id of ['statChecked', 'statTotal', 'statFound', 'statBlocked', 'statNotFound', 'statSkipped',
    'statError', 'statUnknown', 'statManual', 'statAutomatic', 'statAuthRequired', 'statOther']) {
    elements[id] = { textContent: '' };
  }
  elements.usernameInput = { value: 'alice' };
  elements.progressBarFill = { style: {} };
  elements.resultsGrid = {};
  const context = vm.createContext({
    URL,
    document: {
      getElementById: id => elements[id] || null,
      addEventListener() {},
      createElement: () => ({ dataset: {}, style: {} }),
    },
  });
  for (const file of ['client/util.js', 'client/profile-fields.js', 'client/profile-model.js',
    'client/analyst-core.js', 'script.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  return { context, elements };
}

const fixtures = [
  { name: 'Auto', status: 'found', reasonCodes: ['site_positive_message'], evidenceStrengthBucket: 'strong',
    evidenceStrengthReason: 'Account marker matched', url: 'https://auto.example/alice' },
  { name: 'Found', lane: 'manual', status: 'found', outcome: 'found', attempted: true,
    attemptedAt: '2026-01-01T00:00:00Z', statusCode: 200, finalUrl: 'https://found.example/alice',
    reason: 'Identity marker matched', url: 'https://found.example/alice',
    marker: 'manual_identity_marker', identityMarker: 'json_exact_handle', sourceNeedsFix: false,
    profile: { name: 'Alice Fixture', bio: 'Synthetic profile biography', followers: 42 } },
  { name: 'Blocked', lane: 'manual', status: 'blocked', outcome: 'blocked', attempted: true,
    statusCode: 403, reason: 'Access denied', url: 'https://blocked.example/alice',
    sourceNeedsFix: true, captureMetadata: { title: 'Access denied', description: 'Challenge page' } },
  { name: 'Unknown', lane: 'manual', status: 'unknown', outcome: 'unknown', attempted: true,
    reason: 'No marker', url: 'https://unknown.example/alice',
    captureMetadata: { title: '<Unknown page>', description: 'Public page summary', ogTitle: 'OG heading' },
    profile: { name: 'Unconfirmed identity' } },
  { name: 'Prohibited', lane: 'manual', status: 'manual', outcome: 'not_attempted_prohibited', attempted: false,
    statusCode: 0, reason: 'Robots prohibited request', url: 'https://prohibited.example/alice' },
  { name: 'Deadline', lane: 'manual', status: 'manual', outcome: 'not_attempted_deadline', attempted: false,
    reason: 'Scan deadline reached', url: 'https://deadline.example/alice' },
];

test('manual lanes preserve observations, filter by outcome, and keep counts disjoint', () => {
  const { context, elements } = load();
  context.fixtures = fixtures;
  vm.runInContext('results = fixtures.map(scanResultFromMessage); updateStats(6, 9)', context);
  assert.equal(elements.statTotal.textContent, 9);
  assert.equal(elements.statAutomatic.textContent, 1);
  assert.equal(elements.statFound.textContent, 1);
  assert.equal(elements.statBlocked.textContent, 0);
  assert.equal(elements.statUnknown.textContent, 0);
  assert.equal(elements.statManual.textContent, 5);
  assert.match(vm.runInContext('manualSummary(results)', context),
    /Manual-attempted 3\/5: found 1 · blocked 1 · unknown 1 · not attempted \(prohibited\) 1 · not attempted \(deadline\) 1/);
  for (const fixture of fixtures.slice(1)) {
    context.fixture = fixture;
    const card = vm.runInContext('makeCard(scanResultFromMessage(fixture))', context);
    assert.equal(card.dataset.lane, 'manual');
    assert.match(card.innerHTML, /Attempted: (yes|no)/);
    assert.match(card.innerHTML, /Attempted at:|HTTP status:|Final URL:|Outcome:|Reason:/);
    assert.ok(card.innerHTML.includes(fixture.reason));
    assert.ok(card.innerHTML.includes(`href="${fixture.url}"`));
    if (fixture.name === 'Found') {
      assert.match(card.innerHTML, /Alice Fixture/);
      assert.match(card.innerHTML, /Synthetic profile biography/);
      assert.match(card.innerHTML, /42 followers/);
      assert.match(card.innerHTML, /&quot;marker&quot;: &quot;manual_identity_marker&quot;/);
      assert.match(card.innerHTML, /&quot;identityMarker&quot;: &quot;json_exact_handle&quot;/);
      assert.match(card.innerHTML, /&quot;sourceNeedsFix&quot;: false/);
    }
    if (fixture.name === 'Prohibited') assert.match(card.innerHTML, /HTTP status: n\/a/);
    if (fixture.name === 'Blocked') assert.match(card.innerHTML.split('<details')[0], /Challenge page/);
    if (fixture.name === 'Unknown') {
      const visible = card.innerHTML.split('<details')[0];
      assert.match(visible, /Returned page metadata \(not identity confirmation\)/);
      assert.match(visible, /&lt;Unknown page&gt;/);
      assert.match(visible, /Public page summary/);
      assert.match(visible, /OG heading/);
      assert.doesNotMatch(visible, /Unconfirmed identity/);
    }
    assert.equal(vm.runInContext(`activeStatusFilter = null; foundOnly = true; statusFilterMatch(${JSON.stringify(fixture.status)}, 'manual')`, context), fixture.status === 'found');
    assert.equal(vm.runInContext(`activeStatusFilter = 'found'; statusFilterMatch(${JSON.stringify(fixture.status)}, 'manual')`, context), false);
    assert.equal(vm.runInContext(`activeStatusFilter = 'manual'; statusFilterMatch(${JSON.stringify(fixture.status)}, 'manual')`, context), true);
  }
});

test('found-only and category filters update native card visibility; manual filter remains available', () => {
  const { context } = load();
  const cards = [
    { dataset: { status: 'found', lane: 'automatic', category: 'social' } },
    { dataset: { status: 'found', lane: 'manual', category: 'social' } },
    { dataset: { status: 'blocked', lane: 'manual', category: 'social' } },
    { dataset: { status: 'found', lane: 'automatic', category: 'gaming' } },
  ];
  for (const card of cards) card.classList = { contains: () => false, toggle: (_name, value) => { card.classHidden = value; } };
  context.cards = cards;
  vm.runInContext(`resultsGrid.querySelectorAll = () => cards; activeStatusFilter = null; foundOnly = true;
    activeFilter = 'social'; applyFilters()`, context);
  assert.deepEqual(cards.map(card => card.hidden), [false, false, true, true]);
  assert.deepEqual(cards.map(card => card.classHidden), [false, false, true, true]);
  vm.runInContext(`activeStatusFilter = 'manual'; applyFilters()`, context);
  assert.deepEqual(cards.map(card => card.hidden), [true, false, false, true]);
  vm.runInContext(`activeStatusFilter = null; foundOnly = false; activeFilter = 'all'; applyFilters()`, context);
  assert.deepEqual(cards.map(card => card.hidden), [false, false, false, false]);
});

test('compact manual summary and optional pills reflect separate lane counts', () => {
  const { context, elements } = load();
  elements.manualCountSummary = {};
  for (const id of ['statError', 'statSkipped', 'statAuthRequired', 'statOther']) {
    elements[id].parentElement = { hidden: false, dataset: {} };
  }
  context.fixtures = fixtures;
  vm.runInContext('results = fixtures.map(scanResultFromMessage); plannedManualTotal = 5; updateStats(6, 9)', context);
  assert.equal(elements.manualCountSummary.textContent,
    'Manual attempted 3/5 · 1 found · 1 blocked · 1 unknown · 1 prohibited · 1 deadline');
  assert.equal(elements.manualCountSummary.hidden, false);
  for (const id of ['statError', 'statSkipped', 'statAuthRequired', 'statOther']) assert.equal(elements[id].parentElement.hidden, true);
  vm.runInContext(`results.push({status:'error'}, {status:'skipped'}, {status:'auth_required'}, {status:'deleted'}); updateStats()`, context);
  for (const id of ['statError', 'statSkipped', 'statAuthRequired', 'statOther']) assert.equal(elements[id].parentElement.hidden, false);
  elements.statError.parentElement.dataset.statusFilter = 'error';
  elements.statError.parentElement.classList = { remove: () => {} };
  vm.runInContext(`activeStatusFilter = 'error'; results = []; applyFilters = () => { globalThis.filtersApplied = true; }; updateStats()`, context);
  assert.equal(vm.runInContext('activeStatusFilter', context), null);
  assert.equal(context.filtersApplied, true);
});

test('found-only checkbox precedes categories and optional zero pills start hidden', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /id="foundOnlyToggle" checked/);
  assert.ok(html.indexOf('id="foundOnlyToggle"') < html.indexOf('id="filterCategories"'));
  for (const filter of ['error', 'skipped', 'auth_required', 'other']) {
    assert.match(html, new RegExp(`<button[^>]*data-status-filter="${filter}"[^>]*\\shidden>`));
  }
});

test('exports retain manual attempt data and grades while automatic totals stay separate', () => {
  const { context } = load();
  context.fixtures = fixtures;
  vm.runInContext(`results = fixtures.map(scanResultFromMessage); scanPlannedTotal = 9;
    ensureCurrentCaseId = () => 'case'; downloadText = text => { globalThis.output = text; }; exportJson()`, context);
  const payload = JSON.parse(context.output);
  assert.equal(payload.totals.planned, 9);
  assert.equal(payload.totals.found, 1);
  assert.equal(payload.totals.manual, 5);
  assert.equal(payload.totals.manualOutcomes.attempted, 3);
  assert.equal(payload.results[1].attemptedAt, '2026-01-01T00:00:00Z');
  assert.equal(payload.results[1].finalUrl, 'https://found.example/alice');
  assert.equal(payload.results[1].marker, 'manual_identity_marker');
  assert.equal(payload.results[1].identityMarker, 'json_exact_handle');
  assert.equal(payload.results[1].sourceNeedsFix, false);
  assert.equal(payload.results[2].sourceNeedsFix, true);
  assert.equal(payload.results[4].reason, 'Robots prohibited request');
  assert.equal(payload.results[3].captureMetadata.title, '<Unknown page>');
  assert.equal(payload.results[0].evidenceStrengthBucket, 'strong');
  const csv = vm.runInContext('buildCsvRows(results)', context);
  assert.match(csv, /Attempted at,HTTP status,Final URL,Outcome,Attempt reason/);
  assert.match(csv, /not_attempted_prohibited/);
  assert.match(csv, /Public page summary/);
  vm.runInContext('exportJsonFound()', context);
  assert.deepEqual(JSON.parse(context.output).results.map(r => r.name), ['Auto']);
});

test('manual denominator and unattempted categories remain explicit', () => {
  const { context } = load();
  const summary = vm.runInContext(`manualSummary([
    ...Array.from({ length: 49 }, () => ({ lane:'manual', status:'found', attempted:true })),
    ...Array.from({ length: 7 }, () => ({ lane:'manual', status:'manual', attempted:false, outcome:'not_attempted_prohibited' }))
  ], 56)`, context);
  assert.equal(summary, 'Manual-attempted 49/56: found 49 · blocked 0 · unknown 0 · not attempted (prohibited) 7');
  assert.match(vm.runInContext(`manualSummary([{lane:'manual', status:'manual', attempted:false}], 1)`, context),
    /not attempted \(other\) 1/);
  const robots = vm.runInContext(`manualSummary([
    {lane:'manual', status:'manual', attempted:false, outcome:'not_attempted_robots_unverified', reason:'Robots policy could not be verified'},
    {lane:'manual', status:'manual', attempted:false, reason:'Robots policy could not be verified'}
  ], 2)`, context);
  assert.match(robots, /not attempted \(prohibited\) 0 · not attempted \(robots unverified\) 1 · not attempted \(other\) 1/);
  const counts = JSON.parse(vm.runInContext(`JSON.stringify(manualCounts([
    {lane:'manual', status:'manual', attempted:false, outcome:'not_attempted_robots_unverified'}
  ]))`, context));
  assert.equal(counts.robotsUnverified, 1);
  assert.equal(counts.notAttempted, 0);
  assert.match(vm.runInContext(`manualSummary([
    {lane:'manual', status:'manual', attempted:false, reason:'Automation prohibited by the source'}
  ], 1)`, context), /not attempted \(prohibited\) 1/);
});

test('plain signals replace grade sentences and caution only weak found signals', () => {
  const { context } = load();
  context.fixtures = [
    { status: 'found', reasonCodes: ['site_positive_message'], evidenceStrengthBucket: 'strong', evidenceStrengthReason: 'Account marker matched' },
    { status: 'found', reasonCodes: ['site_status_code_200'], evidenceStrengthBucket: 'weak', evidenceStrengthReason: 'Only HTTP 200' },
    { status: 'not_found', reasonCodes: ['http_404'], evidenceStrengthBucket: 'strong', evidenceStrengthReason: 'HTTP 404' },
  ];
  const descriptions = JSON.parse(vm.runInContext('JSON.stringify(fixtures.map(signalDescription))', context));
  assert.deepEqual(descriptions, ['Account marker matched', 'Only HTTP 200 This alone does not confirm an account.', 'HTTP 404']);
  const html = vm.runInContext(`makeCard({ ...fixtures[0], name: 'Example', category: 'social' }).innerHTML`, context);
  assert.match(html, /Account marker matched/);
  assert.doesNotMatch(html, /Evidence strength: strong/);
  const marked = vm.runInContext(`scanResultFromMessage({
    name: 'Threads', status: 'found', reasonCodes: ['site_expected_status'],
    evidenceSignal: 'threads_og_type_profile', evidenceStrengthBucket: 'strong',
    evidenceStrengthReason: 'The profile marker matched'
  })`, context);
  context.marked = marked;
  assert.equal(marked.evidenceSignal, 'threads_og_type_profile');
  assert.equal(vm.runInContext('signalDescription(marked)', context), 'The profile marker matched');
  assert.equal(vm.runInContext('exportScanResult(marked).evidenceSignal', context), 'threads_og_type_profile');
  const meta = vm.runInContext(`makeCard({ name:'Meta-Wiki (Wikimedia)', status:'found',
    reasonCodes:['site_expected_status'], evidenceStrengthBucket:'weak',
    evidenceStrengthReason:'Only the expected HTTP status, no profile content matched' }).innerHTML`, context);
  const visible = meta.split('<details')[0];
  assert.match(visible, /Only the expected HTTP status, no profile content matched This alone does not confirm an account\./);
  assert.doesNotMatch(visible, /Evidence strength:/);
  assert.equal((visible.match(/This alone does not confirm an account/g) || []).length, 1);
  const ig = vm.runInContext(`signalDescription({status:'unknown', reasonCodes:['instagram_profile_identity_unconfirmed'],
    evidenceStrengthReason:'The check could not decide, no evidence either way'})`, context);
  assert.match(ig, /Instagram did not confirm.*requested username/);
});
