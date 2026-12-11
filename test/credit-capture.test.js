'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runCreditCapture, extractMetadata } = require('../lib/credit-capture');

function charger({ refuse = false } = {}) {
  const state = { charged: 0, settled: 0, refunded: 0 };
  const charge = async credits => {
    if (refuse) throw new Error('insufficient_credits');
    state.charged += credits;
    return {
      settle: async () => { state.settled += credits; },
      refund: async () => { state.refunded += credits; },
    };
  };
  return { charge, state };
}

const HTML = '<title>Profile</title><meta name="description" content="About">'
  + '<meta property="og:title" content="OG Profile">'
  + '<meta property="og:site_name" content="Example">'
  + '<meta name="author" content="Alice">';

test('metadata fields are extracted', () => {
  const m = extractMetadata(HTML, 'https://example.com/alice');
  assert.equal(m.title, 'Profile');
  assert.equal(m.description, 'About');
  assert.equal(m.ogTitle, 'OG Profile');
  assert.equal(m.ogSiteName, 'Example');
  assert.equal(m.author, 'Alice');
  assert.ok(m.capturedAt);
});

test('regular source uses page-tools path and charges one credit on success', async () => {
  const { charge, state } = charger();
  let zyteCalled = false;
  const result = await runCreditCapture({
    action: 'metadata', url: 'https://example.com/alice', hard: false, charge,
    fetchHtml: async () => HTML,
    zyteFetch: async () => { zyteCalled = true; return HTML; },
  });
  assert.equal(result.path, 'page-tools');
  assert.equal(result.metadata.title, 'Profile');
  assert.equal(result.creditsCharged, 1);
  assert.equal(zyteCalled, false);
  assert.deepEqual(state, { charged: 1, settled: 1, refunded: 0 });
});

test('hard source uses Zyte path', async () => {
  const { charge, state } = charger();
  let directCalled = false;
  const result = await runCreditCapture({
    action: 'metadata', url: 'https://hard.example/alice', hard: true, charge,
    fetchHtml: async () => { directCalled = true; return HTML; },
    zyteFetch: async () => HTML,
  });
  assert.equal(result.path, 'zyte');
  assert.equal(directCalled, false);
  assert.equal(state.settled, 1);
});

test('gate refuses without credits and no fetch happens', async () => {
  const { charge } = charger({ refuse: true });
  let fetched = false;
  await assert.rejects(runCreditCapture({
    action: 'metadata', url: 'https://example.com/alice', hard: false, charge,
    fetchHtml: async () => { fetched = true; return HTML; },
  }), /insufficient_credits/);
  assert.equal(fetched, false);
});

test('no credit kept on capture failure', async () => {
  const { charge, state } = charger();
  await assert.rejects(runCreditCapture({
    action: 'metadata', url: 'https://example.com/alice', hard: false, charge,
    fetchHtml: async () => { throw new Error('upstream_503'); },
  }), /upstream_503/);
  assert.deepEqual(state, { charged: 1, settled: 0, refunded: 1 });
});

test('screenshot returns JPEG base64 and charges on success', async () => {
  const { charge, state } = charger();
  const result = await runCreditCapture({
    action: 'screenshot', url: 'https://example.com/alice', hard: false, charge,
    screenshot: async () => ({ screenshot: Buffer.from('jpeg-bytes').toString('base64'), mimeType: 'image/jpeg' }),
  });
  assert.equal(result.mimeType, 'image/jpeg');
  assert.ok(result.screenshot);
  assert.equal(state.settled, 1);
});

test('screenshot refuses before charging when no browser is configured', async () => {
  const { charge, state } = charger();
  await assert.rejects(runCreditCapture({
    action: 'screenshot', url: 'https://example.com/alice', hard: false, charge,
  }), /screenshot_unavailable/);
  assert.equal(state.charged, 0);
});

test('unconfigured charging refuses before any fetch', async () => {
  let fetched = false;
  await assert.rejects(runCreditCapture({
    action: 'metadata', url: 'https://example.com/alice', hard: false, charge: null,
    fetchHtml: async () => { fetched = true; return HTML; },
  }), /capture_charging_not_configured/);
  assert.equal(fetched, false);
});
