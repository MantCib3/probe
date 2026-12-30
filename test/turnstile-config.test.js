'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadAsset(filename, context) {
  if (filename === 'script.js') {
    for (const file of ['client/util.js', 'client/profile-fields.js', 'client/profile-model.js', 'client/analyst-core.js']) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    }
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), context);
}

function tokenWaitFixture(filename, elements = {}) {
  const fixture = { elapsed: 0, renders: 0, resets: 0, errors: [], active: false, scrolls: 0 };
  const container = { classList: {
    add: () => { fixture.active = true; },
    remove: () => { fixture.active = false; },
  }, scrollIntoView: () => { fixture.scrolls++; } };
  const context = vm.createContext({
    URL,
    setTimeout: (callback, milliseconds) => {
      assert.equal(milliseconds, 100);
      fixture.elapsed += milliseconds;
      fixture.onPoll?.();
      callback();
    },
    console: { error: (...args) => fixture.errors.push(args), warn: () => {} },
    window: { turnstile: {
      render: (_container, options) => {
        fixture.renders++;
        fixture.options = options;
        fixture.onRender?.();
        return 1;
      },
      reset: () => { fixture.resets++; },
    } },
    document: { getElementById: id => elements[id] || null, addEventListener: () => {} },
  });
  loadAsset(filename, context);
  context.document.getElementById = id => elements[id] || container;
  vm.runInContext("turnstileSitekeyPromise = Promise.resolve('fixture-sitekey')", context);
  fixture.acquire = surface => vm.runInContext(`acquireTurnstileToken('${surface}', 'fixture')`, context);
  fixture.actions = vm.runInContext('TURNSTILE_ACTIONS', context);
  fixture.context = context;
  return fixture;
}

test('auxiliary and paid containers reserve space only while active', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  for (const id of ['turnstileContainerAux', 'turnstileContainerPaid', 'sessionTurnstile']) {
    assert.match(css, new RegExp(`#${id}[\\s\\S]*?min-height: 0;`));
    assert.match(css, new RegExp(`#${id}\\.turnstile-active[\\s\\S]*?min-height: 65px;`));
  }
});

