'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function setup() {
  const ids = ['emailRegistration', 'publicDataType', 'publicDataValue', 'publicDataForm',
    'emailRegistrationShow', 'emailRegistrationLead', 'emailRegistrationVariant',
    'emailRegistrationUseVariant', 'emailRegistrationStatus', 'emailRegistrationResults',
    'publicDataEmailConsent', 'publicDataPgpConsent'];
  const elements = Object.fromEntries(ids.map(id => [id, {
    value: '', textContent: '', hidden: false, checked: false, children: [], events: {},
    addEventListener(name, fn) { this.events[name] = fn; },
    replaceChildren() { this.children = []; },
    appendChild(child) { this.children.push(child); },
  }]));
  elements.publicDataType.value = 'email';
  const streams = [];
  const leads = [];
  class EventSource {
    constructor(url) { this.url = url; streams.push(this); }
    close() { this.closed = true; }
    send(item) { this.onmessage({ data: JSON.stringify(item) }); }
  }
  const context = vm.createContext({
    $: id => elements[id], EventSource, setTimeout,
    probePivotHandle: handle => leads.push(handle),
    document: { createElement: () => ({ children: [], appendChild(child) { this.children.push(child); } }) },
    publicDataLine: (node, text) => node.appendChild({ textContent: text }),
  });
  const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  vm.runInContext(script.slice(script.indexOf('function initEmailRegistration()'),
    script.indexOf('\nfunction initPublicDataLookup()')), context);
  context.initEmailRegistration();
  return { elements, streams, leads };
}

test('coverage streams without an email and preserves cards on failure', () => {
  const { elements: e, streams } = setup();
  e.publicDataValue.value = 'fixture@example.test';
  e.publicDataValue.events.input();
  e.emailRegistrationShow.events.click();
  assert.equal(streams[0].url, '/api/email-registration');
  streams[0].send({ type: 'coverage', registered: 33, enabled: 0, verified: 0,
    attempted: 0, completed: 0, blocked: 0, notWired: 33 });
  streams[0].send({ type: 'module', service: 'Spotify' });
  streams[0].onerror();
  assert.match(e.emailRegistrationStatus.textContent, /0 attempted.*33 not wired.*interrupted/);
  assert.match(e.emailRegistrationResults.children[0].children[0].textContent, /Spotify could not be checked/);
  assert.equal(streams[0].closed, true);
});

test('username and Gmail variant are explicit leads, never automatic lookups', () => {
  const { elements: e, streams, leads } = setup();
  e.publicDataValue.value = 'test.name+tag@gmail.com';
  e.publicDataValue.events.input();
  assert.match(e.emailRegistrationVariant.textContent, /testname@gmail\.com/);
  assert.equal(e.emailRegistrationUseVariant.hidden, false);
  assert.equal(e.emailRegistrationLead.hidden, true);
  e.publicDataEmailConsent.checked = true;
  e.publicDataPgpConsent.checked = true;
  e.emailRegistrationUseVariant.events.click();
  assert.equal(e.publicDataValue.value, 'testname@gmail.com');
  assert.equal(e.publicDataEmailConsent.checked, false);
  assert.equal(e.publicDataPgpConsent.checked, false);
  assert.deepEqual(leads, []);
  e.emailRegistrationLead.events.click();
  assert.deepEqual(leads, ['testname']);
  assert.equal(streams.length, 0);
});
