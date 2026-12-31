'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const test = require('node:test');
const {
  SOURCES, clearFixedSourceCache, fixedSourceUrl, normalizeIanaBootstrap, readFixedSource,
  refreshFixedSource, resolveRdapEndpoint, resolveIpRdapEndpoint,
  parseAcmaAllocationZip, parseNanpaAllocationZip,
} = require('../lib/public-data-runtime');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipCsv(name, text) {
  const filename = Buffer.from(name);
  const content = Buffer.from(text);
  const compressed = zlib.deflateRawSync(content);
  const checksum = crc32(content);
  const local = Buffer.alloc(30 + filename.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(filename.length, 26);
  filename.copy(local, 30);
  const central = Buffer.alloc(46 + filename.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(filename.length, 28);
  filename.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + compressed.length, 16);
  return Buffer.concat([local, compressed, central, end]);
}

function withAllocationEnabled(t, source) {
  const keys = ['NODE_ENV', 'PROBE_STAGING', 'PROBE_SERVICE_NAME', 'RENDER_SERVICE_NAME',
    'PROBE_PUBLIC_ACMA_ENABLED', 'PROBE_PUBLIC_NANPA_ENABLED'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.NODE_ENV = 'test';
  process.env.PROBE_STAGING = '1';
  delete process.env.PROBE_SERVICE_NAME;
  delete process.env.RENDER_SERVICE_NAME;
  process.env[`PROBE_PUBLIC_${source.toUpperCase()}_ENABLED`] = '1';
}

test('only fixed HTTPS source locations are exposed; allocation sources default off', t => {
  const oldAcma = process.env.PROBE_PUBLIC_ACMA_ENABLED;
  const oldNanpa = process.env.PROBE_PUBLIC_NANPA_ENABLED;
  const oldStaging = process.env.PROBE_STAGING;
  delete process.env.PROBE_PUBLIC_ACMA_ENABLED;
  delete process.env.PROBE_PUBLIC_NANPA_ENABLED;
  delete process.env.PROBE_STAGING;
  t.after(() => {
    if (oldAcma === undefined) delete process.env.PROBE_PUBLIC_ACMA_ENABLED;
    else process.env.PROBE_PUBLIC_ACMA_ENABLED = oldAcma;
    if (oldNanpa === undefined) delete process.env.PROBE_PUBLIC_NANPA_ENABLED;
    else process.env.PROBE_PUBLIC_NANPA_ENABLED = oldNanpa;
    if (oldStaging === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = oldStaging;
  });
  clearFixedSourceCache();
  assert.equal(fixedSourceUrl('iana-rdap'), 'https://data.iana.org/rdap/dns.json');
  assert.equal(fixedSourceUrl('acma-numbering'), 'https://www.thenumberingsystem.com.au/download/EnhancedFullDownload.zip');
  assert.equal(fixedSourceUrl('nanpa-numbering'), 'https://reports.nanpa.com/public/CoCodeAssignment_Utilized_AllStates_Public.zip');
  assert.equal(readFixedSource('acma-numbering').status, 'not_wired');
  assert.match(readFixedSource('acma-numbering').reason, /operator opt-in/i);
  assert.match(SOURCES['nanpa-numbering'].reason, /staging|operator opt-in/i);
});

test('allocation sources accept staging or explicit opt-in but remain fixed-URL gated', t => {
  const old = {
    NODE_ENV: process.env.NODE_ENV,
    PROBE_STAGING: process.env.PROBE_STAGING,
    PROBE_PUBLIC_ACMA_ENABLED: process.env.PROBE_PUBLIC_ACMA_ENABLED,
    PROBE_PUBLIC_NANPA_ENABLED: process.env.PROBE_PUBLIC_NANPA_ENABLED,
  };
  t.after(() => Object.entries(old).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  process.env.NODE_ENV = 'production';
  delete process.env.PROBE_STAGING;
  process.env.PROBE_PUBLIC_ACMA_ENABLED = '1';
  process.env.PROBE_PUBLIC_NANPA_ENABLED = '1';
  assert.equal(SOURCES['acma-numbering'].enabled(), true);
  assert.equal(SOURCES['nanpa-numbering'].enabled(), true);
  assert.equal(fixedSourceUrl('nanpa-numbering'), 'https://reports.nanpa.com/public/CoCodeAssignment_Utilized_AllStates_Public.zip');
  process.env.PROBE_PUBLIC_ACMA_ENABLED = '0';
  assert.equal(SOURCES['acma-numbering'].enabled(), false);
});

test('invented ACMA-style ZIP fixture parses range schema and keeps unknown states unknown', () => {
  const archive = zipCsv('fixture.csv', [
    'Number Range Start,Number Range End,Service Type,Allocation Holder,Allocation Date,Status',
    '0412000000,0412999999,Mobile,"Example, Carrier",2020-01-01,Allocated',
    '0413000000,0413999999,Mobile,,2020-01-01,Pending review',
  ].join('\r\n'));
  const parsed = parseAcmaAllocationZip(archive);
  assert.equal(parsed.complete, false);
  assert.deepEqual(parsed.rows.map(row => [row.start, row.end, row.status]), [
    ['61412000000', '61412999999', 'allocated'],
    ['61413000000', '61413999999', 'unknown'],
  ]);
  assert.equal(parsed.rows[0].holder, 'Example, Carrier');
});

test('ACMA single-range fields accept delimited grouped digits without widening bounds', () => {
  const archive = zipCsv('fixture.csv', [
    'Number Range,Allocation Status',
    '"0400 000 000 - 0400 099 999",Allocated',
  ].join('\n'));
  const parsed = parseAcmaAllocationZip(archive);
  assert.deepEqual([parsed.rows[0].start, parsed.rows[0].end], ['61400000000', '61400099999']);
});

test('ACMA ranges reject malformed characters, wrong calling codes and invalid lengths', () => {
  for (const [start, end] of [
    ['04ABC00000', '0400999999'],
    ['12025550123', '12025550199'],
    ['041234567', '041234568'],
  ]) {
    const archive = zipCsv('fixture.csv', [
      'Number Range Start,Number Range End,Status',
      `${start},${end},Allocated`,
    ].join('\n'));
    assert.throws(() => parseAcmaAllocationZip(archive), /invalid number ranges/i);
  }
  const international = zipCsv('fixture.csv', [
    'Number Range Start,Number Range End,Status',
    '+61 412 000 000,+61 412 099 999,Allocated',
  ].join('\n'));
  assert.deepEqual(
    [parseAcmaAllocationZip(international).rows[0].start, parseAcmaAllocationZip(international).rows[0].end],
    ['61412000000', '61412099999'],
  );
});

test('invented NANPA-style ZIP fixture emits OCN, rate centre and thousand-block bounds', () => {
  const archive = zipCsv('fixture.csv', [
    'NPA,NXX,Thousands Block,Company,OCN,Rate Center,State,Status,Effective Date',
    '212,555,3,Example Telephone,1234,NEW YORK,NY,Assigned,2024-01-01',
  ].join('\n'));
  const parsed = parseNanpaAllocationZip(archive);
  assert.deepEqual(parsed.rows[0], {
    country: 'US',
    start: '12125553000',
    end: '12125553999',
    prefix: '12125553',
    status: 'allocated',
    holder: 'Example Telephone',
    serviceType: null,
    allocatedAt: '2024-01-01',
    ocn: '1234',
    rateCenter: 'NEW YORK',
  });
});

test('NANPA runtime stages only the normalized rows and provenance from its fixed source', async t => {
withAllocationEnabled(t, 'nanpa');
clearFixedSourceCache();
const archive = zipCsv('fixture.csv', [
  'NPA,NXX,Thousands Block,Company,OCN,Rate Center,State,Status,Effective Date',
  '212,555,,Example Telephone,1234,NEW YORK,NY,Assigned,2024-01-01',
].join('\n'));
const dataset = await refreshFixedSource('nanpa-numbering', {
  now: Date.parse('2026-12-31T00:00:00Z'),
  fetcher: async (source, options) => {
    assert.equal(source, 'nanpa-numbering');
    assert.equal(options.url, fixedSourceUrl('nanpa-numbering'));
    return archive;
  },
});
assert.equal(dataset.sourceUrl, fixedSourceUrl('nanpa-numbering'));
assert.equal(dataset.rowCount, 1);
assert.equal(dataset.rows[0].ocn, '1234');
assert.equal(dataset.rows[0].rateCenter, 'NEW YORK');
assert.equal(dataset.status, 'ready');
});

test('NANPA parser skips unknown territories and rejects malformed block labels', () => {
const unknownCountry = zipCsv('fixture.csv', [
  'NPA,NXX,Thousands Block,Company,OCN,Rate Center,State,Country,Status',
  '242,555,,Example Island Telco,9876,NASSAU,BS,Bahamas,Assigned',
  '212,555,,Example US Telco,1234,NEW YORK,NY,United States,Assigned',
].join('\n'));
const parsed = parseNanpaAllocationZip(unknownCountry);
assert.equal(parsed.rows.length, 1);
assert.equal(parsed.rows[0].country, 'US');
const malformedBlock = zipCsv('fixture.csv', [
  'NPA,NXX,Thousands Block,Company,OCN,Rate Center,State,Status',
  '212,555,12,Example Telephone,1234,NEW YORK,NY,Assigned',
].join('\n'));
assert.throws(() => parseNanpaAllocationZip(malformedBlock), /invalid NPA\/NXX or thousand-block/i);
});

test('allocation ZIP parser fails closed on schema errors, malformed rows, and damaged checksums', () => {
  const badSchema = zipCsv('fixture.csv', 'foo,bar\n1,2');
  assert.throws(() => parseAcmaAllocationZip(badSchema), /schema failure/i);
  const badRange = zipCsv('fixture.csv', [
    'Number Range Start,Number Range End,Status',
    'not a number,0412999999,Allocated',
  ].join('\n'));
  assert.throws(() => parseAcmaAllocationZip(badRange), /invalid number ranges/i);
  const damaged = zipCsv('fixture.csv', 'Number Range Start,Number Range End,Status\n0412000000,0412999999,Allocated');
  damaged[30 + Buffer.byteLength('fixture.csv')] ^= 0xff;
  assert.throws(() => parseAcmaAllocationZip(damaged), /checksum|ZIP|CSV/i);
});

test('allocation refresh schema failures are visible and back off instead of returning generic status', async t => {
  withAllocationEnabled(t, 'acma');
  clearFixedSourceCache();
  await assert.rejects(refreshFixedSource('acma-numbering', {
    now: Date.parse('2026-12-31T00:00:00Z'),
    fetcher: async () => zipCsv('fixture.csv', 'wrong,columns\nx,y'),
  }), /schema failure/i);
  const failed = readFixedSource('acma-numbering', {
    now: Date.parse('2026-12-31T00:00:00Z'),
    fetcher: async () => { throw new Error('must respect backoff'); },
  });
  assert.equal(failed.status, 'unknown');
  assert.match(failed.reason, /schema failure/i);
  assert.match(failed.lastRefreshError.message, /schema failure/i);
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
