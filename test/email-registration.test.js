'use strict';

process.env.NODE_ENV = 'test';
delete process.env.PROBE_STAGING;

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { registry, registryCoverage } = require('../lib/email-registration');

let dispatch;
const createServer = http.createServer;
http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
try { require('../server'); } finally { http.createServer = createServer; }

function request(url, method = 'GET') {
  const req = new EventEmitter();
  Object.assign(req, { method, url, headers: {}, socket: {} });
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.body = '';
  res.write = chunk => { res.body += chunk; };
  res.end = chunk => { res.body += chunk || ''; res.writableEnded = true; res.emit('finish'); };
  dispatch(req, res);
  return res;
}

test('registry is available only on an identified staging deployment', () => {
  assert.equal(request('/api/email-registration').statusCode, 404);
  process.env.PROBE_STAGING = '1';
  process.env.PROBE_SERVICE_NAME = 'production';
  assert.equal(request('/api/email-registration').statusCode, 404);
  delete process.env.PROBE_SERVICE_NAME;
  assert.equal(request('/api/email-registration?email=fixture%40example.test').statusCode, 400);
  assert.equal(request('/api/email-registration', 'POST').statusCode, 400);
  delete process.env.PROBE_STAGING;
});

test('registry streams honest coverage without accepting an identifier', () => {
  process.env.PROBE_STAGING = '1';
  const res = request('/api/email-registration');
  delete process.env.PROBE_STAGING;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const events = res.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events[0], { type: 'coverage', registered: 33, associationEnabled: 2,
    registrationVerified: 0, notWired: 31 });
  assert.equal(new Set(registry.map(item => item.service)).size, 33);
  assert.equal(events.filter(item => item.type === 'module' && item.status === 'not_wired').length, 31);
  assert.equal(events.at(-1).type, 'done');
  assert.ok(registry.every(item => item.validation === 'not verified' && item.noise === 'unverified'));
});

for (const service of ['GitLab', 'WordPress', 'Patreon', 'Quizlet']) {
  test(`${service} remains not wired with a specific blocker and unperformed mailbox canary`, () => {
    const module = registry.find(item => item.service === service);
    assert.equal(module.status, 'not_wired');
    assert.equal(module.validation, 'not verified');
    assert.equal(module.canaryState, 'untested');
    assert.ok(module.reason.length > 50);
    assert.ok(module.canary.length > 50);
    assert.ok(Object.isFrozen(module.evidence));
  });
}

test('documented candidate blockers remain not wired without inventing verification', () => {
  for (const [service, blocker] of [
    ['Tumblr', /OAuth.*follows a blog/],
    ['Google', /authenticated contacts.*domain directory/],
    ['Microsoft', /authentication and directory permissions/],
    ['Microsoft Teams', /authentication and directory permissions/],
    ['Dropbox', /account ID.*sharing\.read/],
    ['Firefox', /OAuth or session authentication/],
    ['Spotify', /user ID/],
    ['Flickr', /API key.*terms remain unverified/],
    ['Etsy', /application and API key/],
  ]) {
    const module = registry.find(item => item.service === service);
    assert.equal(module.status, 'not_wired', service);
    assert.equal(module.canaryState, 'untested', service);
    assert.match(module.reason, blocker, service);
  }
});

test('every held service has an explicit review outcome', () => {
  const held = registry.filter(item => item.status === 'not_wired');
  assert.equal(held.length, 31);
  for (const item of held) {
    assert.notEqual(item.reason, 'Documentation and terms have not been reviewed.', item.service);
    assert.ok(item.reason.length > 50, item.service);
    assert.equal(item.canaryState, 'untested', item.service);
  }
  for (const service of ['LinkedIn', 'Quora', 'Codecademy', 'Plex', 'Pandora',
    'VSCO', 'Amazon', 'Walmart', 'DoorDash', 'Duolingo', 'Quizlet']) {
    assert.equal(registry.find(item => item.service === service).reason,
      'documentation/terms unverified — vendor docs inaccessible, no official mirror found');
  }
});

test('public-profile candidates cannot be promoted from synthetic association or shared hashes', () => {
  const github = registry.find(item => item.service === 'GitHub');
  assert.match(github.fixtureState, /public association tested; registration unverified/);
  assert.match(github.reason, /private emails and search omissions/);
  assert.equal(github.status, 'public_association');
  assert.equal(registry.find(item => item.service === 'Gravatar').status, 'public_association');
  assert.match(registry.find(item => item.service === 'GitLab').reason, /requires a username/);
  assert.match(registry.find(item => item.service === 'WordPress').reason, /not WordPress registration/);
  assert.match(registry.find(item => item.service === 'Patreon').reason, /OAuth/);
  assert.match(registry.find(item => item.service === 'Quizlet').reason, /documentation\/terms unverified/);
  assert.deepEqual(registryCoverage([{ status: 'public_association' }, { status: 'not_wired' },
    { status: 'registration_verified' }]), { registered: 3, associationEnabled: 1,
    registrationVerified: 1, notWired: 1 });
});
