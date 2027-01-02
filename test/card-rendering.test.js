'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadScript(filename) {
  const pivotList = { innerHTML: '' };
  const evidencePanel = { textContent: '' };
  const usernameInput = { value: 'alice' };
  const scanButton = {
    attributes: {},
    classList: { toggle: (name, active) => { scanButton.done = active; } },
    setAttribute: (name, value) => { scanButton.attributes[name] = value; },
  };
  const context = vm.createContext({
    URL,
    document: {
      getElementById: id => id === 'cancelBtn' ? scanButton : id === 'pivotList' ? pivotList
        : id === 'evidencePanel' ? evidencePanel : id === 'usernameInput' ? usernameInput : null,
      addEventListener: () => {},
      createElement: () => ({ dataset: {}, style: {} }),
    },
  });
  if (filename === 'script.js') {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', 'util.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-fields.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-model.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8'), context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), context);
  return context;
}

for (const filename of ['script.js', 'script.min.js']) {
  const context = loadScript(filename);
  test(`${filename}: pivots have unique tools and only prefill compatible inputs`, () => {
    vm.runInContext('publicDataFeatureEnabled = false', context);
    const names = vm.runInContext('Object.values(PIVOT_SOURCES).flat().map(source => source.name)', context);
    assert.equal(new Set(names).size, names.length);
    assert.equal(names.includes('Google'), false);
    assert.equal(names.includes('TruePeople'), false);
    for (const [target, mode, expected] of [
      ['john', 'phone', ''], ['john', 'email', ''], ['john', 'name', ''],
      ['alice@example.com', 'email', 'alice@example.com'],
      ['+1 (202) 555-0123', 'phone', '+1 (202) 555-0123'],
      ['Example.TEST', 'domain', 'example.test'], ['not_a_domain', 'domain', ''],
    ]) {
      vm.runInContext(`lastScannedTarget = ${JSON.stringify(target)}`, context);
      assert.equal(vm.runInContext(`pivotTarget(${JSON.stringify(mode)})`, context), expected);
    }
    vm.runInContext("lastScannedTarget = '+1 (202) 555-0123'; renderPivotSources()", context);
    const list = vm.runInContext("$('pivotList').innerHTML", context);
    assert.equal((list.match(/class="wmn-source-name"/g) || []).length, names.length);
    assert.ok(list.includes('results?phoneno=12025550123'));
    assert.equal(list.includes('results?name='), false);
    vm.runInContext("currentMode = 'username'; lastScannedTarget = 'john'; renderPivotSources()", context);
    const html = vm.runInContext("$('pivotList').innerHTML", context);
    assert.equal(html.includes('/phone/john'), false);
    assert.equal(html.includes('phoneno='), false);
    assert.ok(html.includes('aria-label="Open ThatsThem: enter a phone manually"'));
    vm.runInContext('publicDataFeatureEnabled = true; renderPivotSources()', context);
    const stagingList = vm.runInContext("$('pivotList').innerHTML", context);
    assert.match(stagingList, /href="#publicDataSection"/);
    assert.doesNotMatch(stagingList, /HIBP|Epieos|IntelX|ThatsThem|WHOIS|VirusTotal/);
  });
  test(`${filename}: scan actions stay icon-only with accessible state labels`, () => {
    for (const done of [false, true, false]) {
      vm.runInContext(`setScanAction(${done})`, context);
      const button = vm.runInContext('cancelBtn', context);
      assert.equal(button.textContent, done ? '✓' : '✕');
      assert.equal(button.attributes['aria-label'], done ? 'Done - return to search' : 'Cancel scan');
      assert.equal(button.title, button.attributes['aria-label']);
      assert.equal(button.done, done);
    }
  });
  test(`${filename}: all card modes put the source name beside its accessible status dot`, () => {
    for (const factory of ['makeCard', 'makeIntelCard']) {
      const card = vm.runInContext(`${factory}({
        name: 'Example <source>', category: 'developer', status: 'found',
        statusCode: 200, url: 'https://example.com/alice'
      })`, context);
      assert.match(card.innerHTML, /class="card-heading"><span class="status-badge found"[^>]*aria-label="FOUND"/);
      assert.doesNotMatch(card.innerHTML, /card-verdict-text/);
      assert.match(card.innerHTML, /class="site-name"[^>]*>Example &lt;source&gt;<\/div><\/div>/);
      assert.equal((card.innerHTML.match(/class="site-name"/g) || []).length, 1);
    }
  });

  if (filename === 'script.js') {
    test('script.js: status dot and Pin label track their accessible state', () => {
      assert.equal(vm.runInContext(`statusText('not_found')`, context), 'NOT FOUND');
      vm.runInContext(`globalThis.__pinLabel = { textContent: 'Pin' };
        globalThis.__pinAttrs = {};
        globalThis.__pinButton = {
          querySelector: () => globalThis.__pinLabel,
          setAttribute: (name, value) => { globalThis.__pinAttrs[name] = value; }
        };
        setPinButtonLabel(globalThis.__pinButton, true)`, context);
      assert.equal(vm.runInContext('globalThis.__pinLabel.textContent', context), 'Unpin');
      assert.equal(vm.runInContext('globalThis.__pinAttrs["aria-label"]', context), 'Unpin');
      assert.equal(vm.runInContext('globalThis.__pinButton.title', context), 'Unpin');
      vm.runInContext('setPinButtonLabel(globalThis.__pinButton, false)', context);
      assert.equal(vm.runInContext('globalThis.__pinLabel.textContent', context), 'Pin');
      assert.equal(vm.runInContext('globalThis.__pinAttrs["aria-label"]', context), 'Pin');

      vm.runInContext(`globalThis.__statusBadge = {
        textContent: '', setAttribute(name, value) { this[name] = value; }
      };
      globalThis.__testCard = {
        dataset: { status: 'auth_required', site: 'Example' },
        classList: { remove() {}, add() {} },
        querySelector: selector => selector === '.status-badge' ? globalThis.__statusBadge : null
      };
      results = [{ name: 'Example', status: 'auth_required' }];
      applyFilters = () => {};
      _applyVerdict(globalThis.__testCard, 'found', 'FOUND (browser)')`, context);
      assert.equal(vm.runInContext('globalThis.__statusBadge["aria-label"]', context), 'FOUND (browser)');
    });

    test('script.js: result cards carry response-code, browser and unverified pills', () => {
      const pills = extra => (vm.runInContext(`makeCard(${JSON.stringify({ name: 'Example', category: 'developer',
        status: 'found', url: 'https://example.com/alice', ...extra })})`, context).innerHTML
        .match(/<span class="sc-badge[^>]*>[^<]*/g) || []).map(pill => pill.split('>')[1]);
      assert.deepEqual(pills({ statusCode: 200, resolvedBy: 'browser', verificationLabel: 'not verified' }),
        ['200', 'WEB', 'not verified']);
      assert.deepEqual(pills({ statusCode: '<img>' }), []);
    });

    test('script.js: result cards show captured profile facts and expose the result as JSON', () => {
      vm.runInContext(`pinnedItems = [];
        recheckStableAccountIds = () => [{ outcome: 'different-id', pinIndex: null }]`, context);
      const card = vm.runInContext(`makeCard({
        name: 'Example', category: 'social', status: 'found',
        confidence: 0.9, reasonCodes: ['site_positive_message'],
        url: 'https://example.com/alice',
        profile: { name: 'Alice Profile', bio: 'Profile bio', location: 'Portland',
          followers: 123, trustLevel: 2, accountId: '12345',
          links: ['https://first.example/alice', 'https://second.example/alice', 'https://third.example/alice'] },
        clues: [{
          kind: 'former_username',
          payload: { formerHandle: 'old.alice', sourceName: 'Example', firstSeen: '2024-01-01T00:00:00.000Z',
            superseded: '2024-01-02T00:00:00.000Z', firstCid: 'cid1', supersededCid: 'cid2' },
          provenance: { sourceUrl: 'https://example.com/history' }
        }]
      })`, context);
      const html = card.innerHTML;
      assert.ok(html.indexOf('class="status-badge found"') < html.indexOf('Alice Profile'));
      assert.match(html, /class="result-details"><summary>Response JSON<\/summary><pre><code>/);
      assert.doesNotMatch(html, /Why this result|Full profile fields and audit|class="profile-provenance"|where this came from/i);
      assert.match(html, /Trust level 2/);
      assert.match(html, /Account ID: 12345/);
      assert.ok(html.includes('Former handle shown by Example: old.alice'));
      assert.match(html, /https:\/\/third\.example\/alice/);
      assert.equal((html.match(/<details\b/g) || []).length, 1);
      assert.doesNotMatch(html, /<(?:details)[^>]* open(?:[ =>])/);
      assert.match(html, /class="card-top"[\s\S]*class="pin-btn[^"]*"[^>]*title="Pin"[^>]*>📌<\/button>[\s\S]*class="report-btn"[^>]*title="Report"[^>]*>⚑<\/button>/);
      assert.doesNotMatch(html, /Status evidence:|HTTP status code|Avatar unavailable|Status-only signal|Expected-status signal/);
    });
  }

  test(`${filename}: status evidence is reason-based, qualified and never aggregated`, () => {
    const fixtures = [
      { name: 'Marker', category: 'social', status: 'found', confidence: 0.9,
        reasonCodes: ['site_positive_message'], evidence: { checkedAt: '2026-01-01T00:00:00Z', method: 'http', statusCode: 200 } },
      { name: 'Expected', category: 'social', status: 'found', confidence: 0.9,
        reasonCodes: ['site_expected_status'], evidence: { checkedAt: '2026-01-02T00:00:00Z', method: 'http', statusCode: 200 } },
      { name: 'Redirect', category: 'social', status: 'found', confidence: 0.72,
        reasonCodes: ['site_auth_redirect_found'], evidence: { checkedAt: '2026-01-03T00:00:00Z', method: 'http', statusCode: 302 } },
      { name: 'Status', category: 'social', status: 'found', confidence: 0.68,
        reasonCodes: ['skip_body_check_enabled'], evidence: { checkedAt: '2026-01-03T00:00:00Z', method: 'http', statusCode: 200 } },
      { name: 'Unknown', category: 'social', status: 'unknown', confidence: 0.3,
        reasonCodes: ['control_probe_also_found', 'site_expected_status'], evidence: { method: 'http', statusCode: 200 } },
    ];
    for (const fixture of fixtures) {
      fixture.provenance = { decision: { status: fixture.status, confidence: fixture.confidence, reasonCodes: fixture.reasonCodes } };
    }
    const labels = ['Positive account signal', 'Expected-status signal', 'Redirect signal', 'Status-only signal', 'Cannot decide'];
    const verdictSnapshot = JSON.stringify(fixtures.map(({ status, confidence, reasonCodes, evidence }) =>
      ({ status, confidence, reasonCodes, evidence })));
    for (const [index, fixture] of fixtures.entries()) {
      const card = vm.runInContext(`makeCard(${JSON.stringify(fixture)})`, context);
      assert.match(card.innerHTML, /Response JSON/);
      assert.doesNotMatch(card.innerHTML, /Status evidence:|HTTP status code|Status-only signal|Expected-status signal/);
      vm.runInContext(`results = ${JSON.stringify(fixtures)}; renderEvidenceForResult(${index})`, context);
      const evidence = vm.runInContext('evidencePanel.textContent', context);
      assert.ok(evidence.includes(`Status evidence: ${labels[index]}`));
      assert.match(evidence, /Evidence concerns this source's status only/);
      assert.match(evidence, /does not show that accounts belong to the same person/);
      assert.doesNotMatch(card.innerHTML + evidence, /Status confidence:\s*\d+%/);
    }
    const statusOnly = vm.runInContext(`makeCard({
      name: 'Status only', category: 'social', status: 'found',
      reasonCodes: ['site_status_code_200'], statusCode: 200
    }).innerHTML`, context);
    if (filename === 'script.js') assert.match(statusOnly, /This alone does not confirm an account/);
    assert.match(vm.runInContext(`humanizeReasons(['site_positive_message'], 'not_found')[0]`, context), /not found/);
    assert.match(vm.runInContext(`humanizeReasons(['site_expected_status'], 'found')[0]`, context), /Expected status matched/);

    const csv = vm.runInContext(`buildCsvRows(${JSON.stringify(fixtures)})`, context);
    const [note, header, ...rows] = csv.split('\r\n');
    assert.match(note, /^# This export records what a page showed at the time of the check;/);
    assert.match(header, /,Evidence strength,/);
    assert.doesNotMatch(header, /confidence|bucket/i);
    assert.match(note, /uncalibrated evidence-strength buckets, not probabilities/);
    assert.doesNotMatch(csv, /Status confidence:\s*\d+%/);
    assert.equal(rows.length, fixtures.length);
    assert.doesNotMatch(header, /overall|average|aggregate|identity.?score|match.?score/i);
    assert.equal((JSON.stringify(fixtures.map(({ status, confidence }) => ({ status, confidence })))
      .match(/confidence/g) || []).length, fixtures.length);

    let download;
    vm.runInContext(`results = ${JSON.stringify(fixtures)};
      currentMode = 'username';
      ensureCurrentCaseId = () => 'case-fixture';
      downloadText = text => { globalThis.__download = text; };
      exportJson()`, context);
    download = JSON.parse(vm.runInContext('globalThis.__download', context));
    assert.match(download.statusConfidenceNote, /Evidence concerns this source's status only/);
    assert.match(download.statusConfidenceNote, /uncalibrated evidence-strength buckets, not probabilities/);
    assert.deepEqual(download.results.map(({ status, confidence, confidenceKind, reasonCodes, evidence }) =>
      ({ status, confidence, confidenceKind, reasonCodes, evidence })), fixtures.map(({ status, confidence, reasonCodes, evidence }) =>
      ({ status, confidence, confidenceKind: 'uncalibrated_evidence_strength_bucket', reasonCodes, evidence })));
    function assertNumericConfidenceIsLabeled(value, path = '$') {
      if (Array.isArray(value)) value.forEach((item, index) => assertNumericConfidenceIsLabeled(item, `${path}[${index}]`));
      else if (value && typeof value === 'object') {
        if (typeof value.confidence === 'number') {
          assert.equal(value.confidenceKind, 'uncalibrated_evidence_strength_bucket', `${path}.confidenceKind`);
          assert.ok(['strong', 'moderate', 'weak', 'none'].includes(value.evidenceStrengthBucket), path);
          assert.ok(value.evidenceStrengthReason, path);
          assert.equal(value.calibrationState, 'uncalibrated', path);
        }
        for (const [key, item] of Object.entries(value)) assertNumericConfidenceIsLabeled(item, `${path}.${key}`);
      }
    }
    assertNumericConfidenceIsLabeled(download.results);
    assert.equal(vm.runInContext(`JSON.stringify(results.map(({ status, confidence, reasonCodes, evidence }) =>
      ({ status, confidence, reasonCodes, evidence })))`, context), verdictSnapshot);
    assert.equal(Object.keys(download).some(key => /overall|average|score|ranking/i.test(key)), false);
  });

  test(`${filename}: former handles appear as concise account notes`, () => {
    const did = `did:plc:${'a'.repeat(24)}`;
    const clue = { kind: 'former_username',
      target: { handle: 'current.example', sourceId: 'bluesky' },
      payload: { did, sourceName: 'Bluesky', formerHandle: 'former.example', firstSeen: '2024-01-01T00:00:00.000Z',
        superseded: '2024-01-02T00:00:00.000Z', firstCid: 'cid1', supersededCid: 'cid2' },
      provenance: { extractionMethod: 'plc_audit_log', sourceUrl: `https://plc.directory/${did}/log/audit` } };
    const render = value => vm.runInContext(`makeCard(${JSON.stringify(value)}).innerHTML`, context);
    const result = { name: 'Bluesky', category: 'social', status: 'found', clues: [clue] };
    const html = render(result);
    assert.match(html, /Former handle shown by Bluesky: former\.example/);
    assert.match(html, /2024-01-01–2024-01-02/);
    assert.match(html, /may now belong to someone else — lead only, not identity proof/);
    assert.doesNotMatch(render({ ...result, status: 'unknown' }), /Former handle shown by/);
    assert.match(render({ ...result, name: 'Other' }), /Former handle shown by Bluesky/);
    assert.doesNotMatch(render({ ...result, clues: [{ ...clue, payload: { ...clue.payload, formerHandle: '<script>' } }] }), /<script>/i);
    const undated = render({ ...result, clues: [{ ...clue, payload: { ...clue.payload,
      firstSeen: undefined, superseded: undefined } }] });
    assert.match(undated, /\(undated\)/);
  });

  test(`${filename}: categories use short labels without losing full accessible names`, () => {
    const categories = ['social', 'developer', 'gaming', 'content', 'forum', 'professional', 'shopping', 'misc', 'intel'];
    for (const category of categories) {
      const html = vm.runInContext(`categoryBadgeHtml(${JSON.stringify(category)})`, context);
      assert.match(html, />[A-Z]{3,4}<\/span>$/);
      assert.ok(html.includes(`aria-label="${category}"`));
      assert.ok(html.includes(`title="${category}"`));
    }
  });

  test(`${filename}: profile displays account ID, full date, and all captured links`, () => {
    const html = vm.runInContext(`profileBlockHtml(normaliseProfile({
      accountId: '12345', joined: '2020-03-19',
      links: Array.from({length: 12}, (_, i) => 'https://link' + i + '.example/path')
    }))`, context);
    assert.match(html, /Account ID: 12345/);
    assert.match(html, /Joined 2020-03-19/);
    assert.doesNotMatch(html, /More links/);
    assert.equal((html.match(/<a href=/g) || []).length, 12);
    const absent = vm.runInContext("profileBlockHtml(normaliseProfile({name: 'Alice'}))", context);
    assert.doesNotMatch(absent, /Account ID/);
    const linkedHandle = vm.runInContext(`profileBlockHtml(normaliseProfile({
      githubUsername: 'alice-example', links: ['https://github.com/alice-example']
    }))`, context);
    assert.match(linkedHandle, /https:\/\/github\.com\/alice-example/);
    assert.doesNotMatch(linkedHandle, /GitHub username: @alice-example/);
    const zeroCounts = vm.runInContext(`profileBlockHtml(normaliseProfile({
      followers: 0, following: 0, posts: 0, badgeCount: 0, profileViews: 0, timeRead: 0
    }))`, context);
    assert.doesNotMatch(zeroCounts, /followers|following|posts|badges|profile views|seconds read/);
    const card = vm.runInContext(`makeCard({name: 'Example', category: 'social', status: 'found',
      displayName: 'Alice from title', profile: {accountId: '12345'}})`, context);
    assert.match(card.innerHTML, /Alice from title/);
  });

  test(`${filename}: bulk usernames are validated and capped at three`, () => {
    for (const [input, usernames] of [
      ['alice', ['alice']],
      ['alice, bob', ['alice', 'bob']],
      [' alice , bob , carol ', ['alice', 'bob', 'carol']],
      ['alice,, bob, ', ['alice', 'bob']],
      ['Alice, alice, bob', ['Alice', 'bob']],
    ]) {
      assert.deepEqual(JSON.parse(vm.runInContext(`JSON.stringify(parseBulkUsernames(${JSON.stringify(input)}))`, context)),
        { usernames, error: '' });
    }
    assert.match(vm.runInContext("parseBulkUsernames('a, b, c, d').error", context), /up to 3/i);
    assert.match(vm.runInContext("parseBulkUsernames('a, a, b, c').error", context), /up to 3/i);
    assert.match(vm.runInContext("parseBulkUsernames('alice, bad!').error", context), /bad!/);
    assert.match(vm.runInContext("parseBulkUsernames('alice bob').error", context), /only contain/i);
    assert.match(vm.runInContext("parseBulkUsernames('').error", context), /please enter a username/i);
  });

  test(`${filename}: extracted profile fields are visibly unverified`, () => {
    const html = vm.runInContext(`profileBlockHtml(normaliseProfile({
      name: 'Alice', bio: 'x'.repeat(280), picture: 'https://example.com/a.png',
      links: ['https://example.com/alice']
    }), {
      name: {kind: 'extracted', schema: '<og:title>'},
      picture: {kind: 'extracted', schema: 'og:image'},
      bio: {kind: 'extracted', schema: 'og:description'},
      links: {kind: 'extracted', schema: 'rel=me'}
    })`, context);
    assert.equal((html.match(/extracted · unverified/g) || []).length, 4);
    assert.ok(html.includes('x'.repeat(280)));
    assert.ok(html.includes('&lt;og:title&gt;'));
    assert.ok(!html.includes('<og:title>'));
  });

  test(`${filename}: pin reuses captured picture instead of requesting a preview`, () => {
    vm.runInContext(`
      var previewCalls = 0;
      fetchPinMeta = () => { previewCalls++; };
      pinStore.putPin = () => {};
      pinStore.putCapture = () => {};
      pinnedItems = []; captures = {};
      togglePin({name: 'Example', status: 'found', url: 'https://example.com/alice',
        profile: {picture: 'https://images.example/alice.png'}},
        {classList: {add() {}, remove() {}}});
    `, context);
    assert.equal(vm.runInContext('previewCalls', context), 0);
    assert.equal(vm.runInContext("captures['https://example.com/alice'].metadata.ogImage", context), 'https://images.example/alice.png');
    vm.runInContext(`togglePin({name: 'Other', status: 'found', url: 'https://example.com/bob'},
      {classList: {add() {}, remove() {}}})`, context);
    assert.equal(vm.runInContext('previewCalls', context), 1);
  });

  test(`${filename}: free capture uses matching scan metadata before fetching`, async () => {
    vm.runInContext(`
      var fetchCalls = 0;
      fetch = async () => { fetchCalls++; return {ok: true, json: async () => ({metadata: {title: 'Fetched'}})}; };
      pinStore.putPin = () => {};
      pinStore.putCapture = () => {};
      pinnedItems = []; captures = {};
      togglePin({name: 'Example', status: 'found', url: 'https://example.com/alice',
        profile: {picture: 'https://images.example/alice.png'},
        captureMetadata: {url: 'https://example.com/alice', title: 'From scan'}},
        {classList: {add() {}, remove() {}}});
    `, context);
    await vm.runInContext('captureFreePin(0, {disabled: false})', context);
    assert.equal(vm.runInContext('fetchCalls', context), 0);
    assert.equal(vm.runInContext("captures['https://example.com/alice'].metadata.title", context), 'From scan');
    assert.equal(vm.runInContext("captures['https://example.com/alice'].metadata.ogImage", context), 'https://images.example/alice.png');
    vm.runInContext(`pinnedItems.push({name: 'Other', url: 'https://example.com/bob', username: 'bob'})`, context);
    await vm.runInContext('captureFreePin(1, {disabled: false})', context);
    assert.equal(vm.runInContext('fetchCalls', context), 1);
    assert.equal(vm.runInContext("captures['https://example.com/bob'].metadata.title", context), 'Fetched');
  });

  test(`${filename}: free capture explains a non-JSON error response plainly`, async () => {
    vm.runInContext(`
      fetch = async () => ({ok: false, status: 405, json: async () => JSON.parse('Method Not Allowed')});
      pinnedItems = [{name: 'Other', url: 'https://example.com/bob', username: 'bob'}]; captures = {};
    `, context);
    await vm.runInContext('captureFreePin(0, {disabled: false})', context);
    assert.equal(vm.runInContext('pinnedItems[0].captureError', context),
      'Free capture is unavailable (HTTP 405). Try again later.');
  });

  test(`${filename}: scan result preserves captured metadata and provenance only for found results`, () => {
    if (filename === 'script.js') {
      const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
      const start = source.indexOf("    if (msg.type === 'result') {");
      const end = source.indexOf('\n      results.push(result);', start);
      const liveBranch = source.slice(start, end);
      assert.match(liveBranch, /const result = scanResultFromMessage\(msg\)/);
    }
    vm.runInContext(`var scanMessage = {name: 'Example', status: 'found', sourceId: 'example',
      url: 'https://example.com/alice', profile: {name: 'Alice'},
      profileProvenance: {name: {kind: 'extracted', schema: 'og:title'}},
      captureMetadata: {url: 'https://example.com/alice', title: 'Alice'},
      enrichment: {schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
        observedAt: '2026-12-19T08:00:00Z', source: {host: 'example.com'},
        fields: {name: {value: 'Alice', provenance: {epistemicState: 'extracted',
          schema: 'open_graph', source: {host: 'example.com'}, observedAt: '2026-12-19T08:00:00Z'}}}},
      provenance: {decision: {status: 'found'}}, clues: [{kind: 'test'}]};
      var scanResult = scanResultFromMessage(scanMessage);`, context);
    assert.equal(vm.runInContext('scanResult.sourceId', context), 'example');
    assert.equal(vm.runInContext('scanResult.captureMetadata.title', context), 'Alice');
    assert.equal(vm.runInContext('scanResult.profileProvenance.name.schema', context), 'og:title');
    assert.equal(vm.runInContext('scanResult.enrichment.fields.name.value', context), 'Alice');
    assert.equal(vm.runInContext('scanResult.provenance.decision.status', context), 'found');
    assert.equal(vm.runInContext('scanResult.clues[0].kind', context), 'test');
    const cardHtml = vm.runInContext('makeCard(scanResult).innerHTML', context);
    assert.doesNotMatch(cardHtml, /extracted · unverified/);
    assert.match(cardHtml, /&quot;profileProvenance&quot;/);
    vm.runInContext("scanMessage.status = 'unknown'; scanResult = scanResultFromMessage(scanMessage)", context);
    assert.equal(vm.runInContext('scanResult.captureMetadata', context), null);
    assert.equal(vm.runInContext('scanResult.profileProvenance', context), null);
  });

  test(`${filename}: cards and response JSON disclose control outcomes without changing verdicts`, () => {
    for (const [outcome, status, wording] of [
      ['control_not_found', 'found', 'The control username was not found'],
      ['control_found', 'unknown', 'The control username also appeared found'],
      ['control_inconclusive', 'found', 'The control check was inconclusive'],
      ['control_unavailable', 'found', 'A control check was unavailable'],
      ['cap_reached', 'found', 'The control check limit was reached'],
    ]) {
      const message = { name: 'Example', category: 'social', status,
        reasonCodes: ['site_expected_status'], controlProbe: { eligible: true, outcome, demoted: status === 'unknown' },
        evidenceStrengthBucket: 'weak', evidenceStrengthReason: 'Only status evidence was available',
        calibration: { sentence: 'This result was right in 98 of 100 nightly checks.' },
        confidence: 0.9, provenance: { decision: { confidence: 0.9 } } };
      context.message = message;
      const result = vm.runInContext('scanResultFromMessage(message)', context);
      assert.equal(result.status, status);
      assert.equal(result.controlProbe.outcome, outcome);
      const html = vm.runInContext('makeCard(scanResultFromMessage(message)).innerHTML', context);
      assert.ok(html.includes(wording));
      assert.ok(html.includes(`&quot;outcome&quot;: &quot;${outcome}&quot;`));
      assert.match(html, /Only status evidence was available/);
      assert.match(html, /This result was right in 98 of 100 nightly checks/);
      assert.doesNotMatch(html, /confidence|0\.9/i);
    }
    context.message = { name: 'Other', status: 'found' };
    assert.equal(vm.runInContext("Object.hasOwn(scanResultFromMessage(message), 'controlProbe')", context), false);
  });

  test(`${filename}: synthetic Wikimedia cards and exports describe account scope`, () => {
    for (const [name, code, scope] of [
      ['Wikipedia', 'wikipedia_local_account_match', 'English Wikipedia local account'],
      ['Meta-Wiki (Wikimedia)', 'wikimedia_global_account_match', 'Wikimedia global account'],
    ]) {
      const fixture = { name, category: 'content', status: 'found', reasonCodes: [code],
        evidenceStrengthBucket: 'strong', evidenceStrengthReason: `The API returned the matching ${scope}; this does not establish a user page`,
        controlProbe: { eligible: true, outcome: 'control_not_found', demoted: false } };
      context.message = fixture;
      const html = vm.runInContext('makeCard(scanResultFromMessage(message)).innerHTML', context);
      assert.ok(html.includes(scope));
      assert.match(html, /does not establish a user page/);
      assert.match(html, /control_not_found/);
      assert.ok(vm.runInContext('buildCsvRows([message])', context).includes(scope));
      assert.ok(vm.runInContext('JSON.stringify(exportScanResult(message))', context).includes(scope));
      context.message = { ...fixture, status: 'unknown', reasonCodes: ['control_probe_also_found', code],
        evidenceStrengthBucket: 'none', evidenceStrengthReason: 'The check could not decide' };
      assert.ok(vm.runInContext('makeCard(scanResultFromMessage(message)).innerHTML', context).includes(scope));
    }
  });
}

test('script.js: browser verification updates the matching batch result', () => {
  const context = loadScript('script.js');
  vm.runInContext(`
    results = [{ name: 'Example', status: 'auth_required' }, { name: 'Example', status: 'auth_required' }];
    applyFilters = () => {};
    _applyVerdict({ dataset: { site: 'Example', status: 'auth_required', resultIndex: '1' },
      classList: { remove() {}, add() {} }, querySelector() { return null; } }, 'found');
  `, context);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(results.map(r => r.status))', context)),
    ['auth_required', 'found']);
});

test('script.js: same-name results with distinct source URLs pin independently', () => {
  const context = loadScript('script.js');
  vm.runInContext(`
    pinnedItems = []; captures = {};
    ensureCurrentCaseId = () => 'case-fixture';
    pinStore.putPin = () => {};
    pinStore.deletePin = () => {};
    pinStore.putCapture = () => {};
    pinStore.deleteCapture = () => {};
    fetchPinMeta = () => {};
    const first = {name: 'Same source label', sourceId: 'same-source', username: 'alice',
      status: 'found', url: 'https://example.test/alice'};
    const second = {name: 'Same source label', sourceId: 'same-source', username: 'bob',
      status: 'found', url: 'https://example.test/bob'};
    const button = {classList: {add() {}, remove() {}}};
    togglePin(first, button);
    togglePin(second, button);
    globalThis.__pinCountAfterBoth = pinnedItems.length;
    togglePin(first, button);
    globalThis.__remainingPinUrl = pinnedItems[0].url;
    pinnedItems = [{name: 'Same source label', url: 'https://example.test/alice',
      username: 'alice', status: 'found'}];
    togglePin(first, button);
    globalThis.__legacyPinWasRemoved = pinnedItems.length === 0;
    pinnedItems = [{name: 'Same source label', sourceId: 'same-source',
      username: 'alice', url: 'https://example.test/redirected-profile', status: 'found'}];
    togglePin(first, button);
    globalThis.__canonicalRedirectPinWasRemoved = pinnedItems.length === 0;
  `, context);
  assert.equal(vm.runInContext('__pinCountAfterBoth', context), 2);
  assert.equal(vm.runInContext('__remainingPinUrl', context), 'https://example.test/bob');
  assert.equal(vm.runInContext('__legacyPinWasRemoved', context), true);
  assert.equal(vm.runInContext('__canonicalRedirectPinWasRemoved', context), true);
});

test('confidence-context copy and docs do not make identity or certainty claims', () => {
  const collectFiles = directory => fs.readdirSync(path.join(__dirname, '..', directory), { withFileTypes: true })
    .flatMap(entry => {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) return collectFiles(relative);
      return entry.isFile() && (directory.startsWith('docs') ? entry.name.endsWith('.md') : entry.name.endsWith('.js'))
        ? [relative] : [];
    });
  const files = ['index.html', ...collectFiles('client'), 'script.js', ...collectFiles('docs')];
  const forbidden = /(?:\bcertain\b|confirmed identity|verified match|same person|identity confidence)/i;
  for (const file of files) {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
      .replace(/does not show that\s+accounts belong to the same person/gi, '');
    for (const line of text.split(/\r?\n/).filter(value => /confidence/i.test(value))) {
      assert.doesNotMatch(line, forbidden, `${file}: ${line.trim()}`);
    }
  }
});
