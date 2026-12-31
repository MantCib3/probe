'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const {
  SOURCES, clearFixedSourceCache, fixedSourceUrl, normalizeIanaBootstrap, readFixedSource,
  refreshFixedSource, resolveRdapEndpoint, resolveIpRdapEndpoint,
} = require('../lib/public-data-runtime');

test('only fixed HTTPS source locations are exposed; unverified allocation sources default off', t => {
  const oldAcma = process.env.PROBE_PUBLIC_ACMA_ENABLED;
  const oldNanpa = process.env.PROBE_PUBLIC_NANPA_ENABLED;
  delete process.env.PROBE_PUBLIC_ACMA_ENABLED;
  delete process.env.PROBE_PUBLIC_NANPA_ENABLED;
  t.after(() => {
    if (oldAcma === undefined) delete process.env.PROBE_PUBLIC_ACMA_ENABLED;
    else process.env.PROBE_PUBLIC_ACMA_ENABLED = oldAcma;
    if (oldNanpa === undefined) delete process.env.PROBE_PUBLIC_NANPA_ENABLED;
    else process.env.PROBE_PUBLIC_NANPA_ENABLED = oldNanpa;
  });
  clearFixedSourceCache();
  assert.equal(fixedSourceUrl('iana-rdap'), 'https://data.iana.org/rdap/dns.json');
  assert.equal(fixedSourceUrl('acma-numbering'), 'https://www.thenumberingsystem.com.au/download/EnhancedFullDownload.zip');
  assert.equal(fixedSourceUrl('nanpa-numbering'), null);
  assert.equal(readFixedSource('acma-numbering').status, 'not_wired');
  assert.match(readFixedSource('acma-numbering').reason, /disabled/i);
  assert.match(SOURCES['nanpa-numbering'].reason, /fixed report download URL/i);
});

test('IANA bootstrap parser accepts fixed fixture data and drops insecure endpoints', () => {
  const parsed = normalizeIanaBootstrap(Buffer.from(JSON.stringify({
    publication: 'fixture-only',
    services: [
      [['test', 'bad..tld'], ['https://rdap.example.test/', 'http://bad.example/']],
      [['de'], ['https://rdap.nic.de/']],
    ],
  })));
  assert.deepEqual(parsed, [
    { tld: 'test', endpoints: ['https://rdap.example.test/'] },
    { tld: 'de', endpoints: ['https://rdap.nic.de/'] },
  ]);
  assert.equal(normalizeIanaBootstrap(Buffer.from('not json')), null);
});

test('RDAP bootstrap routes supported TLDs and reports unsupported TLD without guessing unregistered', async t => {
  clearFixedSourceCache();
  const fixture = Buffer.from(JSON.stringify({
    services: [[['test', 'au'], ['https://rdap.example.test/']]],
  }));
  const result = await refreshFixedSource('iana-rdap', {
    now: Date.parse('2026-12-31T00:00:00Z'),
    fetcher: async (source, options) => {
      assert.equal(source, 'iana-rdap');
      assert.equal(options.url, 'https://data.iana.org/rdap/dns.json');
      return fixture;
    },
  });
  assert.equal(result.rowCount, 2);
  assert.equal(result.sha256, crypto.createHash('sha256').update(fixture).digest('hex'));
  assert.deepEqual(resolveRdapEndpoint('sample.au', result), {
    status: 'ready', endpoints: ['https://rdap.example.test/'], tld: 'au',
  });
  const unsupported = resolveRdapEndpoint('sample.io', result);
  assert.equal(unsupported.status, 'unknown');
  assert.match(unsupported.reason, /No RDAP service is listed.*not mean.*unregistered/);
  assert.deepEqual(unsupported.coverage, { wired: 0, attempted: 1, directoryTlds: 2 });
});

test('runtime read starts background refresh without blocking and failed refresh keeps stale cache', async t => {
  clearFixedSourceCache();
  const bytes = Buffer.from(JSON.stringify({ services: [[['test'], ['https://rdap.example.test/']]] }));
  await refreshFixedSource('iana-rdap', {
    now: Date.parse('2026-12-01T00:00:00Z'),
    fetcher: async () => bytes,
  });
  const stale = readFixedSource('iana-rdap', {
    now: Date.parse('2026-12-03T00:00:00Z'),
    fetcher: async () => { throw new Error('fixture offline'); },
  });
  assert.equal(stale.status, 'ready');
  assert.equal(stale.stale, true);
  assert.equal(stale.fetchedAt, '2026-12-01T00:00:00.000Z');
  await assert.rejects(refreshFixedSource('iana-rdap', {
    now: Date.parse('2026-12-03T00:00:00Z'),
    fetcher: async () => { throw new Error('fixture offline'); },
  }));
  assert.equal(readFixedSource('iana-rdap', { now: Date.parse('2026-12-03T00:00:00Z') }).status, 'ready');
});

test('IANA IP bootstrap selects the most-specific IPv4 and IPv6 registry ranges', () => {
  const bootstrap = {
    rowCount: 2,
    rows: [
      { network: '192.0.0.0/8', prefixLength: 8, family: 4, endpoints: ['https://rdap.example.test/'] },
      { network: '2001:db8::/32', prefixLength: 32, family: 6, endpoints: ['https://rdap6.example.test/'] },
    ],
  };
  assert.deepEqual(resolveIpRdapEndpoint('192.0.2.1', bootstrap), {
    status: 'ready', endpoints: ['https://rdap.example.test/'], prefixLength: 8,
  });
  assert.deepEqual(resolveIpRdapEndpoint('2001:db8::1', bootstrap), {
    status: 'ready', endpoints: ['https://rdap6.example.test/'], prefixLength: 32,
  });
  assert.equal(resolveIpRdapEndpoint('203.0.113.1', bootstrap).status, 'unknown');
});
