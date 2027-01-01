'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { manualIdentityMarker } = require('../lib/manual-attempt');

const site = { name: 'Manual source fixture', url: 'https://example.test/users/{}' };
const profileUrl = 'https://example.test/users/alice';
const html = data => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;

test('structured identity identifies the requested source, not an embedded third-party X author', () => {
  for (const alternateName of [undefined, 'alice']) {
    assert.equal(manualIdentityMarker(site, 'alice',
      html({ '@type': 'Person', url: 'https://x.com/alice', alternateName }),
      'text/html', profileUrl), false);
  }
  assert.equal(manualIdentityMarker(site, 'alice',
    html({ '@type': 'Person', url: profileUrl }), 'text/html', profileUrl), true);
  assert.equal(manualIdentityMarker(site, 'alice',
    html({ '@type': 'Person', alternateName: 'alice', name: 'An article author' }),
    'text/html', profileUrl), false);
  assert.equal(manualIdentityMarker(site, 'alice',
    html({ '@type': 'Person', url: 'https://example.test/users/malice' }),
    'text/html', profileUrl), false);
  assert.equal(manualIdentityMarker(site, 'alice',
    html({ '@type': 'Person', url: 'javascript:alert(1)' }),
    'text/html', profileUrl), false);
});

test('embedded JSON uses parsed script boundaries and rejects cross-source Person URLs', () => {
  const body = '<script type="application/json">{"username":"alice","id":"account-123"}</script\t\n bar>';
  assert.equal(manualIdentityMarker(site, 'alice', body, 'text/html', profileUrl), true);
  const crossSource = '<script>window.data = {"@type":"Person","url":"https://x.com/alice"};</script>';
  assert.equal(manualIdentityMarker(site, 'alice', crossSource, 'text/html', profileUrl), false);
  const ownSource = '<script>window.data = {"@type":"Person","url":"https://example.test/users/alice"};</script>';
  assert.equal(manualIdentityMarker(site, 'alice', ownSource, 'text/html', profileUrl), true);
});
