'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { ASSETS, buildAsset } = require('../build-assets');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

// One Found result (GitHub, eligible for authored activity) plus one Unknown result.
const scanResults = [
  { sourceId: 'GitHub', name: 'GitHub', category: 'developer', url: 'https://github.com/Alice', status: 'found' },
  { sourceId: 'Quiet', name: 'Quiet', category: 'social', url: 'https://quiet.example/Alice', status: 'unknown' },
];
const emptyActivity = {
  schemaVersion: 1, sourceId: 'GitHub', handle: 'Alice', observedAt: '2026-12-01T00:00:00.000Z',
  coverage: { label: 'Public/indexed only, never all', returned: 0, total: null, denominator: 'unknown' },
  items: [],
};

async function openStartPage(t) {
  const executablePath = [chromium.executablePath(), '/usr/bin/chromium'].find(file => fs.existsSync(file));
  if (!executablePath && process.env.PROBE_REQUIRE_BROWSER !== '1') {
    t.skip('No local Chromium executable; browser coverage was not run.');
    return null;
  }
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());

  const script = await buildAsset(ASSETS.find(asset => asset.output === 'script.min.js'));
  const total = scanResults.length;
  const files = {
    '/': ['text/html', read('index.html')],
    '/script.min.js': ['application/javascript', script],
    '/styles.min.css': ['text/css', read('styles.min.css')],
    '/sites.json': ['application/json', '[]'],
    '/api/public-config': ['application/json',
      JSON.stringify({ turnstileSitekey: 'fixture-sitekey', authoredActivityEnabled: true })],
    '/api/check': ['text/event-stream', [
      { type: 'start', total },
      ...scanResults.map((result, index) => ({ type: 'result', ...result, done: index + 1, total })),
      { type: 'done', done: total, total },
    ].map(message => `data: ${JSON.stringify(message)}\n\n`).join('')],
    '/api/discourse-activity': ['application/json', JSON.stringify(emptyActivity)],
  };
  const activityRequests = [];
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (pathname === '/api/discourse-activity') activityRequests.push(JSON.parse(body));
      const file = files[pathname];
      response.writeHead(file ? 200 : 404, file ? { 'content-type': file[0] } : {});
      response.end(file?.[1]);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage();
  await page.addInitScript(() => {
    let options;
    window.turnstile = {
      render(_container, widgetOptions) {
        options = widgetOptions;
        setTimeout(() => options.callback('fixture-token'), 0);
        return 1;
      },
      reset() { if (options) setTimeout(() => options.callback('fixture-token'), 0); },
    };
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.goto(origin);
  await page.locator('#usernameInput').fill('Alice');
  await page.locator('#scanBtn').click();
  await page.waitForFunction(() => document.getElementById('scanBtn').textContent === 'SCAN');
  return { page, activityRequests };
}

test('scan counts match unique source IDs, zero optional pills hide and Found filters cards', { timeout: 90000 }, async t => {
  const fixture = await openStartPage(t);
  if (!fixture) return;
  const { page } = fixture;

  const exported = await page.evaluate(() => {
    let payload;
    downloadText = text => { payload = JSON.parse(text); };
    exportJson();
    return payload;
  });
  const uniqueIds = new Set(exported.results.map(result => result.sourceId));
  assert.deepEqual([...uniqueIds].sort(), ['GitHub', 'Quiet']);
  for (const id of ['statChecked', 'statTotal', 'statAutomatic']) {
    assert.equal(await page.locator(`#${id}`).textContent(), String(uniqueIds.size), id);
  }
  assert.equal(await page.locator('.result-card').count(), uniqueIds.size);
  assert.equal(await page.locator('#statFound').textContent(), '1');
  assert.equal(await page.locator('#statUnknown').textContent(), '1');

  for (const filter of ['error', 'skipped', 'auth_required', 'other']) {
    assert.equal(await page.locator(`.stat-pill[data-status-filter="${filter}"]`).isVisible(), false, filter);
  }

  const visibleCards = page.locator('.result-card:visible');
  await page.locator('#foundOnlyToggle').evaluate(toggle => toggle.click());
  assert.equal(await visibleCards.count(), 2);
  const found = page.locator('.stat-pill[data-status-filter="found"]');
  await found.click();
  assert.equal(await visibleCards.count(), 1);
  assert.equal(await visibleCards.getAttribute('data-status'), 'found');
  await found.click();
  assert.equal(await visibleCards.count(), 2);
});

test('authored-activity picker is reachable by clicks from the start page and shows empty results', { timeout: 90000 }, async t => {
  const fixture = await openStartPage(t);
  if (!fixture) return;
  const { page, activityRequests } = fixture;

  await page.locator('.result-card[data-status="found"] .pin-btn').click();
  await page.locator('#sideNotepadTab').click();
  await page.locator('#npEvidenceGroup > summary').click();
  await page.locator('#npAuthoredActivity > summary').click();
  const picker = page.locator('#npDiscoursePinSelect');
  await picker.click();
  assert.deepEqual(await picker.locator('option').allTextContents(), ['GitHub — Alice']);
  await page.keyboard.press('Escape');
  await page.locator('#npFetchDiscourseActivity').click();

  await page.locator('#npDiscourseActivityList .np-empty')
    .filter({ hasText: 'returned no recent public posts' }).waitFor();
  assert.equal(await page.locator('.np-activity-item').count(), 0);
  assert.equal(activityRequests.length, 1);
  assert.equal(activityRequests[0].profileUrl, 'https://github.com/Alice');
});
