'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const script = read('script.js');

test('historical capture cards keep archive provenance while former handles stay concise', () => {
  const archive = {
    payload: { timestamp: '2021-01-01', source: 'Wayback CDX', label: 'capture', tier: 'archive',
      coverage: 'denominator unknown', originalUrl: 'https://example.com/a', archivedUrl: 'https://example.com/archive' },
    provenance: { observedAt: '2026-01-01', sourceUrl: 'https://archive.example/index' }, epistemicState: 'observed',
  };
  const indexed = {
    payload: { source: 'Example', label: 'indexed', coverage: 'denominator unknown', url: 'https://example.com/post' },
    provenance: { observedAt: '2026-01-02', sourceUrl: 'https://index.example/search' }, epistemicState: 'extracted',
  };
  const select = { value: '', options: [], innerHTML: '' };
  const elements = { npArchivePin: select, npArchiveList: {}, npIndexedList: {} };
  const context = vm.createContext({
    URL, $: id => elements[id], pinnedItems: [{ name: 'Profile', url: 'https://example.com/a' }],
    safeCaseUrl: value => value, ensurePinId: () => 'pin', escHtml: value => String(value),
    plainEpistemicState: value => value, displayCoverage: value => value,
    sanitiseArchiveClues: () => [archive], sanitiseTraceClues: () => [indexed],
  });
  vm.runInContext(between(script, 'const HISTORICAL_LIVE_STATE', '\nasync function lookupArchiveClues'), context);
  vm.runInContext('renderArchiveClues()', context);
  assert.match(elements.npArchiveList.innerHTML, /<strong>Capture date: 2021-01-01 · Wayback CDX<\/strong>/);
  assert.match(elements.npIndexedList.innerHTML, /<strong>Source-reported result date: unknown · Example<\/strong>/);
  for (const html of [elements.npArchiveList.innerHTML, elements.npIndexedList.innerHTML]) {
    assert.match(html, /Live state not rechecked for this historical clue\./);
    assert.match(html, /lookup observed:/);
  }
  assert.doesNotMatch(elements.npArchiveList.innerHTML + elements.npIndexedList.innerHTML, /Single origin/,
    'a single returned clue does not warrant an origin warning');
  assert.match(elements.npArchiveList.innerHTML, /handle may now belong to someone else/);
  const originNotice = vm.runInContext('historicalOriginNotice', context);
  assert.equal(originNotice(['https://archive.example/index']), '');
  assert.equal(originNotice(null), '');
  assert.equal(originNotice([null, 'not a URL']), '');
  assert.match(originNotice(['https://archive.example/a', 'https://archive.example/b']), /Single origin/);
  const former = between(script, 'function formerHandleCluesHtml(', '\nfunction stableIdRecheckHtml');
  assert.match(former, /Former handle shown by/);
  assert.match(former, /may now belong to someone else — lead only, not identity proof/);
  assert.doesNotMatch(former, /same person|likelihood|score/i);
  assert.match(script, /deleted\s*:\s*'SOURCE REPORTED DELETED\/SUSPENDED'/);
  assert.match(script, /not proof of deletion/);
  const markdown = between(script, 'function exportMarkdown(', '\nfunction exportAllImages(');
  for (const label of ['Capture date:', 'Source-reported result date:', 'Post date:', 'lookup observed', 'epistemic state',
    'coverage', 'HISTORICAL_LIVE_STATE', 'HISTORICAL_HOLDER_WARNING', 'historicalOriginNotice']) {
    assert.ok(markdown.includes(label), `missing historical export field: ${label}`);
  }
  assert.doesNotMatch(elements.npArchiveList.innerHTML + elements.npIndexedList.innerHTML, /same.person (?:score|percentage|probability)/i);
});

