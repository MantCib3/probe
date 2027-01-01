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
    click() { this.events.click?.(); },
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
  return { elements, streams, leads, context };
}

test('coverage streams without an email and preserves cards on failure', () => {
  const { elements: e, streams } = setup();
  e.publicDataValue.value = 'fixture@example.test';
  e.publicDataValue.events.input();
  e.emailRegistrationShow.events.click();
  assert.equal(streams[0].url, '/api/email-registration');
  streams[0].send({ type: 'coverage', registered: 33, associationEnabled: 2,
    registrationVerified: 0, notWired: 31 });
  streams[0].send({ type: 'module', service: 'Spotify' });
  streams[0].onerror();
  assert.match(e.emailRegistrationStatus.textContent, /31 not wired.*0 attempted.*interrupted/);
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

test('per-module reasons and untested canary designs are visible without inferred observations', () => {
  const { elements: e, streams } = setup();
  e.emailRegistrationShow.events.click();
  streams[0].send({ type: 'module', service: 'GitLab', methodClass: 'public API',
    candidateMethod: 'Public profile', reason: 'No email mapping is wired.',
    fixtureState: 'not tested', canaryState: 'untested', canary: 'Use only operator-owned controls.' });
  const card = e.emailRegistrationResults.children[0];
  assert.match(card.children.map(child => child.textContent || '').join(' '),
    /No email mapping is wired.*Silence canary: untested/);
  assert.match(card.children.at(-1).children[1].textContent, /operator-owned/);
});

test('reset and superseded streams cannot append stale results or errors', () => {
  const { elements: e, streams } = setup();
  e.emailRegistrationShow.events.click();
  e.emailRegistrationShow.events.click();
  streams[0].send({ type: 'module', service: 'stale' });
  streams[0].onerror();
  assert.equal(e.emailRegistrationResults.children.length, 0);
  assert.equal(e.emailRegistrationStatus.textContent, 'Loading service coverage…');
  e.publicDataForm.events.reset();
  streams[1].send({ type: 'module', service: 'stale' });
  streams[1].onerror();
  assert.equal(e.emailRegistrationResults.children.length, 0);
  assert.equal(e.emailRegistrationStatus.textContent, '');
  assert.equal(streams[1].closed, true);
});

test('public-profile usernames are bounded user-clicked leads, including partial blocked matches', () => {
  const leads = [];
  const card = { children: [], appendChild(child) { this.children.push(child); } };
  const context = vm.createContext({
    probePivotHandle: handle => leads.push(handle),
    publicDataLine: (node, text) => node.appendChild({ textContent: text }),
    document: { createElement: () => ({ events: {}, addEventListener(name, fn) { this.events[name] = fn; } }) },
  });
  const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  vm.runInContext(script.slice(script.indexOf('function renderEmailUsernameLeads('),
    script.indexOf('\nfunction initEmailRegistration()')), context);
  context.renderEmailUsernameLeads(card, { status: 'blocked', data: { profiles: [
    { login: 'fixture-user' }, { login: 'FIXTURE-user' }, { login: '<script>' },
  ] } });
  assert.equal(card.children.length, 3);
  assert.deepEqual(leads, []);
  assert.match(card.children[0].textContent, /not proof of account ownership/);
  card.children[1].events.click();
  assert.deepEqual(leads, ['fixture-user']);
  context.renderEmailUsernameLeads(card, { status: 'unknown', data: { profiles: [{ login: 'ignored' }] } });
  assert.equal(card.children.length, 3);
  assert.equal(card.children[2].href, 'https://github.com/fixture-user');
  assert.match(script, /renderEmailUsernameLeads\(card, item\)/);
});

test('association coverage counts only attempted sources and preserves blocked outcomes', () => {
  const { elements: e, streams, context } = setup();
  context.emailAssociationController.start();
  streams[0].send({ type: 'coverage', registered: 33, associationEnabled: 2, registrationVerified: 0, notWired: 31 });
  streams[0].send({ type: 'module', service: 'GitHub', status: 'public_association' });
  assert.match(e.emailRegistrationResults.children[0].children[0].textContent, /can check for a public association/);
  assert.match(e.emailRegistrationStatus.textContent, /2 attempted; 0 completed; 0 blocked/);
  context.emailAssociationController.record('GitHub', 'found', true);
  context.emailAssociationController.record('Gravatar', 'blocked', false);
  assert.match(e.emailRegistrationStatus.textContent, /2 attempted; 1 completed; 1 blocked/);
  context.emailAssociationController.record('Gravatar', 'unknown', false, false);
  assert.match(e.emailRegistrationStatus.textContent, /1 attempted; 1 completed; 0 blocked/);
});
