'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parsePublicPhone, lookupAllocation, allocationResultFields } = require('../lib/public-phone');

test('local Australian mobiles and bracketed landlines normalize with trunk zero removed', () => {
  const mobile = parsePublicPhone('0412 345 678', 'AU');
  const landline = parsePublicPhone('(02) 1234 5678', 'AU');
  assert.equal(mobile.e164, '+61412345678');
  assert.equal(mobile.countryCallingCode, '+61');
  assert.equal(landline.e164, '+61212345678');
  assert.equal(landline.valid, true);
});

test('international plus and 00 input are not prefixed a second time', () => {
  assert.equal(parsePublicPhone('+61 412 345 678', 'AU').e164, '+61412345678');
  assert.equal(parsePublicPhone('0061 412 345 678', 'AU').e164, '+61412345678');
  assert.equal(parsePublicPhone('+12025550123', 'AU').e164, '+12025550123');
});

test('shared calling codes are explicitly selector-asserted for local input', () => {
  const parsed = parsePublicPhone('2025550123', 'US');
  assert.equal(parsed.countryCallingCode, '+1');
  assert.equal(parsed.sharedCallingCode, true);
  assert.equal(parsed.countrySource, 'selector-asserted');
});

test('invalid length and unsupported country are rejected before a lookup can be built', () => {
  assert.equal(parsePublicPhone('123', 'AU'), null);
  assert.equal(parsePublicPhone('04123456789012345', 'AU'), null);
  assert.equal(parsePublicPhone('04abc', 'AU'), null);
  assert.equal(parsePublicPhone('0412345678', 'ZZ'), null);
});

test('allocation defaults to not wired and never infers status from valid number metadata', () => {
  const phone = parsePublicPhone('0412 345 678', 'AU');
  const result = lookupAllocation(phone);
  assert.equal(result.status, 'not_wired');
  assert.match(result.meaning, /not wired yet/);
  assert.doesNotMatch(result.meaning, /was allocated|is unassigned/);
});

test('invented allocation rows distinguish allocated, unassigned, and uncovered numbers', () => {
  const phone = parsePublicPhone('0412 345 678', 'AU');
  const dataset = {
    name: 'Invented fixture',
    sourceUrl: 'https://data.example.test/allocations.zip',
    version: 'fixture-1',
    fetchedAt: '2026-12-30T00:00:00.000Z',
    complete: false,
    rows: [
      { country: 'AU', start: '61412000000', end: '61412999999', prefix: '61412', status: 'allocated', holder: 'Example Carrier', allocatedAt: '2020', ocn: '1234', rateCenter: 'EXAMPLE' },
      { country: 'AU', start: '61413000000', end: '61413999999', prefix: '61413', status: 'unassigned' },
    ],
  };
  const allocated = lookupAllocation(phone, { enabled: true, dataset, now: Date.parse('2026-12-31T00:00:00Z') });
  assert.equal(allocated.status, 'allocated');
  assert.match(allocated.meaning, /does not prove the number is in service/);
  assert.equal(allocated.provenance.rowCount, 2);
  assert.equal(allocated.provenance.sourceUrl, 'https://data.example.test/allocations.zip');
  assert.equal(allocated.data.ocn, '1234');
  assert.equal(allocated.data.rateCenter, 'EXAMPLE');
  const outside = lookupAllocation(phone, { enabled: true, dataset: { ...dataset, rows: [] }, now: Date.parse('2026-12-31T00:00:00Z') });
  assert.equal(outside.status, 'unknown');
  assert.match(outside.meaning, /does not mean it is unassigned/);
});

test('allocation data becomes unknown only when it is more than 45 days old', () => {
  const phone = parsePublicPhone('0412 345 678', 'AU');
  const dataset = {
    fetchedAt: '2026-11-16T00:00:00.000Z',
    rows: [{ country: 'AU', start: '61412000000', end: '61412999999', status: 'allocated' }],
  };
  const exactly45Days = lookupAllocation(phone, { enabled: true, dataset, now: Date.parse('2026-12-31T00:00:00Z') });
  assert.equal(exactly45Days.status, 'allocated');
  const stale = lookupAllocation(phone, { enabled: true, dataset, now: Date.parse('2026-12-31T00:00:00.001Z') });
  assert.equal(stale.status, 'unknown');
  assert.match(stale.reason, /stale/i);
});

test('an unrecognized source allocation status stays unknown', () => {
  const phone = parsePublicPhone('0412 345 678', 'AU');
  const result = lookupAllocation(phone, {
    enabled: true,
    now: Date.parse('2026-12-31T00:00:00Z'),
    dataset: {
      fetchedAt: '2026-12-30T00:00:00.000Z',
      rows: [{ country: 'AU', start: '61412000000', end: '61412999999', status: 'pending review' }],
    },
  });
  assert.equal(result.status, 'unknown');
  assert.match(result.reason, /Unknown source status/i);
});

test('NANPA thousand-block allocation takes precedence over its NPA-NXX range', () => {
  const phone = parsePublicPhone('+12125553012', 'US');
  const result = lookupAllocation(phone, {
    enabled: true,
    now: Date.parse('2026-12-31T00:00:00Z'),
    dataset: {
      fetchedAt: '2026-12-30T00:00:00.000Z',
      rows: [
        { country: 'US', start: '12125550000', end: '12125559999', prefix: '1212555', status: 'allocated', holder: 'Broad assignment' },
        { country: 'US', start: '12125553000', end: '12125553999', prefix: '12125553', status: 'allocated', holder: 'Thousands block', ocn: '1234', rateCenter: 'NEW YORK' },
      ],
    },
  });
  assert.equal(result.status, 'allocated');
  assert.equal(result.data.holder, 'Thousands block');
  assert.equal(result.data.prefixLength, 8);
  assert.equal(result.data.ocn, '1234');
});

test('narrower overlapping allocation range wins when source prefixes are absent', () => {
  const phone = parsePublicPhone('0412 345 678', 'AU');
  const dataset = {
    fetchedAt: '2026-12-30T00:00:00.000Z',
    rows: [
      { country: 'AU', start: '61412000000', end: '61412999999', status: 'allocated', holder: 'Broad range' },
      { country: 'AU', start: '61412340000', end: '61412349999', status: 'reserved', holder: 'Narrow range' },
    ],
  };
  const result = lookupAllocation(phone, { enabled: true, dataset, now: Date.parse('2026-12-31T00:00:00Z') });
  assert.equal(result.status, 'reserved');
  assert.equal(result.data.holder, 'Narrow range');

  const conflict = lookupAllocation(phone, {
    enabled: true,
    now: Date.parse('2026-12-31T00:00:00Z'),
    dataset: { ...dataset, rows: [
      { country: 'AU', start: '61412340000', end: '61412349999', status: 'allocated', holder: 'One source row' },
      { country: 'AU', start: '61412340000', end: '61412349999', status: 'unassigned', holder: 'Conflicting row' },
    ] },
  });
  assert.equal(conflict.status, 'unknown');
  assert.match(conflict.reason, /Ambiguous overlapping/i);
});

test('recognized allocation labels map to public found status without losing the label', () => {
  for (const status of ['allocated', 'unassigned', 'reserved', 'fictional']) {
    assert.deepEqual(allocationResultFields({ status, meaning: 'Example' }), {
      status: 'found', data: { allocationStatus: status, meaning: 'Example' },
    });
  }
  assert.equal(allocationResultFields({ status: 'unknown' }).status, 'unknown');
  assert.equal(allocationResultFields({ status: 'not_wired' }).status, 'not_wired');
});
