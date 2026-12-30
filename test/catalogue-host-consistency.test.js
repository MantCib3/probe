'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const catalog = require('../sites.json');

const hostExceptions = new Map([
  ['BoardGameGeek', 'The account-validation API uses geekdo.com.'],
  ['Apex Legends', 'Tracker Network uses sibling profile and API hosts.'],
  ['Blogspot', 'Blogspot blogs use the Blogger brand domain as their main site.'],
  ['WordPress.com (Public)', 'Public blogs use a separate WordPress.com API host.'],
  ['shopify', 'Shopify stores use myshopify.com while the main site uses shopify.com.'],
]);

function hostMismatches(sites) {
  const mismatches = [];
  for (const site of sites.filter(site => !site.defunct)) {
    const urlHost = new URL(site.url.replaceAll('{}', 'x')).hostname.replace(/^www\./, '');
    const mainHost = new URL(site.urlMain).hostname.replace(/^www\./, '');
    if (urlHost !== mainHost && !urlHost.endsWith(`.${mainHost}`) &&
        !mainHost.endsWith(`.${urlHost}`) && !hostExceptions.has(site.name)) {
      mismatches.push(`${site.name}: url host ${urlHost}, urlMain host ${mainHost}`);
    }
  }
  return mismatches;
}

test('host comparison respects domain boundaries and ignores defunct entries', () => {
  const site = (name, url, urlMain, extra = {}) => ({ name, url, urlMain, ...extra });
  assert.deepEqual(hostMismatches([
    site('Equal', 'https://www.example.com/{}', 'https://example.com'),
    site('Profile subdomain', 'https://{}.example.com', 'https://example.com'),
    site('API subdomain', 'https://example.com/{}', 'https://api.example.com'),
    site('Retired', 'https://old.test/{}', 'https://new.test', { defunct: true }),
    site('Unrelated', 'https://notexample.com/{}', 'https://example.com'),
  ]), ['Unrelated: url host notexample.com, urlMain host example.com']);
});

test('active catalogue URL hosts match their main sites or documented exceptions', () => {
  const mismatches = hostMismatches(catalog);
  assert.deepEqual(mismatches, [], mismatches.join('\n'));
});

test('Bluesky accepts default and custom-domain handles through its public API', () => {
  const bluesky = catalog.find(site => site.name === 'Bluesky');
  assert.equal(bluesky.url.replace('{}', 'sarek.bsky.social'), 'https://bsky.app/profile/sarek.bsky.social');
  assert.equal(bluesky.checkUrl.replace('{}', 'sarek'),
    'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=sarek');
  assert.equal(bluesky.url.replace('{}', 'sarek.example.com'), 'https://bsky.app/profile/sarek.example.com');
  assert.equal(bluesky.checkUrl.replace('{}', 'sarek.example.com'),
    'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=sarek.example.com');
});
