'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadScript(filename) {
  const pivotList = { innerHTML: '' };
  const scanButton = {
    attributes: {},
    classList: { toggle: (name, active) => { scanButton.done = active; } },
    setAttribute: (name, value) => { scanButton.attributes[name] = value; },
  };
  const context = vm.createContext({
    URL,
    document: {
      getElementById: id => id === 'cancelBtn' ? scanButton : id === 'pivotList' ? pivotList : null,
      addEventListener: () => {},
      createElement: () => ({ dataset: {}, style: {} }),
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), context);
  return context;
}

for (const filename of ['script.js', 'script.min.js']) {
  const context = loadScript(filename);
  test(`${filename}: pivots have unique tools and only prefill compatible inputs`, () => {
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
      assert.match(card.innerHTML, /class="site-name"[^>]*>Example &lt;source&gt;<\/div><\/div>/);
      assert.equal((card.innerHTML.match(/class="site-name"/g) || []).length, 1);
    }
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
    assert.match(html, /Account ID 12345/);
    assert.match(html, /Joined 2020-03-19/);
    assert.match(html, /More links \(10\)/);
    assert.equal((html.match(/<a href=/g) || []).length, 12);
    const absent = vm.runInContext("profileBlockHtml(normaliseProfile({name: 'Alice'}))", context);
    assert.doesNotMatch(absent, /Account ID/);
    const card = vm.runInContext(`makeCard({name: 'Example', category: 'social', status: 'found',
      displayName: 'Alice from title', profile: {accountId: '12345'}})`, context);
    assert.match(card.innerHTML, /Alice from title/);
  });

  test(`${filename}: extracted profile fields are visibly unverified`, () => {
    const html = vm.runInContext(`profileBlockHtml(normaliseProfile({
      name: 'Alice', bio: 'x'.repeat(500), picture: 'https://example.com/a.png',
      links: ['https://example.com/alice']
    }), {
      name: {kind: 'extracted', schema: '<og:title>'},
      picture: {kind: 'extracted', schema: 'og:image'},
      bio: {kind: 'extracted', schema: 'og:description'},
      links: {kind: 'extracted', schema: 'rel=me'}
    })`, context);
    assert.equal((html.match(/extracted · unverified/g) || []).length, 4);
    assert.ok(html.includes('x'.repeat(500)));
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

  test(`${filename}: scan result preserves captured metadata and provenance only for found results`, () => {
    vm.runInContext(`var scanMessage = {name: 'Example', status: 'found', sourceId: 'example',
      url: 'https://example.com/alice', profile: {name: 'Alice'},
      profileProvenance: {name: {kind: 'extracted', schema: 'og:title'}},
      captureMetadata: {url: 'https://example.com/alice', title: 'Alice'}};
      var scanResult = scanResultFromMessage(scanMessage);`, context);
    assert.equal(vm.runInContext('scanResult.sourceId', context), 'example');
    assert.equal(vm.runInContext('scanResult.captureMetadata.title', context), 'Alice');
    assert.match(vm.runInContext('makeCard(scanResult).innerHTML', context), /extracted · unverified/);
    vm.runInContext("scanMessage.status = 'unknown'; scanResult = scanResultFromMessage(scanMessage)", context);
    assert.equal(vm.runInContext('scanResult.captureMetadata', context), null);
    assert.equal(vm.runInContext('scanResult.profileProvenance', context), null);
  });
}