test('historical renderers tolerate absent and malformed clue provenance without changing results', () => {
  const archive = { payload: { source: 'Wayback CDX', label: 'capture', originalUrl: 'https://example.com/a',
    archivedUrl: 'https://example.com/archive' }, epistemicState: 'observed' };
  const indexed = { payload: { source: 'Example', label: 'indexed', url: 'https://example.com/post' },
    epistemicState: 'extracted' };
  const item = { source: 'Forum', timestamp: '2021-01-01', permalink: 'https://example.com/post',
    clue: {}, acquisitionClass: 'first-party' };
  const activity = { coverage: { total: null, returned: 1, label: 'public only' }, items: [item] };
  const pin = { name: 'Profile', username: 'alice', localId: 'pin', url: 'https://example.com/a',
    status: 'found', reasonCodes: ['profile_found'], authoredActivity: activity };
  const results = [pin, { status: 'not_found', reasonCodes: ['profile_not_found'] }];
  const before = JSON.stringify(results);
  const elements = { npArchivePin: { value: '', options: [] }, npArchiveList: {}, npIndexedList: {},
    npDiscoursePinSelect: { value: '' }, npFetchDiscourseActivity: {}, npDiscourseActivityList: {} };
  const context = vm.createContext({
    URL, $: id => elements[id], pinnedItems: [pin], results, discourseActivityPending: false,
    isPinnedDiscourseProfile: () => true, sanitiseAuthoredActivity: () => activity,
    safeCaseUrl: value => /^https:\/\//.test(value || '') ? value : '#',
    safeUrl: value => value || '#', ensurePinId: () => 'pin', escHtml: String,
    plainEpistemicState: value => value || 'unknown', displayCoverage: value => value || 'unknown',
    sanitiseArchiveClues: () => [archive], sanitiseTraceClues: () => [indexed],
    formatObservedAt: value => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : ''),
  });
  vm.runInContext(between(script, 'const HISTORICAL_LIVE_STATE', '\nasync function lookupArchiveClues'), context);
  vm.runInContext(between(script, 'function renderDiscourseActivity()', '\nasync function loadDiscourseActivityConfig'), context);
  for (const provenance of [undefined, null, {}, { sourceUrl: 'javascript:alert(1)', observedAt: {} },
    { sourceUrl: 'javascript:alert(1)', observedAt: 'not a date' }]) {
    archive.provenance = provenance;
    indexed.provenance = provenance;
    item.provenance = provenance;
    item.clue.provenance = provenance;
    const snapshot = JSON.stringify(results);
    context.renderArchiveClues();
    context.renderDiscourseActivity();
    for (const html of [elements.npArchiveList.innerHTML, elements.npIndexedList.innerHTML, elements.npDiscourseActivityList.innerHTML]) {
      assert.match(html, /observed: unknown/i);
      assert.match(html, /origin:? unavailable/i);
      assert.doesNotMatch(html, /href="javascript:|\[object Object\]/);
    }
    assert.match(elements.npDiscourseActivityList.innerHTML, /1 returned items/);
    assert.equal(JSON.stringify(results), snapshot, 'rendering does not alter statuses, reasons or counts');
  }
  delete item.provenance;
  delete item.clue.provenance;
  assert.equal(JSON.stringify(results), before);
});

function between(source, start, end) {
  const startAt = source.indexOf(start);
  assert.notEqual(startAt, -1, `missing start marker: ${start}`);
  const endAt = source.indexOf(end, startAt);
  assert.notEqual(endAt, -1, `missing end marker: ${end}`);
  return source.slice(startAt, endAt);
}

function loadFinishScan() {
  const events = [];
  const progressBarFill = {
    parentElement: { classList: { remove() {} } },
    style: {},
  };
  const context = vm.createContext({
    evtSource: null,
    bulkScan: null,
    scanManualPlanned: null,
    progressBarFill,
    progressStatus: { innerHTML: '', textContent: '' },
    results: [{ status: 'found' }, { status: 'unknown' }, { status: 'blocked' }],
    _cvQueue: [],
    pushCaseEvent: (message, kind) => events.push({ message, kind }),
    setScanAction() {},
    renderPivotSources() {},
    resetScanControls() {},
    runClientVerifyQueue: () => Promise.resolve(),
    document: { getElementById: () => null },
    populateManualPanel() {},
    updateStats() {},
    escHtml: value => String(value),
  });
  const finish = between(script, 'function finishScan(', '\n/* Add sites still');
  vm.runInContext(between(script, 'function isManualLane(', '\nfunction statusEvidenceStrength('), context);
  vm.runInContext(finish, context);
  return { context, events, progressBarFill };
}

