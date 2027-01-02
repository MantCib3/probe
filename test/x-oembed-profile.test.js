'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const sites = require('../sites.json');
const { withProfile } = require('../lib/probe-engine');

const site = sites.find(item => item.name === 'X (Twitter)');
const requested = site.checkUrl.replace(/\{\}/g, 'alice');
const result = { name: site.name, category: site.category, url: 'https://x.com/alice', status: 'found', statusCode: 200 };

test('X oEmbed author metadata is exposed only when author_url matches the requested handle', () => {
  const body = JSON.stringify({
    provider_name: 'X', author_name: 'Alice Example',
    author_url: 'https://x.com/alice',
    thumbnail_url: 'https://pbs.twimg.com/profile_images/alice/avatar.jpg',
  });
  const found = withProfile(result, site, 'alice', body, 'application/json', requested);
  assert.equal(found.profile.name, 'Alice Example');
  assert.equal(found.profile.picture, 'https://pbs.twimg.com/profile_images/alice/avatar.jpg');
  assert.equal(found.enrichment.fields.name.value, 'Alice Example');
  assert.equal(found.enrichment.fields.picture.value, 'https://pbs.twimg.com/profile_images/alice/avatar.jpg');

  const mismatch = withProfile(result, site, 'alice', JSON.stringify({
    provider_name: 'X', author_name: 'Mallory',
    author_url: 'https://x.com/mallory', thumbnail_url: 'https://pbs.twimg.com/profile_images/mallory.jpg',
  }), 'application/json', requested);
  assert.equal(mismatch.profile, undefined);
  assert.equal(mismatch.enrichment, undefined);
});

test('X oEmbed omits unsafe thumbnails while retaining identity-checked author names', () => {
  const found = withProfile(result, site, 'alice', JSON.stringify({
    provider_name: 'X', author_name: 'Alice Example',
    author_url: 'https://twitter.com/alice/',
    thumbnail_url: 'http://127.0.0.1/private.png',
  }), 'application/json', requested);
  assert.equal(found.profile.name, 'Alice Example');
  assert.equal(found.profile.picture, undefined);
  assert.equal(found.enrichment.fields.picture, undefined);
});

test('X oEmbed timeline markup alone or an untrusted author URL cannot bind metadata', () => {
  for (const authorUrl of [undefined, 'https://x.com/malice', 'https://x.com:444/alice',
    'https://x.com/alice/status/123', 'https://x.com/alice?next=1']) {
    const body = JSON.stringify({
      provider_name: 'X', author_name: 'Alice Example', author_url: authorUrl,
      html: '<a class="twitter-timeline" href="https://x.com/alice">Tweets by alice</a>',
      thumbnail_url: 'https://pbs.twimg.com/profile_images/alice/avatar.jpg',
    });
    const captured = withProfile(result, site, 'alice', body, 'application/json', requested);
    assert.equal(captured.profile, undefined);
    assert.equal(captured.enrichment, undefined);
  }
});
