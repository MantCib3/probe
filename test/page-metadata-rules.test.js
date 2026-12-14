'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const metadata = require('../profile-metadata');

const site = { name: 'X', url: 'https://x.test/{}' };
const run = (hint, body, username = 'alice') => metadata.extractWith(hint, site, username, body, 'text/html');

test('embedded app state is read from a script element or a JS assignment, identity-bound', () => {
  const fields = { name: 'displayName', followers: 'stats.followers', accountId: 'id' };
  const rules = { name: [{ schema: 'account_json' }], followers: [{ schema: 'account_json' }], accountId: [{ schema: 'account_json' }] };
  const state = { props: { user: { handle: 'alice', displayName: 'Alice Smith', id: 'u_1', stats: { followers: 1200 } } } };
  const fromScript = { accountObject: { source: { script: 'script#__NEXT_DATA__' }, path: ['props', 'user'], identityKey: 'handle', fields }, fields: rules };
  assert.deepEqual(run(fromScript, `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(state)}</script>`), { name: 'Alice Smith', followers: 1200, accountId: 'u_1' });
  const fromAssignment = { ...fromScript, accountObject: { ...fromScript.accountObject, source: { assignment: 'window.__INITIAL_STATE__' } } };
  assert.deepEqual(run(fromAssignment, `<script>window.__INITIAL_STATE__ = ${JSON.stringify(state)};var x={};</script>`), { name: 'Alice Smith', followers: 1200, accountId: 'u_1' });
  const encoded = `<script>window.__INITIAL_STATE__ = JSON.parse(${JSON.stringify(JSON.stringify(state))});</script>`;
  assert.deepEqual(run(fromAssignment, encoded), { name: 'Alice Smith', followers: 1200, accountId: 'u_1' });
  assert.equal(run(fromAssignment, encoded, 'bob'), null, 'a different account object never leaks');
  assert.equal(run(fromAssignment, '<p>no state</p>'), null);
});

test('page rules need the username in the identity element and read selector, attribute and pattern', () => {
  const hint = { page: {
    identity: { selector: '.handle', pattern: '@?([\\w.-]+)' },
    fields: {
      name: { selector: 'h1.name' }, picture: { selector: 'img.avatar', attr: 'src' },
      followers: { selector: '.stats li', pattern: '([\\d.,]+[KkMm]?)\\s+followers' },
      joined: { selector: '.joined', pattern: 'Joined (.+)' }, verified: { selector: '.badge-verified', present: true },
      links: { selector: '.links a', attr: 'href', all: true },
    } },
    fields: Object.fromEntries(['name', 'picture', 'followers', 'joined', 'verified', 'links'].map(f => [f, [{ schema: 'page_dom' }]])) };
  const page = handle => `<div class="handle">@${handle}</div><h1 class="name">Alice A</h1><img class="avatar" src="https://cdn.x.test/a.jpg">
    <ul class="stats"><li>1.2K followers</li></ul><span class="joined">Joined March 2019</span><i class="badge-verified"></i>
    <div class="links"><a href="https://alice.dev">site</a><a href="/local">x</a></div>`;
  assert.deepEqual(run(hint, page('alice')), { picture: 'https://cdn.x.test/a.jpg', name: 'Alice A', links: ['https://alice.dev/'], joined: '2019-03-01', followers: 1200, verified: true });
  assert.equal(run(hint, page('someoneelse')), null, 'identity mismatch yields nothing');
  assert.equal(run(hint, '<h1 class="name">Sign in</h1>'), null, 'no identity element yields nothing');
});

test('natural-language calendar dates are timezone-independent', () => {
  const hint = {
    page: {
      identity: { selector: '.handle', pattern: '@?([\\w.-]+)' },
      fields: { joined: { selector: '.joined', pattern: 'Joined (.+)' } },
    },
    fields: { joined: [{ schema: 'page_dom' }] },
  };
  const cases = [
    { value: 'March 2019', expected: '2019-03-01' },
    { value: 'Mar 2019', expected: '2019-03-01' },
    { value: 'March 1, 2019', expected: '2019-03-01' },
    { value: '2019-03-01', expected: '2019-03-01' },
    { value: '2019-03-01T00:00:00', expected: '2019-03-01' },
    { value: '2019-03-01T00:00:00Z', expected: '2019-03-01' },
    { value: '2019-03-01T00:00:00+10:00', expected: '2019-02-28' },
    { value: 'Fri, 01 Mar 2019 00:00:00 GMT', expected: '2019-03-01' },
    { value: '1551398400', expected: '2019-03-01' },
  ];
  const script = `
    const metadata = require('./profile-metadata');
    const hint = ${JSON.stringify(hint)};
    const cases = ${JSON.stringify(cases)};
    const site = { name: 'X', url: 'https://x.test/{}' };
    const values = cases.map(({ value }) => metadata.extractWith(hint, site, 'alice',
      '<span class="handle">@alice</span><span class="joined">Joined ' + value + '</span>', 'text/html').joined);
    process.stdout.write(JSON.stringify(values));
  `;
  const output = execFileSync(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, TZ: 'Australia/Brisbane' },
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(output), cases.map(({ expected }) => expected));
});

test('invalid page and source rules are rejected', () => {
  assert.throws(() => metadata.validatePageRule({ fields: {} }), /Invalid page/);
  assert.throws(() => metadata.validatePageRule({ identity: { selector: '.h' }, fields: { followers: { selector: '.f', pattern: '(' } } }), /Invalid page/);
  assert.throws(() => metadata.validatePageRule({ identity: { selector: '.h' }, fields: { name: { selector: '.n', present: true } } }), /Invalid page/);
  const bad = { accountObject: { source: { assignment: 'a;alert(1)' }, path: [], identityKey: 'login', fields: { name: 'name' } }, fields: { name: [{ schema: 'account_json' }] } };
  assert.equal(run(bad, '<script>a;alert(1) = {"login":"alice","name":"A"}</script>'), null);
});