test('status pills and filters account for every result without calling unknown not found', () => {
  const statuses = ['found', 'blocked', 'not_found', 'error', 'timeout', 'skipped', 'unknown',
    'auth_required', 'deleted', 'link', 'manual', 'not_checked', 'future_status'];
  const ids = ['statFound', 'statBlocked', 'statNotFound', 'statError', 'statSkipped',
    'statUnknown', 'statManual', 'statAuthRequired', 'statOther'];
  const elements = Object.fromEntries([...ids, 'statChecked', 'statTotal', 'statAutomatic'].map(id => [id, { textContent: '' }]));
  const context = vm.createContext({ ...elements, results: statuses.map(status => ({ status })),
    activeStatusFilter: null, foundOnly: false, scanPlannedTotal: 0, progressBarFill: { style: {} },
    document: { getElementById: () => null } });
  vm.runInContext(between(script, 'function isManualLane(', '\nfunction statusEvidenceStrength('), context);
  vm.runInContext(between(script, 'function statusBucket(', '\n/* ── Main scan'), context);
  context.updateStats(statuses.length, 20);
  assert.equal(ids.reduce((sum, id) => sum + Number(elements[id].textContent), 0), statuses.length);
  assert.equal(elements.statChecked.textContent, statuses.length);
  assert.equal(elements.statTotal.textContent, 20);
  assert.equal(elements.statUnknown.textContent, 1);
  assert.equal(elements.statAuthRequired.textContent, 1);
  assert.equal(elements.statError.textContent, 2);
  assert.equal(elements.statManual.textContent, 1);
  assert.equal(elements.statAutomatic.textContent, statuses.length - 1);
  assert.equal(elements.statOther.textContent, 4);
  for (const status of statuses) {
    const bucket = context.statusBucket(status);
    context.activeStatusFilter = bucket;
    assert.equal(context.statusFilterMatch(status, status === 'manual' ? 'manual' : 'automatic'), true);
    for (const other of statuses.filter(item => context.statusBucket(item) !== bucket)) {
      assert.equal(context.statusFilterMatch(other, other === 'manual' ? 'manual' : 'automatic'), false);
    }
  }
  const html = read('index.html');
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /other statuses, including deleted and link/);
});

