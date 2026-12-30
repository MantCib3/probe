'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'advertising-infrastructure.js'), 'utf8');

class Element {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.handlers = {};
  }
  set textContent(value) { this.children = [String(value)]; }
  get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  appendChild(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  addEventListener(name, handler) { this.handlers[name] = handler; }
}

function setup(fetch) {
  const ids = ['advertising-form', 'request-status', 'results', 'submit-evidence', 'domain',
    'developer-domain', 'denominator', 'artefacts', 'evidence-levels', 'unresolved', 'limits', 'coverage', 'response-json'];
  const elements = Object.fromEntries(ids.map(id => [id, new Element()]));
  const document = {
    getElementById: id => elements[id],
    createElement: tag => new Element(tag),
    createTextNode: text => String(text)
  };
  vm.runInNewContext(script, { document, fetch, URL });
  return {
    elements,
    submit: () => elements['advertising-form'].handlers.submit({ preventDefault() {} })
  };
}

function descendants(element) {
  return element.children.filter(child => child instanceof Element).flatMap(child => [child, ...descendants(child)]);
}

test('posts domains once and displays delivered evidence and safe links as text', async () => {
  const body = {
    data: {
      denominators: { checkedDomains: 2 },
      artifacts: [{ kind: '<img src=x onerror=alert(1)>', state: 'unavailable' }],
      graph: { findings: [{ level: 'L1' }], associations: [{ level: 'L2' }] },
      resolutions: [{ state: 'unavailable' }],
      limits: { sellerDomains: 25, deadlineMs: 15000 },
      libraries: [{ platform: 'Meta', coverage: 'partial', url: 'https://example.com/library' },
        { platform: 'Google', url: 'javascript:alert(1)' }]
    }
  };
  const raw = JSON.stringify(body);
  const calls = [];
  const { elements: e, submit } = setup(async (...args) => {
    calls.push(args);
    return { ok: true, status: 200, text: async () => raw };
  });
  e.domain.value = ' example.com ';
  e['developer-domain'].value = ' dev.example.com ';
  await submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/staging-advertising');
  assert.equal(calls[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0][1].body), { domain: 'example.com', developerDomain: 'dev.example.com' });
  assert.match(e.denominator.textContent, /checkedDomains: 2/);
  assert.match(e.artefacts.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.match(e.artefacts.textContent, /unavailable/);
  assert.match(e['evidence-levels'].textContent, /L1/);
  assert.match(e['evidence-levels'].textContent, /L2/);
  assert.match(e.unresolved.textContent, /unavailable/);
  assert.match(e.limits.textContent, /sellerDomains: 25/);
  assert.match(e.coverage.textContent, /partial/);
  const links = descendants(e.coverage).filter(child => child.tag === 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://example.com/library');
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.match(e.coverage.textContent, /javascript:alert\(1\)/);
  assert.equal(e['response-json'].textContent, raw);
  assert.equal(e.results.hidden, false);
  assert.equal(e['submit-evidence'].disabled, false);
});

test('page explains evidence levels, red lines and static inspection limits', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'advertising-infrastructure.html'), 'utf8');
  for (const text of ['L1 Observed', 'L2 Associated', 'L3 Common control', 'L4 Attributed',
    'two independent signal types', 'human-reviewed authoritative evidence', 'never automatic',
    'do not prove common ownership', 'static only', 'Unavailable is not a negative finding']) {
    assert.ok(html.includes(text), `missing explanation: ${text}`);
  }
});

test('handles unknown response shapes, HTTP and network errors without stale results', async () => {
  let request = 0;
  const { elements: e, submit } = setup(async (_url, options) => {
    request++;
    assert.deepEqual(JSON.parse(options.body), { domain: 'example.com' });
    if (request === 1) return { ok: true, status: 200, text: async () => '{"unexpected":[1,2]}' };
    if (request === 2) return { ok: false, status: 400, text: async () => '<server error>' };
    throw new Error('offline');
  });
  e.domain.value = 'example.com';
  await submit();
  assert.equal(e.denominator.textContent, 'Not supplied in the response.');
  assert.equal(e['response-json'].textContent, '{"unexpected":[1,2]}');
  await submit();
  assert.match(e['request-status'].textContent, /HTTP 400/);
  assert.equal(e['response-json'].textContent, '<server error>');
  await submit();
  assert.equal(e.results.hidden, true);
  assert.match(e['request-status'].textContent, /Request failed/);
  assert.equal(e['submit-evidence'].disabled, false);
});
