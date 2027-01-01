'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { parseDocument } = require('htmlparser2');
const { selectOne } = require('css-select');
const { textContent } = require('domutils');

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
    'publicDataPgpConsentRow', 'publicDataPgpConsent',
    'publicPhoneControls', 'publicPhoneCountry', 'publicPhoneHint', 'publicPhonePreview',
    'publicPhoneError',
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
    URL, AbortController, AbortSignal, document, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/public-config') return { ok: true, json: async () => config };
      return { ok: true, json: async () => lookupResponse };
    },
  });
  for (const filename of ['util.js', 'profile-fields.js', 'profile-model.js', 'analyst-core.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', filename), 'utf8'), context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'node_modules/libphonenumber-js/bundle/libphonenumber-max.js'), 'utf8'), context);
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

function readableSummaryText(node) {
  return node.children.flatMap(card => card.children || [])
    .filter(child => ['public-data-meaning', 'public-data-summary'].includes(child.className))
    .map(child => child.textContent).join(' ');
}

async function lookup(type, response, value) {
  const result = client({ publicDataEnabled: true }, response);
  await settleConfig();
  result.elements.publicDataType.value = type;
  result.elements.publicDataType.events.change();
  result.elements.publicDataValue.value = value;
  if (type === 'email') result.elements.publicDataEmailConsent.checked = true;
  await result.elements.publicDataForm.events.submit({ preventDefault() {} });
  return result;
}

test('one email submission reuses GitHub results and starts one browser-local Gravatar lookup', async () => {
  const result = client({ publicDataEnabled: true }, { type: 'email', results: [
    { source: 'GitHub', status: 'found', observedAt: '2027-01-01T00:00:00Z',
      data: { profiles: [{ login: 'synthetic-user', url: 'https://github.com/synthetic-user' }] } },
  ] });
  const gravatar = [];
  const outcomes = [];
  result.context.gravatarFixture = (value, callback) => {
    gravatar.push(value);
    callback('unknown', true);
  };
  result.context.associationFixture = {
    start() {}, clear() {}, record: (...args) => outcomes.push(args),
  };
  vm.runInContext('startEmailGravatarLookup = gravatarFixture; emailAssociationController = associationFixture;', result.context);
  await settleConfig();
  result.elements.publicDataValue.value = 'synthetic@example.test';
  result.elements.publicDataEmailConsent.checked = true;
  await result.elements.publicDataForm.events.submit({ preventDefault() {} });
  assert.deepEqual(gravatar, ['synthetic@example.test']);
  assert.equal(result.calls.filter(call => call.url === '/api/email-check').length, 1);
  assert.deepEqual(outcomes, [['Gravatar', 'unknown', true, true], ['GitHub', 'found', true]]);
  assert.match(renderedText(result.elements.publicDataResults), /A public GitHub profile lists this email/);
  const card = result.elements.publicDataResults.children[0];
  assert.equal(card.children[0].textContent, 'A public GitHub profile lists this email.');
  assert.ok(card.children.some(child => child.href === 'https://github.com/synthetic-user'));
});

test('phone disclosure distinguishes server-local parsing from browser custody', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /Phone lookups send the normalized number and selected country/);
  assert.match(html, /allocation is shown only when a fresh enabled data table is available/);
  assert.match(html, /id="publicPhoneCountry"/);
});

test('rebuilt frontend bundle uses the bumped index cache key', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /script\.min\.js\?v=91/);
});