test('manual pivot and dork search section is removed from the homepage', () => {
  const startScan = between(script, 'function startScan(', '\n/* ── Email / Phone / Domain scans');
  const finishScan = between(script, 'function finishScan(', '\n/* Add sites still');
  assert.doesNotMatch(startScan, /\brunDorkSearch\s*\(/);
  assert.doesNotMatch(finishScan, /\brunDorkSearch\s*\(/);
  assert.doesNotMatch(read('index.html'), /id="pivots"|id="dorkSearchBtn"|manual pivots/);
});

test('an interrupted scan preserves partial progress and uses a distinct terminal label', async () => {
  const { context, events, progressBarFill } = loadFinishScan();
  vm.runInContext("finishScan('alice', 3, 425, { partial: true });", context);
  await new Promise(setImmediate);

  assert.ok(Number.parseFloat(progressBarFill.style.width) > 0);
  assert.ok(Number.parseFloat(progressBarFill.style.width) < 100);
  assert.match(context.progressStatus.textContent, /Scan interrupted — partial results/);
  assert.match(context.progressStatus.textContent, /3 of 425 sources received/);
  assert.equal(events.at(-1).kind, 'partial');
  assert.match(events.at(-1).message, /interrupted/);
});

test('a server done event retains the completed state', async () => {
  const { context, events, progressBarFill } = loadFinishScan();
  vm.runInContext("finishScan('alice', 425, 425);", context);
  await new Promise(setImmediate);

  assert.equal(progressBarFill.style.width, '100%');
  assert.match(context.progressStatus.innerHTML, /Scan complete/);
  assert.equal(events.at(-1).kind, 'done');
});

test('bulk summary separates manual outcomes from automatic verdicts', async () => {
  const { context } = loadFinishScan();
  const heading = { after(element) { this.summary = element.textContent; } };
  context.document.createElement = () => ({});
  context.bulkScan = { startIndex: 0, index: 0, usernames: ['alice'], batches: [], currentHeading: heading };
  context.scanManualPlanned = 2;
  context.results = [
    { status: 'found' },
    { lane: 'manual', status: 'found', outcome: 'found', attempted: true },
    { lane: 'manual', status: 'manual', outcome: 'not_attempted_deadline', attempted: false },
  ];
  context.finishBulkSearch = () => {};
  vm.runInContext("finishScan('alice', 3, 5)", context);
  assert.match(heading.summary, /Found 1 · Not found 0 · Unknown 0 · Blocked 0 \(of 3 automatic planned\)/);
  assert.match(heading.summary, /Manual-attempted 1\/2: found 1 · blocked 0 · unknown 0 · not attempted \(prohibited\) 0 · not attempted \(deadline\) 1/);
  await new Promise(setImmediate);
});

test('paid pin controls are absent until prepaid capture is enabled', () => {
  const helper = between(script, 'function paidCaptureControlsHtml(', '\nfunction updateNotepad(');
  const context = vm.createContext({});
  vm.runInContext("let paidCaptureEnabled = false; let paidZyteEnabled = false; let paidRecoveryCodeConfigured = false; const paidRecoveryPrompt = 'Create and save a recovery code first.';", context);
  vm.runInContext(helper, context);
  assert.equal(vm.runInContext('paidCaptureControlsHtml(1)', context), '');

  vm.runInContext('paidCaptureEnabled = true;', context);
  const controls = vm.runInContext('paidCaptureControlsHtml(1)', context);
  assert.match(controls, /Capture metadata paid/);
  assert.match(controls, /np-read-limit-select/);
  assert.match(controls, /up to 10 MiB/);
  vm.runInContext('paidRecoveryCodeConfigured = true;', context);
  assert.match(vm.runInContext('paidCaptureControlsHtml(1)', context), /np-capture-shot[^>]*disabled/);
  assert.doesNotMatch(vm.runInContext('paidCaptureControlsHtml(1)', context), /np-capture-meta[^>]*disabled/);
  vm.runInContext('paidZyteEnabled = true;', context);
  assert.doesNotMatch(vm.runInContext('paidCaptureControlsHtml(1)', context), /np-capture-shot[^>]*disabled/);
});

test('paid panel stays hidden until either paid feature flag is enabled', () => {
  const helper = between(script, 'function revealPaidPanelIfEnabled(', '\nfunction paidUsd(');
  const context = vm.createContext({});
  vm.runInContext(helper, context);

  const disabledPanel = { hidden: true };
  assert.equal(vm.runInContext('revealPaidPanelIfEnabled(disabledPanel, { enabled: false, prepaid: { enabled: false } })',
    Object.assign(context, { disabledPanel })), false);
  assert.equal(disabledPanel.hidden, true);

  const prepaidPanel = { hidden: true };
  context.prepaidPanel = prepaidPanel;
  assert.equal(vm.runInContext('revealPaidPanelIfEnabled(prepaidPanel, { enabled: false, prepaid: { enabled: true } })',
    context), true);
  assert.equal(prepaidPanel.hidden, false);
});

test('prepaid switches fail closed and sandbox copy follows payment identity', () => {
  const helper = between(script, 'function paidCheckoutAvailable(', '\nfunction paidUsd(');
  const context = vm.createContext({});
  vm.runInContext(helper, context);
  const prepaid = { enabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true };
  context.config = { sandbox: false, environment: 'staging', prepaid };
  assert.equal(vm.runInContext('paidCheckoutAvailable(config)', context), true);
  assert.equal(vm.runInContext('paidCaptureAvailable(config)', context), true);
  assert.equal(vm.runInContext('paidModePrefix(config)', context), '');
  context.config.sandbox = true;
  assert.match(vm.runInContext('paidModePrefix(config)', context), /Sandbox/);
  for (const flag of ['checkoutEnabled', 'captureEnabled']) {
    prepaid[flag] = false;
    assert.equal(vm.runInContext(flag === 'checkoutEnabled' ? 'paidCheckoutAvailable(config)' : 'paidCaptureAvailable(config)', context), false);
    delete prepaid[flag];
    assert.equal(vm.runInContext(flag === 'checkoutEnabled' ? 'paidCheckoutAvailable(config)' : 'paidCaptureAvailable(config)', context), false);
    prepaid[flag] = true;
  }
  prepaid.zyteEnabled = false;
  assert.equal(vm.runInContext('paidCaptureAvailable(config)', context), true, 'regular capture remains available');
  prepaid.admissionRequired = true;
  prepaid.admissionEnabled = false;
  assert.equal(vm.runInContext('paidCheckoutAvailable(config)', context), true, 'existing admitted sessions may buy');
});

test('country selection does not affect or gate free scans', () => {
  assert.doesNotMatch(script, /navigator\.geolocation/);
  const scanStart = script.indexOf('function initEvents()');
  const scanEnd = script.indexOf('function ', scanStart + 1);
  const scanBlock = script.slice(scanStart, scanEnd);
  assert.doesNotMatch(scanBlock, /paidCountry|country/);
  const packStart = script.indexOf("const pack = await api('pack'");
  assert.ok(packStart >= 0);
  assert.match(script.slice(packStart, packStart + 240), /\bcountry\b/);
});

test('case-file storage disclosure identifies the soft cap and visible failure warning', () => {
  assert.match(read('index.html'), /soft 25-megabyte \(MiB\) target; profile details \(metadata\) can exceed it/);
  assert.match(read('index.html'), /Browser storage failures show a visible warning/);
  assert.match(read('index.html'), /download screenshots separately/);
  assert.match(read('index.html'), /id="npCaseWarning" role="alert"/);
  assert.match(read('privacy.html'), /soft 25 MiB target/);
  assert.match(read('privacy.html'), /do not expire in PROBE/);
});

test('public pages share one stylesheet version and paid markup is prepaid-only', () => {
  const pages = ['index.html', 'privacy.html', 'terms.html', 'roadmap.html',
    ...fs.readdirSync(path.join(root, 'blog')).filter(file => file.endsWith('.html')).map(file => `blog/${file}`)];
  const versions = pages.map(file => {
    const matches = [...read(file).matchAll(/styles\.min\.css\?v=(\d+)/g)];
    assert.equal(matches.length, 1, `${file} should load styles.min.css exactly once`);
    return matches[0][1];
  });
  assert.equal(new Set(versions).size, 1, 'all public pages should use one styles.min.css version');
  assert.equal(versions[0], '43');

  const html = read('index.html');
  const paidPanel = html.slice(html.indexOf('<details id="paid"'), html.indexOf('<div id="turnstileContainerPaid">'));
  assert.match(paidPanel, /Optional paid credits/);
  assert.match(paidPanel, /Terms load with paid configuration/);
  assert.doesNotMatch(paidPanel, /sandbox|postpaid/i);
  assert.match(paidPanel, /href="\/terms"/);
  assert.match(paidPanel, /href="\/privacy"/);
  assert.match(paidPanel, /Australia<\/option>/);
  assert.match(paidPanel, /New Zealand<\/option>/);
  assert.match(paidPanel, /United States<\/option>/);
  assert.match(paidPanel, /<option value="OTHER">Other<\/option>/);
  for (const id of ['paidTerms', 'paidPackTerms']) {
    assert.match(paidPanel, new RegExp(`<details[^>]*>\\s*<summary>[^<]+</summary>\\s*<p id="${id}"`));
  }
  for (const id of ['paidOptIn', 'paidPackConsent']) {
    const label = paidPanel.match(new RegExp(`<label[^>]*><input[^>]*id="${id}"[^>]*>[\\s\\S]*?</label>`))[0];
    for (const href of ['/terms', '/privacy']) {
      assert.ok(label.includes(`href="${href}" target="_blank" rel="noopener"`));
    }
  }
  assert.match(paidPanel, /id="paidPackSummary"/);

  const privacy = read('privacy.html');
  assert.doesNotMatch(privacy, /sandbox|postpaid|AUD financial|allocation/i);
  for (const phrase of ['Zyte', 'Search web', 'HttpOnly', 'SameSite=Strict', 'keyed HMAC hashes',
    'within five business days', 'within 14 days', 'OAIC', 'log retention periods',
    'have not yet been verified']) {
    assert.ok(privacy.includes(phrase), `privacy page should explain ${phrase}`);
  }
});

test('paid terms distinguish disabled controls, test mode and retention', () => {
  const terms = read('terms.html');
  const privacy = read('privacy.html');
  const panel = read('index.html');
  for (const phrase of ['disabled by default', 'invite-only beta', 'without an invite',
    'Stripe test mode', 'no automated change-of-mind refund window',
    'Admission off:', 'Checkout off:', 'Capture off:', 'Hard-source service off:',
    'not automatically extended or refunded', 'operator reconciliation',
    'Not found or Blocked are rejected rather than delivered']) {
    assert.ok(terms.includes(phrase), phrase);
  }
  assert.doesNotMatch(terms, /5–10 business days|within 3 business days|Within 14 days of purchase/);
  for (const phrase of ['stores the claimed hash and guest binding', 'not the raw invite',
    'No automatic purge', 'until an operator purges them',
    'Historical jobs may contain raw usernames', 'server schedules a scrub',
    'job rows remain', 'if the service or scrub is off or fails',
    'removed on a page load after they reach 90 days']) {
    assert.ok(privacy.includes(phrase), phrase);
  }
  assert.match(panel, /disabled unless explicitly enabled by the operator/);
  assert.match(panel, /does not grant separately application-gated elite access/);
  assert.doesNotMatch(read('recover.js'), /Your recovery code still works/);
});

test('not-found and note placeholders meet AA contrast and note fields have visible focus', () => {
  const css = read('styles.css');
  const color = pattern => {
    const match = css.match(pattern);
    assert.ok(match, `missing color matching ${pattern}`);
    return match[1];
  };
  const luminance = hex => {
    const rgb = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  };
  const contrast = hex => {
    const lighter = Math.max(luminance(hex), 1);
    const darker = Math.min(luminance(hex), 1);
    return (lighter + 0.05) / (darker + 0.05);
  };
  const notFound = color(/\.status-badge\.not_found\s*\{\s*color:\s*(#[0-9a-f]{6})/i);
  const titlePlaceholder = color(/\.np-title-input::placeholder\s*\{\s*color:\s*(#[0-9a-f]{6})/i);
  const editorPlaceholder = color(/\.np-editor:empty::before\s*\{[^}]*color:\s*(#[0-9a-f]{6})/i);

  for (const foreground of [notFound, titlePlaceholder, editorPlaceholder]) {
    assert.ok(contrast(foreground) >= 4.5, `${foreground} contrast is below 4.5:1`);
  }
  assert.match(css, /\.np-title-input:focus-visible,\s*\.np-editor:focus-visible\s*\{\s*outline:\s*2px solid/);
  assert.match(css, /@media \(max-width: 600px\)[\s\S]*?#paidControls button \{ width: 100%; min-height: 44px; \}/);
  assert.match(css, /\.side-panel\.detached \.sp-inner \{\s*max-width: min\(640px, calc\(100vw - 16px\)\)/);
  assert.match(css, /#paidTerms,\s*#paidPackTerms\s*\{[^}]*border:[^}]*color:\s*var\(--muted/s);
  assert.match(css, /#paidControls label:not\(:has\(input\[type="checkbox"\]\)\)\s*\{\s*display:\s*grid/);
  assert.match(css, /#paidControls label:has\(input\[type="checkbox"\]\)\s*\{\s*display:\s*inline-flex;[^}]*gap:/);
});