for (const filename of ['script.js', 'script.min.js']) {
  test(`${filename} explicitly maps paid and aux actions`, () => {
    const fixture = tokenWaitFixture(filename);
    for (const surface of ['paid', 'aux']) {
      assert.ok(Object.hasOwn(fixture.actions, surface));
      assert.equal(fixture.actions[surface], surface);
    }
    assert.equal(fixture.actions.paidSession, 'paid');
  });

  test(`${filename} token wait times out at exactly 60 seconds`, async () => {
    const fixture = tokenWaitFixture(filename);
    assert.equal(await fixture.acquire('paid'), '');
    assert.equal(fixture.elapsed, 60000);
    assert.equal(fixture.active, false);
  });

  test(`${filename} retains tokens arriving after 15 seconds, including the final poll`, async () => {
    for (const arrival of [20100, 60000]) {
      const fixture = tokenWaitFixture(filename);
      fixture.onPoll = () => {
        if (fixture.elapsed === arrival) fixture.options.callback('fixture-token');
      };
      assert.equal(await fixture.acquire('paid'), 'fixture-token');
      assert.equal(fixture.elapsed, arrival);
      assert.equal(fixture.active, false);
    }
  });

  test(`${filename} widget errors end the wait early and a new attempt can succeed`, async () => {
    const fixture = tokenWaitFixture(filename);
    fixture.onPoll = () => fixture.options['error-callback']('fixture-error');
    assert.equal(await fixture.acquire('paid'), '');
    assert.equal(fixture.elapsed, 100);
    assert.equal(fixture.errors.length, 1);
    assert.equal(fixture.active, false);
    fixture.onPoll = () => fixture.options.callback('retry-token');
    assert.equal(await fixture.acquire('paid'), 'retry-token');
    assert.equal(fixture.elapsed, 200);
    assert.equal(fixture.resets, 2);
  });

  test(`${filename} scan widget errors show a load message and allow retry`, async () => {
    const fixture = tokenWaitFixture(filename);
    const container = fixture.context.document.getElementById();
    const error = { textContent: '', style: { display: 'none' } };
    fixture.context.document.getElementById = id => id === 'searchError' ? error : container;
    fixture.onPoll = () => fixture.options['error-callback']('fixture-error');
    assert.equal(await fixture.acquire('scan'), '');
    assert.equal(fixture.elapsed, 100);
    assert.match(error.textContent, /security check could not load.*retry or refresh/i);
    assert.equal(error.style.display, 'block');
    assert.equal(vm.runInContext('_ts.scan.loadFailed', fixture.context), true);
    fixture.onPoll = () => fixture.options.callback('retry-token');
    assert.equal(await fixture.acquire('scan'), 'retry-token');
    assert.equal(vm.runInContext('_ts.scan.loadFailed', fixture.context), false);
  });

  test(`${filename} bulk scan stops on widget error and can retry`, async () => {
    const scanBtn = { disabled: false };
    const bulkScanStatus = { textContent: '' };
    const error = { textContent: '', style: {} };
    const fixture = tokenWaitFixture(filename, { scanBtn, bulkScanStatus, searchError: error });
    vm.runInContext('startScan = (username, token) => { globalThis.started = [username, token]; }', fixture.context);
    fixture.onPoll = () => fixture.options['error-callback']('fixture-error');
    await vm.runInContext("beginBulkSearch(['alice', 'bob'])", fixture.context);
    assert.equal(fixture.context.started, undefined);
    assert.equal(scanBtn.disabled, false);
    assert.equal(bulkScanStatus.textContent, '');
    assert.match(error.textContent, /could not load/i);
    fixture.onPoll = () => fixture.options.callback('retry-token');
    await vm.runInContext("beginBulkSearch(['alice', 'bob'])", fixture.context);
    assert.deepEqual(Array.from(fixture.context.started), ['alice', 'retry-token']);
  });

  test(`${filename} an error during render requires no polling`, async () => {
    const fixture = tokenWaitFixture(filename);
    fixture.onRender = () => fixture.options['error-callback']('fixture-error');
    assert.equal(await fixture.acquire('paid'), '');
    assert.equal(fixture.elapsed, 0);
    assert.equal(fixture.errors.length, 1);
    assert.equal(fixture.active, false);
  });

  test(`${filename} aux mount failure and timeout permit retries`, async () => {
    const fixture = tokenWaitFixture(filename);
    fixture.onRender = () => { throw new Error('render failed'); };
    assert.equal(await fixture.acquire('aux'), '');
    assert.equal(fixture.active, false);
    fixture.onRender = null;
    assert.equal(await fixture.acquire('aux'), '');
    assert.equal(fixture.elapsed, 60000);
    fixture.onPoll = () => fixture.options.callback('retry-token');
    assert.equal(await fixture.acquire('aux'), 'retry-token');
    assert.equal(fixture.scrolls, 3);
    assert.equal(fixture.active, false);
  });

  test(`${filename} missing widget ID fails fast and permits retry`, async () => {
    const fixture = tokenWaitFixture(filename);
    const turnstile = fixture.context.window.turnstile;
    const render = turnstile.render;
    turnstile.render = () => undefined;
    assert.equal(await fixture.acquire('aux'), '');
    assert.equal(fixture.elapsed, 0);
    turnstile.render = render;
    fixture.onPoll = () => fixture.options.callback('retry-token');
    assert.equal(await fixture.acquire('aux'), 'retry-token');
  });

  test(`${filename} waits up to ten seconds for the library and can retry`, async () => {
    const fixture = tokenWaitFixture(filename);
    const turnstile = fixture.context.window.turnstile;
    delete fixture.context.window.turnstile;
    assert.equal(await fixture.acquire('aux'), '');
    assert.equal(fixture.elapsed, 10000);
    fixture.context.window.turnstile = turnstile;
    fixture.onPoll = () => fixture.options.callback('retry-token');
    assert.equal(await fixture.acquire('aux'), 'retry-token');
  });

  test(`${filename} resolve button recovers from mount failure and timeout`, async () => {
    const fixture = tokenWaitFixture(filename);
    const button = { disabled: false };
    const status = { textContent: '' };
    const select = { value: '' };
    const container = fixture.context.document.getElementById();
    fixture.context.document.getElementById = id =>
      id === 'npResolveLinks' ? button : id === 'npResolveLinksStatus' ? status
        : id === 'npResolveLinkSelect' ? select : container;
    fixture.context.window.confirm = () => true;
    fixture.context.fetch = async () => ({ ok: true, json: async () => ({ results: [] }) });
    vm.runInContext(`pinnedItems = [{ localId: '1', status: 'found', username: 'alice',
      url: 'https://origin.test/alice', profile: { links: ['https://other.test/'] } }];
      renderPivotLeads = () => {}; readApiResponse = response => response.json();`, fixture.context);
    select.value = vm.runInContext('pivotLinkCandidates()[0].key', fixture.context);
    fixture.onRender = () => { throw new Error('render failed'); };
    await vm.runInContext('resolvePivotLinks()', fixture.context);
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /failed.*retry/i);
    fixture.onRender = null;
    await vm.runInContext('resolvePivotLinks()', fixture.context);
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /timed out.*retry/i);
    fixture.onPoll = () => fixture.options.callback('retry-token');
    await vm.runInContext('resolvePivotLinks()', fixture.context);
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /Resolved 0 of 1 links/);
  });

  test(`${filename} overlapping acquires share a wait without resetting the active challenge`, async () => {
    const fixture = tokenWaitFixture(filename);
    fixture.onPoll = () => {
      if (fixture.elapsed % 20100 === 0) fixture.options.callback('fixture-token');
    };
    for (const attempt of [1, 2]) {
      const first = fixture.acquire('report');
      const second = fixture.acquire('report');
      assert.equal(first, second);
      assert.deepEqual(await Promise.all([first, second]), ['fixture-token', 'fixture-token']);
      assert.equal(fixture.elapsed, attempt * 20100);
      assert.equal(fixture.renders, 1);
      assert.equal(fixture.resets, attempt - 1);
      assert.equal(fixture.active, false);
    }

  });

  test(`${filename} expiration clears a stale token before the wait returns`, async () => {
    const fixture = tokenWaitFixture(filename);
    fixture.onPoll = () => {
      fixture.options.callback('expired-token');
      fixture.options['expired-callback']();
      if (fixture.elapsed === 200) fixture.options.callback('fresh-token');
    };
    assert.equal(await fixture.acquire('paid'), 'fresh-token');
    assert.equal(fixture.elapsed, 200);
  });

  for (const available of [true, false]) {
    test(`${filename} loads ${available ? 'configured' : 'fallback'} sitekey for aux`, async () => {
      let requests = 0;
      const warnings = [];
      let rendered;
      const context = vm.createContext({
        URL, setTimeout,
        AbortSignal: { timeout: milliseconds => {
          assert.equal(milliseconds, 2500);
          return AbortSignal.timeout(milliseconds);
        } },
        console: { warn: message => warnings.push(message), error: () => {} },
        fetch: async () => {
          requests++;
          if (!available) throw new Error('offline fixture');
          return { ok: true, json: async () => ({ turnstileSitekey: 'fixture-sitekey' }) };
        },
        window: { turnstile: { render: (_container, options) => { rendered = options; return 1; } } },
        document: { getElementById: () => ({}), addEventListener: () => {} },
      });
      loadAsset(filename, context);
      const sitekey = await vm.runInContext('loadTurnstileSitekey()', context);
      assert.equal(await vm.runInContext('loadTurnstileSitekey()', context), sitekey);
      context.fixtureSitekey = sitekey;
      vm.runInContext("mountTurnstile('aux', 'fixture', fixtureSitekey)", context);
      assert.equal(rendered.sitekey, available ? 'fixture-sitekey' : '0x4AAAAAADFTcr011fUWBkXS');
      assert.equal(rendered.action, 'aux');
      assert.equal(requests, 1);
      assert.equal(warnings.length, available ? 0 : 1);
    });
  }

  test(`${filename} falls back if timeout support is unavailable`, async () => {
    const warnings = [];
    const context = vm.createContext({
      URL, setTimeout, AbortSignal: {},
      console: { warn: message => warnings.push(message), error: () => {} },
      document: { getElementById: () => null, addEventListener: () => {} },
    });
    loadAsset(filename, context);
    assert.equal(await vm.runInContext('loadTurnstileSitekey()', context), '0x4AAAAAADFTcr011fUWBkXS');
    assert.equal(warnings.length, 1);
  });
}
