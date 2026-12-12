'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { classify } = require('../lib/classifier');
const sites = require('../sites.json');

const fixtures = [
  {
    name: 'komi',
    positive: '{"id":12,"username":"alice","accountStatus":"active"}',
    missing: { status: 404, body: '{"code":1000}' },
    reflected: '{"username":"alice","accountStatus":"inactive"}',
  },
  {
    name: 'Sports Tracker',
    positive: '{"error":null,"payload":{"username":"alice","uuid":"example"}}',
    missing: { status: 200, body: '{"error":{"code":"404"},"payload":null}' },
    reflected: '{"error":{"code":"other"},"payload":null,"username":"alice"}',
  },
  {
    name: 'JBZD',
    positive: '<h2 class="user-name">\n                            alice\n                        </h2>',
    missing: { status: 404, body: '' },
    reflected: '<p>alice</p>',
  },
  {
    name: 'linux.org.ru',
    positive: '<span class="nickname">\n        alice</span>',
    missing: { status: 404, body: '' },
    reflected: '<p>alice</p>',
  },
  {
    name: 'hoo.be',
    positive: '<meta property="profile:username" content="alice"/>',
    missing: { status: 404, body: '<h3>Page Not Found</h3>' },
    reflected: '<p>alice</p>',
  },
];

for (const fixture of fixtures) {
  test(`${fixture.name} requires a matching profile identity`, () => {
    const site = sites.find(item => item.name === fixture.name);
    assert.ok(site && !site.defunct);
    const check = (status, body, username = 'alice') =>
      classify(site, username, site.url.replace('{}', username), status, {}, body, 'http', false, site.expectedStatus).status;
    assert.equal(check(200, fixture.positive), 'found');
    assert.equal(check(200, fixture.positive, 'bob'), 'unknown');
    assert.equal(check(200, fixture.reflected), 'unknown');
    assert.equal(check(fixture.missing.status, fixture.missing.body), 'not_found');
    assert.equal(check(403, fixture.positive), 'blocked');
    assert.equal(check(200, '<title>Just a moment</title>'), 'blocked');
    assert.equal(check(200, 'Please sign in to view this profile'), 'unknown');
  });
}

test('Avid Community requires one of the two verified title identity forms', () => {
  const site = sites.find(item => item.name === 'Avid Community');
  assert.ok(site && !site.undetectable);
  const check = (username, status, body) =>
    classify(site, username, site.url.replace('{}', username), status, {}, body, 'http', false, site.expectedStatus).status;
  assert.equal(check('Thayne', 200, '<title>Thayne Taylor - Avid Community</title>'), 'found');
  assert.equal(check('Admin', 200, '<title>Admin - Avid Community</title>'), 'found');
  assert.equal(check('alice', 200, '<title>Thayne Taylor - Avid Community</title>'), 'unknown');
  assert.equal(check('alice', 200, '<title>Generic profile</title>'), 'unknown');
  assert.equal(check('alice', 302, ''), 'not_found');
});

for (const fixture of [
  {
    name: 'uwu.ai',
    positive: ['<title>alice</title>', '<title>alice Vtuber / Vstreamer</title>'],
  },
  {
    name: 'Myspace',
    positive: ['<title>alice | Listen and  Stream Free Music, Albums, New Releases, Photos, Videos</title>'],
  },
]) {
  test(`${fixture.name} requires a verified title identity`, () => {
    const site = sites.find(item => item.name === fixture.name);
    assert.ok(site && !site.defunct);
    assert.ok(Array.isArray(site.positiveIdentityMarkers) && site.positiveIdentityMarkers.length);
    const check = (status, body, username = 'alice') =>
      classify(site, username, site.url.replace('{}', username), status, {}, body, 'http', false, site.expectedStatus);
    for (const body of fixture.positive) {
      assert.equal(check(200, body).status, 'found');
      assert.equal(check(200, body, 'bob').status, 'unknown');
      const conflict = check(200, `${body}${site.errorMsg}`);
      assert.equal(conflict.status, 'unknown');
      assert.ok(conflict.reasonCodes.includes('site_marker_conflict'));
    }
    for (const body of ['<p>alice</p>', '<title>Generic profile</title>']) {
      const result = check(200, body);
      assert.equal(result.status, 'unknown');
      assert.ok(result.reasonCodes.includes('site_positive_message_missing'));
    }
    const missing = check(404, '');
    assert.equal(missing.status, 'not_found');
    assert.ok(missing.reasonCodes.includes('site_specific_not_found_status'));
  });
}
