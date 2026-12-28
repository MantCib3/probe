'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { chromium } = require('playwright');
const { ASSETS, buildAsset } = require('../build-assets');
const { usernameVariants } = require('../client/username-variants');

const root = path.join(__dirname, '..');

test('variants swap, remove, join, add and strip only existing digits', () => {
  const variants = usernameVariants('ab_cd-12');
  for (const expected of ['ab.cd-12', 'ab-cd-12', 'abcd-12', 'ab_cd.12', 'abcd12', 'ab_cd']) {
    assert.ok(variants.includes(expected), expected);
  }
  assert.deepEqual(usernameVariants('ab'), ['a.b', 'a_b', 'a-b']);
  assert.ok(usernameVariants('12_ab').includes('ab'));
});

test('variants are deterministic, case-deduplicated, bounded and exclude the original', () => {
  for (const input of ['a.b_c-d123', 'abcdefghijklmnopqrstuv', 'Ab_Ab', '_ab', 'ab__cd']) {
    const variants = usernameVariants(input);
    assert.deepEqual(variants, usernameVariants(input));
    assert.ok(variants.length <= 24);
    assert.equal(new Set(variants.map(value => value.toLowerCase())).size, variants.length);
    assert.ok(!variants.some(value => value.toLowerCase() === input.toLowerCase()));
    assert.ok(variants.every(value => /^[A-Za-z0-9._-]{1,64}$/.test(value)));
  }
  assert.equal(usernameVariants('abcdefghijklmnopqrstuv').length, 24);
});

test('invalid inputs are rejected and generated separators respect the original shape', () => {
  for (const input of ['', 'a b', 'abc!', 'ábc', 'a'.repeat(65), null, 123]) {
    assert.deepEqual(usernameVariants(input), []);
  }
  for (const value of usernameVariants('ab.cd')) {
    assert.doesNotMatch(value, /^[._-]|[._-]$|[._-]{2}/);
  }
});

test('generation has no network or DOM dependencies', () => {
  const source = fs.readFileSync(path.join(root, 'client/username-variants.js'), 'utf8');
  const context = { module: { exports: {} }, fetch() { throw new Error('network called'); } };
  vm.runInNewContext(source, context);
  assert.ok(context.module.exports.usernameVariants('ab_cd').length);
});

test('browser variants are collapsed unprobed leads and never start a scan', { timeout: 30000 }, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true, executablePath: process.env.PROBE_BROWSER_EXECUTABLE_PATH }); }
  catch (error) {
    if (/Executable doesn't exist/.test(error.message) && process.env.PROBE_REQUIRE_BROWSER !== '1') {
      t.skip('Existing Playwright browser is unavailable; no installation requested.');
      return;
    }
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage();
  const calls = [];
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const bundle = await buildAsset(ASSETS.find(asset => asset.output === 'script.min.js'));
  const css = fs.readFileSync(path.join(root, 'styles.min.css'), 'utf8');
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    calls.push(url.pathname);
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/script.min.js') return route.fulfill({ contentType: 'application/javascript', body: bundle });
    if (url.pathname === '/styles.min.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (url.pathname === '/sites.json') return route.fulfill({ json: [] });
    if (url.pathname === '/api/paid/config') return route.fulfill({ json: { enabled: false } });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://variants.example.test/', { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    window.scanRequests = [];
    window.EventSource = class {
      constructor(url) { window.scanRequests.push(url); }
      close() {}
    };
    acquireTurnstileToken = async () => null;
  });
  await page.locator('#usernameInput').fill('ab_cd12');
  assert.equal(await page.locator('#usernameVariantsList li').count(), 0);
  const before = calls.length;
  const disclosure = page.locator('#usernameVariantsDisclosure');
  assert.equal(await disclosure.evaluate(element => element.open), false);
  assert.equal(await disclosure.locator('summary').textContent(), 'Unprobed spelling leads');
  for (const selector of ['#usernameVariantsButton', '#usernameVariantsHelp', '#usernameVariantsList']) {
    assert.equal(await disclosure.locator(selector).count(), 1, `${selector} is inside the disclosure`);
  }
  await disclosure.locator('summary').click();
  await page.locator('#usernameVariantsButton').click();
  assert.match(await page.locator('#usernameVariantsHelp').textContent(), /leads only/i);
  assert.doesNotMatch(await page.locator('#usernameVariantsHelp').textContent(), /same person|other people/i);
  assert.equal(await disclosure.evaluate(element => element.open), true, 'generating leads does not close the disclosure');
  assert.equal(await disclosure.locator('summary').textContent(), 'Unprobed spelling leads');
  assert.ok(await page.locator('#usernameVariantsList li').count() > 0);
  assert.doesNotMatch(await page.locator('#usernameVariantsList').textContent(), /confidence|score|rank|status/i);
  assert.equal(await page.locator('#usernameVariantsList button').count(),
    await page.locator('#usernameVariantsList li').count(), 'each lead has its own explicit action');
  assert.equal(await page.locator('#researchToggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#researchBody').getAttribute('inert'), '');
  assert.equal(await page.locator('#paid').evaluate(element => element.open), false);
  await page.locator('#usernameVariantsList button').first().click();
  assert.equal(await page.locator('#usernameInput').inputValue(), 'ab.cd12');
  assert.equal(await page.locator('#usernameVariantsList li').count(), 0);
  await page.locator('#usernameInput').fill('another');
  assert.equal(await disclosure.evaluate(element => element.open), true, 'editing clears leads without hiding the disclosure');
  assert.equal(await page.locator('#usernameVariantsList li').count(), 0);
  await page.locator('#usernameInput').fill('ab_cd12');
  await page.locator('#usernameVariantsButton').click();
  assert.ok(await page.locator('#usernameVariantsList li').count() > 0, 'lead generation remains available after editing');
  await page.locator('#usernameVariantsList button').first().click();
  assert.equal(await page.locator('#usernameInput').inputValue(), 'ab.cd12');
  assert.deepEqual(await page.evaluate(() => window.scanRequests), []);
  assert.equal(calls.length, before);
  await page.locator('#scanBtn').click();
  await page.waitForFunction(() => window.scanRequests.length === 1);
  assert.match((await page.evaluate(() => window.scanRequests))[0], /\/api\/check\?username=ab\.cd12/);
});
