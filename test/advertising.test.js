'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAdsTxt, parseSellersJson, resolveSeller, parseTrackers, buildAdvertisingGraph } = require('../lib/advertising');
const { evaluate } = require('./advertising-precision');

test('ads.txt handles comments, directives, both relationships and malformed lines', () => {
  const result = parseAdsTxt('\uFEFF# comment\nExample.COM, 001, direct, CERT # hi\nexample.com, 002, RESELLER\nOWNERDOMAIN=owner.example\nbad\nfoo.example, x, wrong\nfoo.example, x, DIRECT, \n');
  assert.deepEqual(result.records, [
    { system: 'example.com', accountId: '001', relationship: 'DIRECT', certificationId: 'CERT', line: 2 },
    { system: 'example.com', accountId: '002', relationship: 'RESELLER', certificationId: null, line: 3 }
  ]);
  assert.deepEqual(result.directives, [{ name: 'ownerdomain', value: 'owner.example', line: 4 }]);
  assert.equal(result.malformed, 3);
  assert.equal(parseAdsTxt('# nothing\n').state, 'checked-empty');
  assert.equal(parseAdsTxt('broken').state, 'malformed');
});

test('seller resolution withholds confidential identity and rejects ambiguous IDs', () => {
  const sellers = parseSellersJson(JSON.stringify({ sellers: [
    { seller_id: 'p', seller_type: 'PUBLISHER', name: 'Publisher', domain: 'PUB.example' },
    { seller_id: 'c', seller_type: 'BOTH', is_confidential: 1, name: 'Secret', domain: 'secret.example' },
    { seller_id: 'd', seller_type: 'PUBLISHER' }, { seller_id: 'd', seller_type: 'BOTH' },
    { seller_id: '', seller_type: 'PUBLISHER' }
  ] }));
  assert.equal(sellers.malformed, 1);
  assert.equal(resolveSeller(sellers, 'p').seller.domain, 'pub.example');
  assert.deepEqual(resolveSeller(sellers, 'c'), { state: 'confidential',
    seller: { sellerId: 'c', sellerType: 'BOTH', confidential: true, name: null, domain: null } });
  assert.equal(resolveSeller(sellers, 'd').state, 'ambiguous');
  assert.equal(resolveSeller(sellers, 'missing').state, 'not-found');
  assert.equal(parseSellersJson('').state, 'checked-empty');
  assert.equal(parseSellersJson('{"sellers":[]}').state, 'checked-empty');
  assert.equal(parseSellersJson('{').state, 'malformed');
  assert.equal(parseSellersJson('{}').state, 'malformed');
});

test('only recognized static tracker signatures are collected without executing scripts', () => {
  const result = parseTrackers(`<!-- <script>fbq('init','123456')</script> -->
<script src="https://www.googletagmanager.com/gtm.js?id=GTM-ABC1"></script>
<script data-ad-client="ca-pub-1234567890123456"></script>
<script>gtag('config','G-ABC123'); ga('create','UA-123-4');
fbq('init','12345678'); ttq.load('C1234567890ABC'); _linkedin_partner_id = "12345";
twq('config','abcde'); clarity('init','abc123'); _hjSettings={hjid:12345};
var o={ti:'98765'}; new UET(o);</script>
<script data-src="https://www.googletagmanager.com/gtm.js?id=GTM-FAKE"></script>
<script src="https://www.googletagmanager.com.evil.example/gtm.js?id=GTM-FAKE"></script>
<p>G-FAKE fbq('init','123456')</p>`);
  assert.deepEqual(result.records.map(x => x.type).sort(), ['adsense', 'google-analytics', 'google-analytics',
    'gtm', 'hotjar', 'linkedin-insight', 'meta-pixel', 'microsoft-clarity', 'microsoft-uet', 'tiktok-pixel', 'x-pixel'].sort());
  assert.equal(parseTrackers('<p>G-ABC123</p>').state, 'checked-empty');
});

