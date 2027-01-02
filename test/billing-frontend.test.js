'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { CONSENT_TEXT, CONSENT_VERSION } = require('../lib/billing/config');

test('offline browser: paid checkbox never spends implicitly, meter and explicit job are integrated', { timeout: 180000 }, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (error) {
    if (/Executable doesn't exist/.test(error.message) && process.env.PROBE_REQUIRE_BROWSER !== '1') { t.skip('Existing Playwright browser is unavailable; no installation requested.'); return; }
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const origin = 'https://staging.example.test';
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles.min.css'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  const prefix = source.split('/* ── Constants')[0] +
    "\nfunction validateUsername(value) { return /^[a-z]+$/.test(value) ? null : 'Invalid username'; }\nasync function acquireTurnstileToken() { return 'fixture-token'; }\n";
  const calls = [];
  let enabled = false;
  const config = { enabled: false, sandbox: true, reason: 'Sandbox disabled', consentVersion: CONSENT_VERSION,
    consentText: CONSENT_TEXT, termsHash: 'a'.repeat(64),
    creditMicros: 1000000, thresholdMicros: 500000, minimumCents: 50,
    rates: [{ sourceId: 'fixture', source: 'Fixture', mode: 'http', maxRequests: 1,
      supplierMicros: 2000, marginMicros: 1000, maximumRequestMicros: 3000, maximumMicros: 3000 }] };
  let jobs = [];
  let guestState = 'active';
  let debtMicros = '2000';
  let reservedMicros = '3000';
  let collections = [];
  let recovery = null;
  let sessionAvailable = true;
  let statusCsrf = 'b'.repeat(64);
  let legacy = false;
  let recoveryCodeConfigured = false;
  const recoveryCode = 'q'.repeat(43);
  // Every request, including apparent provider/navigation URLs, is intercepted locally.
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html,
      headers: { 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:" } });
    if (url.pathname === '/script.min.js') return route.fulfill({ contentType: 'application/javascript', body: prefix });
    if (url.pathname === '/styles.min.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (!url.pathname.startsWith('/api/paid/')) return route.fulfill({ status: 404, body: '' });
    const endpoint = url.pathname.slice('/api/paid/'.length);
    calls.push({ endpoint, method: request.method(), body: request.postDataJSON(), headers: request.headers() });
    if (endpoint === 'config') return route.fulfill({ json: { ...config, enabled } });
    if (endpoint === 'status' && legacy) return route.fulfill({ status: 409, json: { error: 'legacy_currency_frozen' } });
    if (endpoint === 'status' && !sessionAvailable) return route.fulfill({ status: 401, json: { error: 'session_required' } });
    if (endpoint === 'status') return route.fulfill({ json: { state: guestState, termsHash: config.termsHash,
      csrf: statusCsrf, debtMicros, reservedMicros, paidMicros: '10000', capMicros: null,
      jobs, usage: [], collections, recovery, recoveryCodeConfigured,
      recoveryCodePending: false, recoveryEmail: null, recoveryEmailPending: false,
      currency: 'usd', remainder: { numerator: '1', denominator: '3' } } });
    if (endpoint === 'session') {
      sessionAvailable = true;
      statusCsrf = 'b'.repeat(64);
      recoveryCodeConfigured = true;
      guestState = 'new';
      return route.fulfill({ json: { csrf: 'b'.repeat(64), recoveryCode } });
    }
    if (endpoint === 'recovery-code') {
      // Staged replacement (Brief G): pending until confirmed saved.
      return route.fulfill({ json: { recoveryCode, pendingConfirmation: true } });
    }
    if (endpoint === 'recovery-code/confirm') {
      recoveryCodeConfigured = true;
      return route.fulfill({ json: { ok: true, recoveryCodeConfigured: true } });
    }
    if (endpoint === 'restore-session') {
      sessionAvailable = true;
      return route.fulfill({ json: { csrf: 'b'.repeat(64), restored: true, authorized: false } });
    }
    if (endpoint === 'setup') return route.fulfill({ json: { url: 'https://foreign.test/not-stripe', authorized: false } });
    if (endpoint === 'recovery') return route.fulfill({ json: { url: 'https://foreign.test/not-stripe', authorized: false } });
    if (endpoint === 'resume') {
      guestState = 'active';
      return route.fulfill({ json: { state: 'active' } });
    }
    if (endpoint === 'jobs') {
      jobs = [{ source: 'Fixture', state: 'reconcile', reservation_micros: '3000',
        result: { status: 'unknown', reasonCodes: ['<script>unsafe</script>'] } }];
      return route.fulfill({ status: 202, json: { id: 'fixture-job' } });
    }
    return route.fulfill({ status: 400, json: { error: 'unexpected_test_action' } });
  });
  await page.goto(origin);
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent === 'Sandbox disabled');
  assert.equal(await page.locator('#paid').isHidden(), true);
  assert.equal(await page.locator('#paidOptIn').isChecked(), false);
  assert.equal(await page.locator('#paidOptIn').isDisabled(), true);
  assert.equal(await page.locator('#sessionLabel').textContent(), 'No session');
  assert.notEqual(await page.locator('#sessionDot').getAttribute('data-state'), 'active');
  await page.locator('#sessionPill').click();
  assert.equal(await page.locator('#sessionSheet').evaluate(el => el.open), true);
  assert.equal(await page.locator('#sessionUnavailable').isVisible(), true);
  assert.equal(await page.locator('#paidRestoreSession').isDisabled(), true);
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'sessionClose');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'sessionClose');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#sessionSheet').evaluate(el => el.open), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'sessionPill');
  assert.deepEqual(calls.map(call => call.endpoint), ['config']);
  enabled = true;
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidMeter').textContent.includes('Confirmed debt'));
  assert.equal(await page.locator('#sessionLabel').textContent(), 'Session active');
  assert.equal(await page.locator('#sessionDot').getAttribute('data-state'), 'active');
  await page.locator('#sessionPill').click();
  await page.locator('#sessionClose').focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'paidRequestRecoveryEmail');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'sessionClose');
  await page.mouse.click(5, 5);
  assert.equal(await page.locator('#sessionSheet').evaluate(el => el.open), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'sessionPill');
  statusCsrf = null;
  await page.reload();
  await page.waitForFunction(() => document.getElementById('paidMeter').textContent.includes('Confirmed debt'));
  assert.equal(await page.locator('#sessionLabel').textContent(), 'No session');
  assert.notEqual(await page.locator('#sessionDot').getAttribute('data-state'), 'active');
  statusCsrf = 'b'.repeat(64);
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidMeter').textContent.includes('Confirmed debt'));
  assert.match(await page.locator('#paidRates').textContent(), /Fixture \(http, supplier-selected IP\)/);
  assert.match(await page.locator('#paidTerms').textContent(), /before promotional credits, allocated equally/);
  assert.equal(await page.locator('#paidTerms').isVisible(), false);
  await page.locator('#paidCheckTermsDetails summary').click();
  assert.equal(await page.locator('#paidTerms').isVisible(), true);
  assert.match(await page.locator('#paidMeter').textContent(), /1\/3 of one USD millionth/);
  for (const ipType of ['datacenter', 'residential']) {
    config.rates[0].ipType = ipType;
    await page.reload();
    await page.locator('#paid').evaluate(element => { element.open = true; });
    await page.waitForFunction(type => document.getElementById('paidRates').textContent.includes(`${type} IP`), ipType);
    assert.match(await page.locator('#paidRates').textContent(), new RegExp(`Fixture \\(http, ${ipType} IP\\)`));
  }
  assert.equal(await page.locator('#paidRun').isDisabled(), true);
  await page.locator('#paidOptIn').check();
  assert.equal(await page.locator('#paidRun').isEnabled(), true);
  assert.equal(calls.some(call => call.endpoint === 'setup' || call.endpoint === 'jobs'), false);
  await page.locator('#usernameInput').fill('alice');
  await page.locator('#paidRun').click();
  await page.waitForFunction(() => document.getElementById('paidJobs').textContent.includes('unknown'));
  const jobCalls = calls.filter(call => call.endpoint === 'jobs');
  assert.equal(jobCalls.length, 1);
  assert.equal(jobCalls[0].method, 'POST');
  assert.equal(jobCalls[0].body.sourceId, 'fixture');
  assert.equal(jobCalls[0].body.username, 'alice');
  assert.equal(jobCalls[0].headers['x-probe-csrf'], 'b'.repeat(64));
  assert.equal(await page.locator('#paidJobs script').count(), 0);
  assert.equal(await page.locator('#resultsGrid').textContent(), '');
  assert.match(await page.locator('#paidMeter').textContent(), /USD 0\.002000/);
  assert.equal(calls.some(call => call.endpoint === 'setup'), false);
  guestState = 'action_required';
  debtMicros = '1000000';
  reservedMicros = '0';
  collections = [{ state: 'failed', amount_cents: '100' }];
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => !document.getElementById('paidRecovery').hidden);
  assert.equal(await page.locator('#sessionLabel').textContent(), 'Action required');
  assert.equal(await page.locator('#paidRun').isDisabled(), true);
  assert.equal(await page.locator('#paidSettle').isDisabled(), true);
  await page.locator('#paidRecoveryConsent').check();
  assert.equal(await page.locator('#paidSettle').isEnabled(), true);
  assert.equal(await page.locator('#paidReplace').isEnabled(), true);
  await page.locator('#paidOptIn').check();
  assert.equal(await page.locator('#paidResume').isDisabled(), true);
  await page.locator('#paidSettle').click();
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('Invalid Stripe checkout URL'));
  assert.equal(page.url(), `${origin}/`);
  const settlements = calls.filter(call => call.endpoint === 'recovery');
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].body.settleDebt, true);
  assert.equal(settlements[0].body.consent, true);
  assert.equal(settlements[0].headers['x-probe-csrf'], 'b'.repeat(64));
  assert.equal(calls.some(call => call.endpoint === 'resume'), false);
  debtMicros = '7';
  collections = [];
  recovery = { state: 'confirmed', amount_cents: '100' };
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidRecoveryStatus').textContent.includes('confirmed'));
  assert.equal(await page.locator('#paidRun').isDisabled(), true);
  assert.equal(await page.locator('#paidResume').isDisabled(), true);
  await page.locator('#paidOptIn').check();
  assert.equal(await page.locator('#paidResume').isEnabled(), true);
  await page.locator('#paidResume').click();
  await page.waitForFunction(() => document.getElementById('paidRecovery').hidden);
  assert.equal(await page.locator('#paidRun').isEnabled(), true);
  assert.equal(calls.filter(call => call.endpoint === 'jobs').length, 1);
  guestState = 'action_required';
  debtMicros = '490000';
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidRecoveryStatus').textContent.includes('USD 0.50 minimum'));
  await page.locator('#paidRecoveryConsent').check();
  await page.locator('#paidOptIn').check();
  assert.equal(await page.locator('#paidSettle').isDisabled(), true);
  assert.equal(await page.locator('#paidResume').isDisabled(), true);
  assert.equal(await page.locator('#paidRun').isDisabled(), true);
  guestState = 'revoked';
  debtMicros = '1000000';
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => !document.getElementById('paidRecovery').hidden);
  await page.locator('#paidRecoveryConsent').check();
  await page.locator('#paidOptIn').check();
  assert.equal(await page.locator('#paidSettle').isEnabled(), true);
  assert.equal(await page.locator('#paidReplace').isDisabled(), true);
  assert.equal(await page.locator('#paidResume').isDisabled(), true);
  assert.equal(await page.locator('#sessionLabel').textContent(), 'Session revoked');
  await page.locator('#sessionPill').click();
  assert.equal(await page.locator('#paidCreateCode').isDisabled(), true);
  await page.locator('#paidCodeReplaceConsent').check();
  await page.locator('#paidCreateCode').click();
  await page.waitForFunction(() => !document.getElementById('paidCodeOutput').hidden);
  assert.equal(await page.locator('#paidNewCode').inputValue(), recoveryCode);
  assert.equal(await page.locator('#paidNewCode').getAttribute('type'), 'password');
  await page.locator('#paidRevealCode').click();
  assert.equal(await page.locator('#paidNewCode').getAttribute('type'), 'text');
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.equal(calls.filter(call => call.endpoint === 'recovery-code').length, 1);
  assert.equal(await page.locator('#paidRestoreSession').isDisabled(), true);
  sessionAvailable = false;
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidSessionStatus').textContent.includes('Session missing'));
  assert.equal(await page.locator('#sessionLabel').textContent(), 'Session missing');
  await page.locator('#sessionPill').click();
  assert.equal(await page.locator('#paidNewCode').inputValue(), '');
  guestState = 'active';
  await page.locator('#paidRestoreCode').fill(recoveryCode);
  await page.locator('#paidRestoreSession').click();
  await page.waitForFunction(() => document.getElementById('paidSessionStatus').textContent.includes('Billing session restored'));
  assert.equal(await page.locator('#paidRestoreCode').inputValue(), '');
  assert.equal(await page.locator('#sessionLabel').textContent(), 'Session active');
  assert.equal(await page.locator('#sessionDot').getAttribute('data-state'), 'active');
  assert.equal(await page.locator('#paidOptIn').isChecked(), false);
  assert.equal(await page.locator('#paidResume').isDisabled(), true);
  const restoreCall = calls.find(call => call.endpoint === 'restore-session');
  assert.equal(restoreCall.body.restore, true);
  assert.equal(restoreCall.body.recoveryCode, recoveryCode);
  assert.equal(restoreCall.body.cfToken, 'fixture-token');
  assert.equal(page.url().includes(recoveryCode), false);
  assert.equal(calls.filter(call => call.endpoint === 'jobs').length, 1);
  // A new session must save its one-time displayed code before leaving for payment setup.
  sessionAvailable = true;
  statusCsrf = null;
  guestState = 'new';
  debtMicros = '0';
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidMeter').textContent.includes('Confirmed debt'));
  await page.locator('#paidOptIn').check();
  await page.locator('#paidSetup').click();
  await page.waitForFunction(() => !document.getElementById('paidCodeOutput').hidden);
  assert.equal(await page.locator('#sessionSheet').evaluate(el => el.open), true);
  await page.locator('#sessionClose').click();
  await page.locator('#paidRefresh').click();
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('Sandbox (test payments): new'));
  await page.locator('#paidOptIn').check();
  await page.locator('#paidSetup').click();
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('Save your private recovery code'));
  assert.equal(calls.some(call => call.endpoint === 'setup'), false);
  await page.locator('#sessionPill').click();
  await page.locator('#paidCodeSaved').check();
  await page.locator('#sessionClose').click();
  await page.locator('#paidSetup').click();
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('Invalid Stripe checkout URL'));
  assert.equal(calls.filter(call => call.endpoint === 'setup').length, 1);
  // Leaving for Stripe first confirms the displayed code is saved
  // (Brief G), exactly once, before the setup call.
  const confirmCalls = calls.filter(call => call.endpoint === 'recovery-code/confirm');
  assert.equal(confirmCalls.length, 1);
  assert.deepEqual(confirmCalls[0].body, { confirmRecoveryCode: true });
  assert.equal(confirmCalls[0].headers['x-probe-csrf'], 'b'.repeat(64));
  assert.ok(calls.indexOf(confirmCalls[0]) <
    calls.findIndex(call => call.endpoint === 'setup'));
  assert.equal(await page.locator('#paidNewCode').inputValue(), '');
  assert.equal(await page.locator('#paidCodeOutput').isHidden(), true);
  legacy = true;
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('frozen AUD session'));
  assert.equal(await page.locator('#paidOptIn').isDisabled(), true);
  assert.equal(await page.locator('#paidControls').isHidden(), true);
  assert.equal(await page.locator('#sessionLabel').textContent(), 'Session frozen');
});

test('offline browser: prepaid summary and collapsed terms preserve consent gating', { timeout: 180000 }, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (error) {
    if (/Executable doesn't exist/.test(error.message) && process.env.PROBE_REQUIRE_BROWSER !== '1') { t.skip('Existing Playwright browser is unavailable; no installation requested.'); return; }
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 812 } });
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles.min.css'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  const captureControls = source.slice(source.indexOf('function paidCaptureControlsHtml('), source.indexOf('function updateNotepad()'));
  const captureAction = source.slice(source.indexOf('async function captureMetadataPin('), source.indexOf('async function capturePin('));
  const prefix = source.split('/* ── Constants')[0] + '\nfunction updateNotepad() {}\n' + captureControls +
    captureAction + "\nconst pinnedItems = [{ name: 'Fixture', url: 'https://example.test/alice' }];\n" +
    "\nasync function acquireTurnstileToken() { return 'fixture-token'; }\n";
  const calls = [];
  let sessionAvailable = false;
  let recoveryCodeConfigured = false;
  let zyteEnabled = true;
  let captureError = 'recovery_code_required';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://staging.example.test') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/script.min.js') return route.fulfill({ contentType: 'application/javascript', body: prefix });
    if (url.pathname === '/styles.min.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (url.pathname === '/api/paid/config') return route.fulfill({ json: {
      enabled: false, reason: 'Prepaid enabled', prepaid: { enabled: true, checkoutEnabled: true,
        captureEnabled: true, zyteEnabled, consentText: 'Full prepaid fixture',
        consentVersion: 'prepaid-credits-v3', packPriceCents: 700, creditsPerPack: 140, capCents: 1500 },
    } });
    calls.push(url.pathname);
    if (url.pathname === '/api/paid/status' && !sessionAvailable) return route.fulfill({ status: 401, json: { error: 'session_required' } });
    if (url.pathname === '/api/paid/status') return route.fulfill({ json: {
      state: 'new', csrf: 'fixture', debtMicros: '0', reservedMicros: '0', paidMicros: '0',
      capMicros: null, jobs: [], collections: [], recoveryCodeConfigured,
    } });
    if (url.pathname === '/api/paid/session') {
      sessionAvailable = true;
      return route.fulfill({ json: { csrf: 'fixture', recoveryCode: 'q'.repeat(43) } });
    }
    if (url.pathname === '/api/paid/recovery-code/confirm') {
      recoveryCodeConfigured = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/paid/pack') return route.fulfill({ status: 403, json: { error: 'recovery_code_required' } });
    if (url.pathname === '/api/paid/capture') return route.fulfill({ status: 403, json: { error: captureError } });
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto('https://staging.example.test/');
  await page.waitForFunction(() => document.getElementById('paidPackSummary').textContent.includes('140 credits'));
  await page.locator('#paid').evaluate(element => { element.open = true; });
  assert.match(await page.locator('#paidPackSummary').textContent(), /USD 7\.00 = 140 credits.*USD 15\.00 balance cap/);
  assert.equal(await page.locator('#paidCheckTermsDetails').isHidden(), true);
  assert.equal(await page.locator('#paidPackTerms').isVisible(), false);
  assert.equal(await page.locator('#paidPackTerms').textContent(), 'Full prepaid fixture');
  assert.ok((await page.locator('#paidPack details summary').boundingBox()).height >= 44);
  assert.ok((await page.locator('#paidPackConsent').locator('..').boundingBox()).height >= 44);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const navBounds = await page.locator('#sessionPill').boundingBox();
  const menuBounds = await page.locator('#hamburger').boundingBox();
  assert.ok(navBounds.x + navBounds.width <= menuBounds.x);
  assert.ok(menuBounds.x + menuBounds.width <= 390);
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  assert.equal(calls.includes('/api/paid/pack'), false);
  await page.locator('#paidPack details summary').click();
  assert.equal(await page.locator('#paidPackTerms').isVisible(), true);
  await page.locator('#paidPackConsent').check();
  await page.locator('#paidCountry').selectOption('US');
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  assert.match(await page.locator('#paidPackStatus').textContent(), /Create and save a recovery code first/);
  const controls = await page.evaluate(() => paidCaptureControlsHtml(0));
  assert.match(controls, /Create and save a recovery code first/);
  assert.match(controls, /np-capture-meta[^>]*disabled/);
  assert.match(controls, /np-capture-shot[^>]*disabled/);
  await page.locator('#sessionPill').click();
  await page.locator('#paidCodeReplaceConsent').check();
  await page.locator('#paidCreateCode').click();
  await page.waitForFunction(() => !document.getElementById('paidCodeOutput').hidden);
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  await page.locator('#paidCodeSaved').check();
  await page.locator('#sessionClose').click();
  assert.equal(await page.locator('#paidBuyPack').isEnabled(), true);
  await page.locator('#paidBuyPack').click();
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('Create and save a recovery code first'));
  assert.ok(calls.indexOf('/api/paid/recovery-code/confirm') < calls.indexOf('/api/paid/pack'));
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  await page.locator('#paidPackConsent').uncheck();
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  recoveryCodeConfigured = false;
  await page.evaluate(async () => {
    const btn = document.createElement('button');
    await captureMetadataPin(0, btn);
  });
  assert.equal(await page.evaluate(() => pinnedItems[0].captureError), 'Create and save a recovery code first.');
  assert.equal(calls.includes('/api/paid/capture'), false);
  recoveryCodeConfigured = true;
  page.once('dialog', dialog => dialog.accept());
  await page.evaluate(async () => {
    const btn = document.createElement('button');
    await captureMetadataPin(0, btn);
  });
  assert.equal(await page.evaluate(() => pinnedItems[0].captureError), 'Create and save a recovery code first.');
  assert.equal(calls.filter(call => call === '/api/paid/capture').length, 1);
  assert.match(await page.evaluate(() => paidCaptureControlsHtml(0)), /np-capture-meta[^>]*disabled/);
  zyteEnabled = false;
  captureError = 'paid_zyte_disabled';
  await page.reload();
  await page.waitForFunction(() => document.getElementById('paidRates').textContent.includes('regular sources only'));
  await page.waitForFunction(() => document.getElementById('paidSessionStatus').textContent.includes('recovery code is configured'));
  const regularControls = await page.evaluate(() => paidCaptureControlsHtml(0));
  assert.doesNotMatch(regularControls, /np-capture-meta[^>]*disabled/);
  assert.match(regularControls, /np-capture-shot[^>]*disabled/);
  await page.evaluate(async () => captureMetadataPin(0, document.createElement('button'), 'screenshot'));
  assert.equal(await page.evaluate(() => pinnedItems[0].captureError), 'Screenshots are currently unavailable.');
  assert.equal(calls.filter(call => call === '/api/paid/capture').length, 1);
  page.once('dialog', dialog => dialog.accept());
  await page.evaluate(async () => captureMetadataPin(0, document.createElement('button')));
  assert.equal(await page.evaluate(() => pinnedItems[0].captureError), 'Hard-source capture and screenshots are currently unavailable.');
  assert.equal(calls.filter(call => call === '/api/paid/capture').length, 2);
});

test('offline browser: invite submission is private and admission failures are generic', { timeout: 180000 }, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true, executablePath: process.env.PROBE_BROWSER_EXECUTABLE_PATH }); }
  catch (error) {
    if (/Executable doesn't exist/.test(error.message) && process.env.PROBE_REQUIRE_BROWSER !== '1') { t.skip('Existing Playwright browser is unavailable; no installation requested.'); return; }
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage();
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'script.js'), 'utf8').split('/* ── Constants')[0] +
    "\nfunction updateNotepad() {}\nasync function acquireTurnstileToken() { return 'fixture-token'; }\n";
  const requests = [];
  let failure = 'invite_required';
  let packUnderReview = false;
  let packOutcome = null;
  const prepaid = { enabled: true, checkoutEnabled: true, captureEnabled: false, zyteEnabled: true,
    admissionRequired: true, admissionEnabled: false, consentText: 'Terms', consentVersion: 'v1',
    packPriceCents: 700, creditsPerPack: 140, capCents: 1500 };
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'https://staging.example.test') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/script.min.js') return route.fulfill({ contentType: 'application/javascript', body: source });
    if (url.pathname === '/api/paid/config') return route.fulfill({ json: {
      enabled: false, sandbox: false, environment: 'staging', reason: 'Prepaid', prepaid,
    } });
    if (url.pathname.startsWith('/api/paid/')) requests.push({ path: url.pathname, body: request.postDataJSON() });
    if (url.pathname === '/api/paid/status') return route.fulfill({ json: {
      state: 'active', csrf: 'fixture', debtMicros: '0', reservedMicros: '0', paidMicros: '0',
      capMicros: null, jobs: [], collections: [], recoveryCodeConfigured: true,
      credits: { balanceCredits: 140, reservedCredits: 0,
        packPurchase: packUnderReview
          ? { state: 'uncertain', reviewReason: 'billing_address_invalid' }
          : packOutcome },
    } });
    if (url.pathname === '/api/paid/pack') return route.fulfill({ status: 403, json: {
      error: failure, ...(failure === 'pack_checkout_country_mismatch' ? { originalCountry: 'US' } : {}),
    } });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://staging.example.test/');
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('active'));
  await page.locator('#paid').evaluate(element => { element.open = true; });
  assert.doesNotMatch(await page.locator('#paidStatus').textContent(), /sandbox/i);
  assert.match(await page.locator('#paidPackSummary').textContent(), /New admissions are currently unavailable/);
  assert.match(await page.locator('#paidRates').textContent(), /capture is currently unavailable/);
  assert.equal(await page.locator('#paidInviteCode').isVisible(), true);
  await page.locator('#paidPackConsent').check();
  await page.locator('#paidCountry').selectOption('OTHER');
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  assert.match(await page.locator('#paidPackStatus').textContent(), /currently unavailable.*No charge/);
  await page.locator('#paidCountry').selectOption('AU');
  for (const code of ['invite_required', 'prepaid_admission_closed', 'beta_pack_cap_reached', 'unexpected secret detail']) {
    failure = code;
    await page.locator('#paidInviteCode').fill(' private-invite ');
    await page.locator('#paidBuyPack').click();
    await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('Check your eligibility') &&
      document.getElementById('paidBuyPack').disabled === false);
    assert.equal(await page.locator('#paidInviteCode').inputValue(), '');
    assert.doesNotMatch(await page.locator('#paidStatus').textContent(), /invite_required|prepaid_admission_closed|beta_pack_cap_reached|secret detail|private-invite/);
  }
  for (const code of ['territory_unavailable', 'invalid_billing_country']) {
    failure = code;
    await page.locator('#paidInviteCode').fill(' private-invite ');
    await page.locator('#paidBuyPack').click();
    await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('unavailable') &&
      document.getElementById('paidStatus').textContent.includes('No charge'));
    assert.equal(await page.locator('#paidInviteCode').inputValue(), '');
    assert.doesNotMatch(await page.locator('#paidStatus').textContent(), /territory_unavailable|invalid_billing_country|private-invite/);
  }
  failure = 'pack_purchase_pending_operator_review';
  await page.locator('#paidInviteCode').fill(' private-invite ');
  await page.locator('#paidBuyPack').click();
  await page.waitForFunction(() => document.getElementById('paidStatus').textContent.includes('earlier checkout is still pending'));
  assert.doesNotMatch(await page.locator('#paidStatus').textContent(), /pack_purchase_pending_operator_review|private-invite/);
  assert.deepEqual(requests.filter(item => item.path === '/api/paid/pack').map(item => item.body.inviteCode),
    Array(7).fill('private-invite'));
  assert.ok(requests.filter(item => item.path === '/api/paid/pack').every(item => item.body.country === 'AU'));
  for (const [code, explanation] of [
    ['pack_checkout_country_mismatch', 'the United States'],
    ['pack_checkout_legacy_country', 'no recorded billing country'],
    ['pack_checkout_legacy_address', 'required billing address'],
  ]) {
    failure = code;
    await page.locator('#paidBuyPack').click();
    await page.waitForFunction(text => document.getElementById('paidStatus').textContent.includes(text) &&
      document.getElementById('paidBuyPack').disabled === false, explanation);
    const text = await page.locator('#paidStatus').textContent();
    assert.match(text, /contact support/i);
    assert.match(text, /try again after it expires/i);
    assert.match(text, /do not pay it/i);
    assert.match(text, /normally expires after 24 hours.*may take longer/i);
    assert.doesNotMatch(text, /select its original country/i);
    assert.doesNotMatch(text, /pack_checkout_/);
  }
  await page.locator('#paidBuyPack').click();
  await page.waitForFunction(() => document.getElementById('paidBuyPack').disabled === false);
  assert.equal(Object.hasOwn(requests.filter(item => item.path === '/api/paid/pack').at(-1).body, 'inviteCode'), false);
  assert.equal(requests.filter(item => item.path !== '/api/paid/pack').some(item => item.body?.inviteCode), false);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  packUnderReview = true;
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidPackStatus').textContent.includes('under review'));
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  assert.doesNotMatch(await page.locator('#paidPackStatus').textContent(), /billing_address_invalid|refund completed|cap_exceeded/);
  packUnderReview = false;
  for (const [state, reviewReason] of [['refunded', 'billing_address_invalid'], ['disputed', 'dispute_open']]) {
    packOutcome = { state, reviewReason };
    prepaid.checkoutEnabled = true;
    await page.reload();
    await page.locator('#paid').evaluate(element => { element.open = true; });
    await page.waitForFunction(() => document.getElementById('paidPackStatus').textContent.includes('refund may be pending or completed'));
    assert.match(await page.locator('#paidPackStatus').textContent(), /Select Australia/);
    assert.doesNotMatch(await page.locator('#paidPackStatus').textContent(), /billing_address_invalid|dispute_open|under review/);
    await page.locator('#paidPackConsent').check();
    await page.locator('#paidCountry').selectOption('OTHER');
    assert.match(await page.locator('#paidPackStatus').textContent(), /currently unavailable.*No charge/);
    assert.match(await page.locator('#paidPackStatus').textContent(), /refund may be pending or completed/);
    assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
    await page.locator('#paidCountry').selectOption('AU');
    assert.match(await page.locator('#paidPackStatus').textContent(), /refund may be pending or completed/);
    assert.equal(await page.locator('#paidBuyPack').isEnabled(), true);
    prepaid.checkoutEnabled = false;
    await page.reload();
    await page.locator('#paid').evaluate(element => { element.open = true; });
    await page.waitForFunction(() => document.getElementById('paidPackStatus').textContent.includes('refund may be pending or completed'));
    assert.match(await page.locator('#paidPackStatus').textContent(), /checkout is currently unavailable/);
    assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
  }
  packOutcome = null;
  prepaid.checkoutEnabled = false;
  await page.reload();
  await page.locator('#paid').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => document.getElementById('paidPackStatus').textContent.includes('checkout is currently unavailable'));
  assert.equal(await page.locator('#paidBuyPack').isDisabled(), true);
});
