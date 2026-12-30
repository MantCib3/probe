'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { advertisingLibraries } = require('../lib/advertising/libraries');

test('advertising libraries are link-only and explain coverage limits', () => {
  const links = advertisingLibraries('example.com');
  assert.deepEqual(links.map(link => link.platform), ['Meta', 'Google', 'TikTok', 'LinkedIn']);
  for (const link of links) {
    assert.equal(new URL(link.url).protocol, 'https:');
    assert.match(link.coverage, /absence does not mean no ads ran/);
    assert.match(link.guidance, /example\.com/);
  }
  assert.equal(new URL(links[0].url).searchParams.get('q'), 'example.com');
});