test('graph keeps evidence, provenance, commonness, and conservative ownership separate', () => {
  const provenance = { fetchedAt: '2026-01-02T03:04:05Z', sha256: 'hash' };
  const observations = [
    { domain: 'a.example', kind: 'ads.txt', source: 'a', provenance, content: 'ssp.example, 1, DIRECT' },
    { domain: 'b.example', kind: 'app-ads.txt', source: 'b', role: 'developer', content: 'ssp.example, 1, RESELLER' },
    { domain: 'c.example', kind: 'ads.txt', source: 'c', content: '' },
    { domain: 'ssp.example', kind: 'sellers.json', source: 's', content: '{"sellers":[{"seller_id":"1","seller_type":"BOTH","is_confidential":1,"name":"Secret"}]}' }
  ];
  const graph = buildAdvertisingGraph({ observations, domains: ['unavailable.example'] });
  assert.deepEqual(graph.sites, ['a.example', 'b.example', 'c.example', 'unavailable.example']);
  assert.equal(graph.associations.length, 1);
  assert.deepEqual(graph.associations[0].commonness, { domains: 2, checkedDomains: 3, totalDomains: 4 });
  assert.equal(graph.denominators.checkedDomains['sellers.json'], 1);
  assert.deepEqual(graph.ownership, []);
  assert.equal(graph.resolutions[0].state, 'confidential');
  assert.equal(graph.resolutions[0].seller.name, null);
  const l1 = graph.edges.find(x => x.level === 'L1' && x.source === 'a');
  assert.deepEqual(l1.provenance, provenance);
  assert.equal(l1.firstSeen, provenance.fetchedAt);
  assert.ok(graph.nodes.some(x => x.type === 'ad-system'));
  assert.ok(graph.nodes.some(x => x.type === 'seller-account'));
  assert.equal(graph.edges.filter(x => x.level === 'L2').length, 1);
  assert.ok(graph.edges.every(x => x.level !== 'L4'));
});

test('L3 needs two different independent verified signal types, never shared tags alone', () => {
  const observations = ['a', 'b'].map(domain => ({ domain: `${domain}.example`, kind: 'trackers', source: domain,
    content: '<script>fbq("init","123456")</script>' }));
  const a = { domains: ['a.example', 'b.example'], type: 'corporate-registry', source: 'one' };
  const b = { domains: ['b.example', 'a.example'], type: 'audited-acquisition', source: 'two' };
  assert.equal(buildAdvertisingGraph({ observations, strongSignals: [a, { ...a, source: 'two' }] }).ownership.length, 0);
  assert.equal(buildAdvertisingGraph({ observations, strongSignals: [a, { ...b, source: 'one' }] }).ownership.length, 0);
  assert.equal(buildAdvertisingGraph({ observations, strongSignals: [a, b] }).ownership.length, 1);
  assert.throws(() => buildAdvertisingGraph({ observations, strongSignals: [{ ...a, type: 'tracker' }] }), TypeError);
});

test('small synthetic precision evaluator reports denominators, false positives and misses', () => {
  const report = evaluate();
  console.log('Synthetic advertising precision report:', JSON.stringify(report));
  assert.equal(report.baseline.evaluatedPairs, 10);
  assert.deepEqual([report.baseline.tp, report.baseline.fp, report.baseline.fn], [1, 3, 1]);
  assert.deepEqual([report.conservative.tp, report.conservative.fp, report.conservative.fn], [1, 0, 1]);
  assert.equal(report.conservative.precision, 1);
  assert.equal(report.conservative.recall, 0.5);
  assert.equal(report.perSignal['shared-seller-account'].predictedPositive, 3);
  assert.equal(report.perSignal['shared-tracker'].precision, 1 / 3);
  assert.equal(report.comparison.newlyFoundTrueLinkCount, 1);
  assert.equal(report.comparison.falseMergeCount, 0);
  assert.ok(report.artifactStates['checked-empty']);
  assert.ok(report.artifactStates.malformed);
  const empty = evaluate({ observations: [], strongSignals: [], truth: [], description: 'empty' });
  assert.equal(empty.conservative.precision, null);
});
