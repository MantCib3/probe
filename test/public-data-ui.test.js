'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function element(id = '') {
  const node = {
    id, value: '', checked: false, hidden: false, disabled: false, textContent: '',
    children: [], events: {},
    addEventListener(name, handler) { this.events[name] = handler; },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...children) { this.children = children; this._text = ''; },
  };
  Object.defineProperty(node, 'textContent', {
    get() { return `${this._text || ''}${this.children.map(child => child.textContent || '').join('')}`; },
    set(value) { this._text = String(value ?? ''); this.children = []; },
  });
  return node;
}

function client(config, lookupResponse) {
  const ids = [
    'publicDataSection', 'publicDataForm', 'publicDataType', 'publicDataValue',
    'publicDataSubmit', 'publicDataStatus', 'publicDataResults', 'publicDataRaw',
    'publicDataRawJson', 'publicDataEmailConsentRow', 'publicDataEmailConsent',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, element(id)]));
  elements.publicDataType.value = 'email';
  const calls = [];
  const document = {
    getElementById: id => elements[id] || null,
    createElement: tag => Object.assign(element(), { tagName: tag }),
    addEventListener() {},
  };
  const context = vm.createContext({
    URL, AbortController, AbortSignal, document,
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/public-config') return { ok: true, json: async () => config };
      return { ok: true, json: async () => lookupResponse };
    },
  });
  for (const filename of ['util.js', 'profile-fields.js', 'profile-model.js', 'analyst-core.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', filename), 'utf8'), context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8'), context);
  const turnstileCalls = [];
  context.acquireTurnstileToken = async (...args) => { turnstileCalls.push(args); return 'fixture-token'; };
  vm.runInContext('initPublicDataLookup()', context);
  return { context, elements, calls, turnstileCalls };
}

async function settleConfig() {
  await new Promise(resolve => setImmediate(resolve));
}

function renderedText(node) {
  return node.textContent || '';
}

test('phone disclosure distinguishes server-local parsing from browser custody', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /Phone lookups send the number to the staging service, which parses it locally without querying an external phone-data provider/);
  assert.match(html, /format, assignment, and carrier are not verified/);
});

test('staging email lookup is explicit, POST-only, bounded, and renders meaning and provenance', async () => {
  const { elements, calls, turnstileCalls } = client({ publicDataEnabled: true }, {
    type: 'email',
    observedAt: '2026-12-30T00:00:00.000Z',
    results: [{
      source: 'GitHub',
      status: 'found',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: 'https://github.com/alice',
      data: { profiles: [{ login: 'alice', url: 'https://github.com/alice' }] },
    }],
  });
  await settleConfig();
  assert.equal(elements.publicDataSection.hidden, false);
  assert.equal(elements.publicDataEmailConsentRow.hidden, false);
  elements.publicDataValue.value = 'alice@example.test';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  assert.equal(calls.filter(call => call.url === '/api/email-check').length, 0,
    'email lookup requires the explicit external-search disclosure');
  assert.match(elements.publicDataStatus.textContent, /Confirm the email lookup disclosure/);

  elements.publicDataEmailConsent.checked = true;
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  const request = calls.find(call => call.url === '/api/email-check');
  assert.ok(request);
  assert.equal(request.options.method, 'POST');
  assert.deepEqual(JSON.parse(request.options.body), { value: 'alice@example.test', cfToken: 'fixture-token' });
  assert.deepEqual(turnstileCalls, [['publicData', 'publicDataTurnstile']]);
  const text = renderedText(elements.publicDataResults);
  assert.match(text, /GitHub — Found/);
  assert.match(text, /GitHub public user search returned 1 exact public-email match/);
  assert.match(text, /does not prove identity, ownership/);
  assert.match(text, /Observed: 2026-12-30T00:00:00.000Z/);
  assert.equal(elements.publicDataResults.children[0].children.some(child => child.tagName === 'a'), true);
  assert.match(elements.publicDataStatus.textContent, /only\. · Lookup observed:/);
});

test('unavailable maps to Unknown, domain input is normalized and raw JSON stays text', async () => {
  const { elements, calls } = client({ publicDataEnabled: true }, {
    type: 'domain',
    observedAt: '2026-12-30T00:00:00.000Z',
    limits: { snapshots: 10 },
    results: [{
      source: 'DNS',
      status: 'unavailable',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      reason: '<unavailable>',
      data: { a: null },
    }, {
      source: 'Certificate Transparency',
      status: 'found',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: { count: 3, firstSeen: '2020-01-02', lastSeen: '2026-01-30' },
    }, {
      source: 'RDAP',
      status: 'found',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: { events: [{ action: 'registration', date: '2020-01-02' }], status: ['active'] },
    }, {
      source: 'Internet Archive',
      status: 'found',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: { earliestSnapshots: ['20200102112233'] },
    }, {
      source: 'Example Not Found',
      status: 'not_found',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: {},
    }, {
      source: 'Example Unknown',
      status: 'unknown',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: {},
    }, {
      source: 'Example Blocked',
      status: 'blocked',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: {},
    }, {
      source: 'Example Invalid',
      status: 'impossible',
      observedAt: '2026-12-30T00:00:00.000Z',
      sourceUrl: null,
      data: {},
    }],
  });
  await settleConfig();
  elements.publicDataType.value = 'domain';
  elements.publicDataValue.value = 'Example.TEST';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  const request = calls.find(call => call.url === '/api/domain-check');
  assert.equal(JSON.parse(request.options.body).value, 'example.test');
  assert.equal(elements.publicDataRaw.hidden, false);
  assert.match(elements.publicDataRawJson.textContent, /"type": "domain"/);
  assert.match(elements.publicDataRawJson.textContent, /"status": "unavailable"/);
  const text = renderedText(elements.publicDataResults);
  assert.match(text, /DNS — Unknown/);
  assert.match(text, /shown as Unknown/);
  assert.equal(elements.publicDataResults.children[0].className, 'public-data-card status-unknown');
  assert.equal(elements.publicDataResults.children[0].children.some(child => child.tagName === 'unavailable'), false);
  assert.match(text, /DNS records: A unavailable/);
  assert.match(text, /Certificate Transparency: 3 certificate records; first seen 2020-01-02/);
  assert.match(text, /RDAP: registration 2020-01-02; domain status: active/);
  assert.match(text, /earliest indexed homepage captures: 2020-01-02/);
  assert.match(text, /Example Not Found — Not found/);
  assert.match(text, /Example Unknown — Unknown/);
  assert.match(text, /Example Blocked — Blocked/);
  assert.match(text, /Example Invalid — Unknown/);
  assert.deepEqual(elements.publicDataResults.children.map(card => card.className), [
    'public-data-card status-unknown', 'public-data-card status-found',
    'public-data-card status-found', 'public-data-card status-found',
    'public-data-card status-not_found', 'public-data-card status-unknown',
    'public-data-card status-blocked', 'public-data-card status-unknown',
  ]);
  assert.match(elements.publicDataStatus.textContent, / · Request limits:.* · Lookup observed:/);
});

test('production or missing config fails closed and never calls lookup endpoints', async () => {
  const { context, elements, calls } = client({ publicDataEnabled: false }, { results: [] });
  await settleConfig();
  assert.equal(elements.publicDataSection.hidden, true);
  elements.publicDataValue.value = 'example.test';
  elements.publicDataType.value = 'domain';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  assert.equal(calls.some(call => /\/api\/(email|phone|domain)-check$/.test(call.url)), false);
  assert.equal(vm.runInContext('publicDataFeatureEnabled', context), false);
});