test('domain is available only through the lookup-type selector; no separate domain form remains', () => {
  const document = parseDocument(fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'));
  const section = selectOne('#publicDataSection[hidden]', document);
  assert.equal(selectOne('#publicDataType option[value="domain"]', section).attribs.value, 'domain');
  assert.equal(selectOne('#domainLookupForm', section), null);
  assert.equal(selectOne('#domainLookupValue', section), null);
  assert.equal(selectOne('#domainLookupSubmit', section), null);
  assert.doesNotMatch(textContent(section), /Check domain/);
  assert.ok(selectOne('#publicDataType option[value="phone"]', section));
  assert.ok(selectOne('#gravatarForm input[type="email"]', section));
  assert.ok(selectOne('#gravatarResult.public-data-card', section));
});

test('email-domain DNS summary derives Google SPF and DMARC policy from the pinned TXT arrays', async () => {
  const { elements } = await lookup('email', {
    type: 'email',
    results: [{
      source: 'Email Domain DNS',
      status: 'found',
      data: {
        mx: [
          { exchange: 'aspmx.l.google.com', priority: 1 },
          { exchange: 'alt1.aspmx.l.google.com', priority: 5 },
          { exchange: 'alt2.aspmx.l.google.com', priority: 5 },
          { exchange: 'alt3.aspmx.l.google.com', priority: 10 },
          { exchange: 'alt4.aspmx.l.google.com', priority: 10 },
        ],
        txt: ['v=spf1 redirect=_spf.google.com'],
        dmarc: ['v=DMARC1; p=none; sp=quarantine; rua=mailto:dmarc@fixture-mail.example.test'],
      },
    }],
  }, 'mailbox@fixture-mail.example.test');
  const text = readableSummaryText(elements.publicDataResults);
  assert.match(text, /Mail for this domain appears to be handled by Google Workspace \(5 mail servers listed\)/);
  assert.match(text, /Sender rules \(SPF\) are published and redirects SPF evaluation to _spf\.google\.com \(Google Workspace sender-policy infrastructure\)/);
  assert.match(text, /a target alone does not establish that it authorizes a particular message/);
  assert.doesNotMatch(text, /Google Workspace is listed as an authorised sender/);
  assert.match(text, /policy none for the domain, which asks receivers to monitor failures rather than quarantine or reject mail/);
  assert.match(text, /subdomains use policy quarantine, which asks receivers to treat failing mail as suspicious/);
  assert.doesNotMatch(text, /SPF: unavailable|DMARC: unavailable/);
  assert.doesNotMatch(text, /dmarc@fixture-mail\.example\.test/);
});

test('email-domain DNS distinguishes absent TXT records from unavailable TXT lookups', async () => {
  const empty = await lookup('email', {
    type: 'email',
    results: [{
      source: 'Email Domain DNS', status: 'found',
      data: { mx: [], txt: [], dmarc: [] },
    }],
  }, 'mailbox@empty-fixture.example.test');
  const emptyText = readableSummaryText(empty.elements.publicDataResults);
  assert.match(emptyText, /Sender rules \(SPF\) were not detected/);
  assert.match(emptyText, /anti-spoofing policy \(DMARC\) was not detected/);
  assert.doesNotMatch(emptyText, /unavailable/i);

  const unavailable = await lookup('email', {
    type: 'email',
    results: [{
      source: 'Email Domain DNS', status: 'unknown',
      data: { mx: null, txt: null, dmarc: null },
    }],
  }, 'mailbox@unknown-fixture.example.test');
  const unavailableText = readableSummaryText(unavailable.elements.publicDataResults);
  assert.match(unavailableText, /Sender rules \(SPF\) are unavailable/);
  assert.match(unavailableText, /anti-spoofing policy \(DMARC\) is unavailable/);
  assert.doesNotMatch(unavailableText, /SPF\) were not detected|DMARC\) was not detected/);
});

test('email-domain DNS names a non-Google provider from MX and SPF targets', async () => {
  const { elements } = await lookup('email', {
    type: 'email',
    results: [{
      source: 'Email Domain DNS', status: 'found',
      data: {
        mx: [{ exchange: 'fixture-mail.protection.outlook.com', priority: 0 }],
        txt: ['v=spf1 include:spf.protection.outlook.com -all'],
        dmarc: [],
      },
    }],
  }, 'mailbox@m365-fixture.example.test');
  const text = readableSummaryText(elements.publicDataResults);
  assert.match(text, /Microsoft 365/);
  assert.match(text, /Sender rules \(SPF\) are published and includes SPF rules from spf\.protection\.outlook\.com \(Microsoft 365 sender-policy infrastructure\)/);

  const deceptive = await lookup('email', {
    type: 'email',
    results: [{
      source: 'Email Domain DNS', status: 'found',
      data: {
        mx: [{ exchange: 'mx.evilgoogle.example.test', priority: 10 }],
        txt: ['v=spf1 -all'],
        dmarc: [],
      },
    }],
  }, 'mailbox@boundary-fixture.example.test');
  assert.match(readableSummaryText(deceptive.elements.publicDataResults), /self-hosted or unknown provider/);
  assert.doesNotMatch(readableSummaryText(deceptive.elements.publicDataResults), /Google/);
});

test('carrier, area, time-zone and allocation summaries use available runtime fields', async () => {
  const phone = await lookup('phone', {
    type: 'phone',
    results: [
      {
        source: 'Original Carrier, Area, and Time Zone',
        status: 'found',
        data: {
          originalCarrier: 'Fixture Telecom',
          area: 'Example Region',
          timeZones: ['Etc/UTC'],
          fields: {
            originalCarrier: { status: 'found', reason: 'Invented fixture match.' },
            area: { status: 'found', reason: 'Invented fixture match.' },
            timeZones: { status: 'found', reason: 'Invented fixture match.' },
          },
        },
        provenance: {
          originalCarrier: { name: 'Fixture carrier table', version: 'test-1', rowCount: 2 },
          area: { name: 'Fixture area table', version: 'test-1', rowCount: 2 },
          timeZones: { name: 'Fixture time-zone table', version: 'test-1', rowCount: 2 },
        },
      },
      {
        source: 'Original Carrier, Area, and Time Zone',
        status: 'unknown',
        data: {
          originalCarrier: null,
          area: null,
          timeZones: ['Etc/UTC'],
          fields: {
            originalCarrier: { status: 'unknown', reason: 'No matching fixture row.' },
            area: { status: 'unknown', reason: 'No matching fixture row.' },
            timeZones: { status: 'found', reason: 'Fixture time-zone match.' },
          },
        },
      },
      {
        source: 'Original Carrier, Area, and Time Zone',
        status: 'not_wired',
        data: {
          originalCarrier: null,
          area: null,
          timeZones: [],
          fields: {
            originalCarrier: { status: 'not_wired', reason: 'Fixture source disabled.' },
            area: { status: 'not_wired', reason: 'Fixture source disabled.' },
            timeZones: { status: 'not_wired', reason: 'Fixture source disabled.' },
          },
        },
      },
      {
        source: 'Number Allocation',
        status: 'found',
        meaning: 'A fixture number-block allocation was returned.',
        data: {
          allocationStatus: 'allocated',
          holder: 'Fixture Telecom',
          serviceType: 'mobile',
          allocatedAt: '2026-01-02',
          prefixLength: 7,
          ocn: '00000',
          rateCenter: 'Example Central',
        },
        provenance: { name: 'Fixture allocation table', version: 'test-1', rowCount: 3 },
      },
    ],
  }, '+61412345678');
  const text = readableSummaryText(phone.elements.publicDataResults);
  const fullText = renderedText(phone.elements.publicDataResults);
  assert.match(text, /Original carrier: Fixture Telecom; numbering area: Example Region; time zone\(s\): Etc\/UTC/);
  assert.match(text, /Carrier describes original number allocation, not the current carrier/);
  assert.match(fullText, /Provenance: \{"originalCarrier":/);
  assert.match(text, /Original carrier: unknown; numbering area: unknown; time zone\(s\): Etc\/UTC/);
  assert.match(text, /Original carrier: not available \(not wired\); numbering area: not available \(not wired\)/);
  assert.match(fullText, /Number Allocation — Found/);
  assert.match(text, /number block is listed as allocated \(listed holder: Fixture Telecom; service type: mobile; allocation date: 2026-01-02; matched prefix length: 7 digits; OCN: 00000; rate center: Example Central\)/);
  assert.match(fullText, /Provenance: \{"name":"Fixture allocation table"/);
});

test('selecting Domain routes through the shared form and shows the shared domain result panel', async () => {
  const { elements, calls, turnstileCalls } = client({ publicDataEnabled: true }, {
    type: 'domain', results: [{
      source: 'DNS', status: 'found',
      data: { meaning: 'The domain has one inventoried address; this does not prove which server serves it.', a: ['192.0.2.1'], aaaa: [], mx: null, ns: ['ns.example.test'] },
    }, {
      source: 'Internet Archive', status: 'found',
      data: { meaning: 'The public archive returned an early saved copy.', earliestSnapshots: ['20200102112233'], urls: ['https://web.archive.org/web/20200102112233/https://example.test/'],
        unsafe: 'javascript:alert(1)', markup: '<img src=x onerror=alert(1)>' },
    }],
  });
  await settleConfig();
  elements.publicDataType.value = 'domain';
  elements.publicDataValue.value = ' Example.TEST ';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  const request = calls.find(call => call.url === '/api/domain-check');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.cache, 'no-store');
  assert.deepEqual(JSON.parse(request.options.body), { value: 'example.test', cfToken: 'fixture-token' });
  assert.deepEqual(turnstileCalls, [['publicData', 'publicDataTurnstile']]);
  assert.equal(elements.publicDataResults.children.length, 2);
  const text = renderedText(elements.publicDataResults);
  assert.match(text, /192\.0\.2\.1/);
  assert.match(text, /aaaa: No entries returned/);
  assert.match(text, /mx: Unavailable/);
  assert.match(text, /ns\.example\.test/);
  assert.match(text, /20200102112233/);
  assert.doesNotMatch(text, /\bnull\b/);
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const links = descendants(elements.publicDataResults).filter(node => node.tagName === 'a');
  assert.deepEqual(links.map(node => node.href), ['https://web.archive.org/web/20200102112233/https://example.test/']);
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.equal(descendants(elements.publicDataResults).some(node => node.tagName === 'img'), false);
  assert.equal(elements.publicDataRaw.hidden, false);
  assert.match(elements.publicDataRawJson.textContent, /"type": "domain"/);
  elements.publicDataForm.events.reset();
  assert.equal(elements.publicDataResults.children.length, 0);
  assert.equal(elements.publicDataRaw.hidden, true);
});

test('shared domain form rejects blank input and missing Turnstile and explains empty results', async () => {
  const { context, elements, calls } = client({ publicDataEnabled: true }, { type: 'domain', results: [] });
  await settleConfig();
  elements.publicDataType.value = 'domain';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  assert.match(elements.publicDataStatus.textContent, /Enter a value/);
  elements.publicDataValue.value = 'example.test';
  context.acquireTurnstileToken = async () => null;
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  assert.equal(calls.some(call => call.url === '/api/domain-check'), false);
  assert.match(elements.publicDataStatus.textContent, /Unknown:.*Security check failed/);
  context.acquireTurnstileToken = async () => 'fixture-token';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  assert.match(elements.publicDataStatus.textContent, /Unknown: no source results/);
  assert.match(renderedText(elements.publicDataResults), /not evidence that the target is absent/);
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

  test('phone selector previews local numbers, respects international prefixes, and submits country only for phone', async () => {
    const { elements, calls } = client({ publicDataEnabled: true }, { type: 'phone', results: [] });
    await settleConfig();
    elements.publicDataType.value = 'phone';
    elements.publicDataType.events.change();
    assert.equal(elements.publicPhoneControls.hidden, false);
    assert.equal(elements.publicPhoneCountry.value, 'AU');
    elements.publicDataValue.value = '0412 345 678';
    elements.publicDataValue.events.input();
    assert.match(elements.publicPhonePreview.textContent, /Will check: \+61 412 345 678 \(Australia/);
    await elements.publicDataForm.events.submit({ preventDefault() {} });
    const body = JSON.parse(calls.find(call => call.url === '/api/phone-check').options.body);
    assert.deepEqual(body, { value: '+61412345678', cfToken: 'fixture-token', country: 'AU' });

    elements.publicDataValue.value = '+61 412 345 678';
    elements.publicDataValue.events.input();
    assert.match(elements.publicPhonePreview.textContent, /Will check: \+61 412 345 678/);
    elements.publicDataValue.value = '0061 412 345 678';
    elements.publicDataValue.events.input();
    assert.match(elements.publicPhonePreview.textContent, /Will check: \+61 412 345 678/);
  });

  test('invalid phone length is shown inline and does not request a token or lookup', async () => {
    const { elements, calls, turnstileCalls } = client({ publicDataEnabled: true }, { type: 'phone', results: [] });
    await settleConfig();
    elements.publicDataType.value = 'phone';
    elements.publicDataType.events.change();
    elements.publicDataValue.value = '123';
    elements.publicDataValue.events.input();
    assert.equal(elements.publicPhoneError.hidden, false);
    await elements.publicDataForm.events.submit({ preventDefault() {} });
    assert.equal(calls.some(call => call.url === '/api/phone-check'), false);
    assert.equal(turnstileCalls.length, 0);
  });
  await settleConfig();
  assert.equal(elements.publicDataSection.hidden, false);
  assert.equal(elements.publicDataEmailConsentRow.hidden, false);
  assert.equal(elements.publicDataPgpConsentRow.hidden, false);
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
  assert.match(text, /does not establish identity or account ownership/);
  assert.match(text, /Observed: 2026-12-30T00:00:00.000Z/);
  assert.equal(elements.publicDataResults.children[0].children.some(child => child.tagName === 'a'), true);
  assert.match(elements.publicDataStatus.textContent, /only\. · Lookup observed:/);
});

test('RDAP result explains no listed service and TLD coverage before raw fields', async () => {
  const { elements } = client({ publicDataEnabled: true }, {
    type: 'domain',
    results: [{
      source: 'RDAP',
      status: 'unknown',
      data: { tldCoverage: { wired: 0, attempted: 1, directoryTlds: 230 } },
      reason: 'No RDAP service is listed for this TLD; this does not mean the domain is unregistered.',
    }],
  });
  await settleConfig();
  elements.publicDataType.value = 'domain';
  elements.publicDataValue.value = 'example.test';
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  const text = renderedText(elements.publicDataResults);
  assert.match(text, /No registration service is listed.*\(0\/1 attempted TLD covered\)/);
  assert.ok(text.indexOf('No registration service') < text.indexOf('tldCoverage:'));
  assert.match(text, /does not mean the domain is unregistered/);
});

test('not-wired sources with no data show only their plain-language status and reason', async () => {
  const { elements } = client({ publicDataEnabled: true }, {
    type: 'email',
    results: [{
      source: 'Disposable Address List',
      status: 'not_wired',
      reason: 'The pinned list data is not wired.',
      data: {},
    }],
  });
  await settleConfig();
  elements.publicDataValue.value = 'fixture@example.test';
  elements.publicDataEmailConsent.checked = true;
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  const text = renderedText(elements.publicDataResults);
  assert.match(text, /This source is not enabled/);
  assert.match(text, /The pinned list data is not wired/);
  assert.doesNotMatch(text, /Structured source data|\{\}/);
});

test('OpenPGP lookup requires a separate opt-in and is reset when the address changes', async () => {
  const { elements, calls } = client({ publicDataEnabled: true }, { type: 'email', results: [] });
  await settleConfig();
  elements.publicDataValue.value = 'fixture@example.test';
  elements.publicDataEmailConsent.checked = true;
  elements.publicDataPgpConsent.checked = true;
  elements.publicDataValue.events.input();
  assert.equal(elements.publicDataPgpConsent.checked, false);
  elements.publicDataEmailConsent.checked = true;
  elements.publicDataPgpConsent.checked = true;
  await elements.publicDataForm.events.submit({ preventDefault() {} });
  const body = JSON.parse(calls.find(call => call.url === '/api/email-check').options.body);
  assert.equal(body.pgpOptIn, true);
  elements.publicDataType.value = 'domain';
  elements.publicDataType.events.change();
  assert.equal(elements.publicDataPgpConsentRow.hidden, true);
  assert.equal(elements.publicDataPgpConsent.checked, false);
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
  assert.match(text, /The domain web-address lookup failed; we do not know where it points/);
  assert.match(text, /Public certificate logs returned 3 certificate records; earliest seen 2020-01-02/);
  assert.match(text, /The registration lookup reported registration 2020-01-02/);
  assert.match(text, /saved homepage copies from 2020-01-02/);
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

test('production or missing config fails closed for the shared form and never calls lookup endpoints', async () => {
  for (const config of [{ publicDataEnabled: false }, {}, null]) {
    const { context, elements, calls, turnstileCalls } = client(config, { results: [] });
    await settleConfig();
    assert.equal(elements.publicDataSection.hidden, true);
    elements.publicDataValue.value = 'example.test';
    elements.publicDataType.value = 'domain';
    await elements.publicDataForm.events.submit({ preventDefault() {} });
    assert.equal(calls.some(call => /\/api\/(email|phone|domain)-check$/.test(call.url)), false);
    assert.equal(turnstileCalls.length, 0);
    assert.equal(vm.runInContext('publicDataFeatureEnabled', context), false);
  }
});
