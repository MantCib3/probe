'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { chromium } = require('playwright');
const { ASSETS, buildAsset } = require('../build-assets');
const { isPrivateHost } = require('../lib/net-guard');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const uiSource = fs.readFileSync(path.join(root, 'client/recursive-expansion-ui.js'), 'utf8');
const script = buildAsset(ASSETS.find(asset => asset.output === 'script.min.js'));
const css = fs.readFileSync(path.join(root, 'styles.min.css'), 'utf8');
const sites = [
  { name: 'Social Fixture', url: 'https://social.example/{}', urlMain: 'https://social.example', undetectable: false },
];

async function waitForValue(read, predicate, message) {
  const timeout = Date.now() + 5000;
  while (Date.now() < timeout) {
    if (predicate(read())) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(message);
}
const plcDid = 'did:plc:abcdefghijklmnopqrstuvwx';
const capturedAt = '2026-03-05T12:00:00.000Z';
const capturedField = value => ({ value, provenance: {
  schema: 'account_json', epistemicState: 'observed',
  source: { sourceId: 'bluesky', host: 'bsky.app' }, observedAt: capturedAt,
} });
const originalResult = {
  type: 'result',
  name: 'Bluesky',
  category: 'social',
  url: 'https://bsky.app/profile/alice.example',
  status: 'found',
  confidence: 0.9,
  provenance: { observedAt: '2026-03-05T12:00:00.000Z' },
  profile: {
    name: 'Alice',
    links: [
      'https://social.example/bob',
      'https://custom.example/users/custom-person',
      'https://social.example/docs/alice',
    ],
    linkedAccounts: [{ site: 'Social Fixture', username: 'former-name.example', url: 'https://social.example/former-name.example' }],
    twitterUsername: 'captured_x',
    githubUsername: 'captured-gh',
  },
  enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
    source: { host: 'bsky.app', fetchedUrl: 'https://bsky.app/profile/alice.example' },
    observedAt: capturedAt,
    fields: { twitterUsername: capturedField('captured_x'), githubUsername: capturedField('captured-gh') } },
  clues: [{
    kind: 'former_username',
    payload: {
      did: plcDid,
      formerHandle: 'former-name.example',
      firstSeen: '2024-01-01T00:00:00.000Z',
      superseded: '2024-03-01T00:00:00.000Z',
    },
    provenance: {
      extractionMethod: 'plc_audit_log',
      sourceUrl: `https://plc.directory/${plcDid}/log/audit`,
      observedAt: '2026-03-05T12:00:00.000Z',
    },
  }, {
    kind: 'former_username',
    target: { handle: 'alice', sourceId: 'bluesky' },
    payload: {
      formerHandle: 'body-former',
      sourceName: 'Fixture Source',
      fieldPath: 'profile.previousUsername',
      profileUrl: 'https://fixture.example/alice',
    },
    provenance: {
      extractionMethod: 'profile_body:profile.previousUsername',
      sourceUrl: 'https://fixture.example/api/profile/alice',
      observedAt: '2026-03-05T12:00:00.000Z',
    },
  }],
};

function sse(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function fixtureServer(t) {
  const script = await buildAsset(ASSETS.find(asset => asset.output === 'script.min.js'));
  const requests = { recursive: [], scan: 0, scanTargets: [], closed: 0, configEnabled: true, bulkFixtures: false };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return response.end(html);
    }
    if (url.pathname === '/script.min.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' });
      return response.end(await script);
    }
    if (url.pathname === '/styles.min.css') {
      response.writeHead(200, { 'content-type': 'text/css' });
      return response.end(css);
    }
    if (url.pathname === '/sites.json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(sites));
    }
    if (url.pathname === '/api/public-config') {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({
        turnstileSitekey: 'fixture-sitekey',
        recursiveExpansionEnabled: requests.configEnabled,
      }));
    }
    if (url.pathname === '/api/check') {
      requests.scan++;
      requests.scanTargets.push(url.searchParams.get('username'));
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (requests.bulkFixtures) {
        const username = url.searchParams.get('username');
        sse(response, { type: 'start', username, total: 2 });
        sse(response, { ...originalResult, url: `https://bsky.app/profile/${username}`, done: 1, total: 2 });
        if (requests.holdUsername === username) {
          await new Promise(resolve => {
            requests.releaseScan = resolve;
            response.once('close', resolve);
          });
        } else {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        sse(response, { type: 'result', name: 'Manual Fixture', category: 'social',
          url: `https://manual.example/${username}`, status: 'manual', done: 2, total: 2 });
        sse(response, { type: 'done', done: 2, total: 2 });
        return response.end();
      }
      sse(response, { type: 'start', username: url.searchParams.get('username'), total: 1 });
      sse(response, { ...originalResult, done: 1, total: 1 });
      sse(response, { type: 'done', done: 1, total: 1 });
      return response.end();
    }
    if (url.pathname === '/api/recursive-expansion') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const requestBody = JSON.parse(body);
      const requestNumber = requests.recursive.push(requestBody);
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.on('close', () => {
        if (!response.writableEnded) requests.closed++;
      });
      const caps = { maxDepth: 2, maxBreadth: 5, maxNodes: 10, requests: 600, perHost: 10 };
      sse(response, {
        type: 'start', username: 'alice', caps, plannedSourcesPerNode: 2, deadlineMs: 300000,
      });
      const seed = requestBody.seeds[0];
      const node = {
        ...seed, id: seed.value.toLowerCase(), sourcePlatform: seed.provenance.sourcePlatform,
        sourceProfile: seed.provenance.sourceProfile, explicitlyConfirmed: true,
        vetting: 'input_approved', verdictContribution: 'none',
      };
      sse(response, { type: 'node', node });
      if (requestNumber >= 3) return undefined;
      for (const [index, result] of [
        { name: 'Social Fixture', sourceId: 'social-fixture', url: `https://social.example/${seed.value}`, status: 'found' },
        { name: 'Code Fixture', sourceId: 'code-fixture', url: `https://code.example/${seed.value}`, status: 'not_found' },
        { name: 'Malformed Fixture', sourceId: 'malformed-fixture', url: `https://malformed.example/${seed.value}` },
      ].entries()) {
        sse(response, { type: 'result', node, result, done: index + 1, total: 3 });
      }
      if (seed.value === 'bob') {
        const child = {
          id: 'charlie', value: 'charlie', depth: seed.depth + 1,
          path: [...seed.path, 'charlie'], parent: 'bob', label: 'discovered lead',
          discoveryKind: 'profile_link', explicitlyConfirmed: false, vetting: 'unvetted',
          confirmationToken: 'signed-depth-two-lead-token',
          sourcePlatform: 'Social Fixture', sourceProfile: 'https://social.example/bob',
          provenance: { source: 'Synthetic linked source', sourceUrl: 'https://social.example/bob',
            clueUrl: 'https://social.example/charlie', observedAt: '2026-03-05T12:01:00.000Z' },
          warning: 'This lead may belong to a different person.', verdictContribution: 'none',
        };
        sse(response, { type: 'node', node: child });
      }
      sse(response, {
        type: 'finish', partial: seed.value === 'bob',
        reasons: seed.value === 'bob' ? ['confirmation_required'] : [],
        stopDepth: seed.value === 'bob' ? 2 : null,
        counts: {
          nodes: seed.value === 'bob' ? 2 : 1, completedSources: 3, plannedSources: seed.value === 'bob' ? 6 : 3,
          unprobedSources: seed.value === 'bob' ? 3 : 0, unprobedNodes: seed.value === 'bob' ? 1 : 0,
          incompleteNodes: 0, omittedNodes: 0,
        },
        budget: { used: 0, requests: 0, perHost: {} },
      });
      return response.end();
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return new Promise(resolve => server.once('listening', () => {
    resolve({ server, requests, origin: `http://127.0.0.1:${server.address().port}` });
  }));
}

async function openOfflineBrowser(t) {
  let browser;
  const executablePath = fs.existsSync(chromium.executablePath())
    ? chromium.executablePath() : '/usr/bin/chromium';
  try { browser = await chromium.launch({ headless: true, executablePath }); }
  catch (error) {
    if (/Executable doesn't exist/.test(error.message) && process.env.PROBE_REQUIRE_BROWSER !== '1') {
      t.skip('Existing Playwright browser is unavailable; no browser installation requested.');
      return null;
    }
    throw error;
  }
  t.after(() => browser.close());
  return browser;
}

test('main search submits single and comma-separated usernames without truncating', { timeout: 90000 }, async t => {
  const browser = await openOfflineBrowser(t);
  if (!browser) return;
  const fixture = await fixtureServer(t);
  const page = await browser.newPage();
  await page.addInitScript(() => {
    let options;
    window.turnstile = {
      render(_container, widgetOptions) {
        options = widgetOptions;
        setTimeout(() => options.callback('fixture-token'), 0);
        return 1;
      },
      reset() {
        if (options) setTimeout(() => options.callback('fixture-token'), 0);
      },
    };
  });
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin !== fixture.origin) return route.abort();
    return route.continue();
  });
  await page.goto(fixture.origin);
  const input = page.locator('#usernameInput');
  assert.equal(await page.locator('#searchBox input').count(), 1);
  assert.equal(await page.locator('#bulkUsernames, #bulkScanBtn').count(), 0);

  await input.fill('Alice');
  await input.press('Enter');
  await page.waitForFunction(() => document.getElementById('scanBtn').textContent === 'SCAN');
  assert.deepEqual(fixture.requests.scanTargets, ['Alice']);
  assert.equal(await page.locator('.bulk-result-heading').count(), 0);

  fixture.requests.bulkFixtures = true;
  fixture.requests.holdUsername = 'bob';
  await input.fill(' alice, bob,, carol, ');
  await page.locator('#scanBtn').click();
  await page.waitForFunction(() => document.getElementById('statChecked').textContent === '3');
  assert.equal(await page.locator('#statTotal').innerText(), '6');
  assert.deepEqual(await page.locator('.bulk-result-heading').allTextContents(), ['@alice', '@bob']);
  assert.equal(await page.locator('.result-card').count(), 3);
  assert.doesNotMatch(await page.locator('#progressStatus').innerText(), /complete/i);
  fixture.requests.holdUsername = null;
  fixture.requests.releaseScan();
  await page.waitForFunction(() => document.getElementById('bulkScanStatus').textContent.startsWith('Searched 3 usernames'));
  assert.deepEqual(fixture.requests.scanTargets, ['Alice', 'alice', 'bob', 'carol']);
  assert.deepEqual(await page.locator('.bulk-result-heading').allTextContents(), ['@alice', '@bob', '@carol']);
  assert.equal(await page.locator('.result-card').count(), 6);
  assert.equal(await page.locator('#statChecked').innerText(), '6');
  assert.equal(await page.locator('#statTotal').innerText(), '6');
  assert.equal(await page.locator('#statManual').innerText(), '3');
  assert.equal(await page.locator('#statUnknown').innerText(), '0');
  assert.equal(await page.locator('#statAutomatic').innerText(), '3');
  assert.equal(await page.locator('.bulk-result-summary').count(), 3);
  assert.equal(await page.locator('.bulk-result-summary').first().innerText(),
    'Found 1 · Not found 0 · Unknown 0 · Blocked 0 (of 1 automatic) · Manual-attempted 0/1: found 0 · blocked 0 · unknown 0 · not attempted (prohibited) 0 · not attempted (other) 1');
  await page.locator('[data-status-filter="manual"]').click();
  assert.equal(await page.locator('.result-card:not(.hidden)').count(), 3);
  assert.equal(await page.locator('.result-card.manual a.site-url').count(), 3);
  await page.locator('[data-status-filter="manual"]').click();
  const exported = await page.evaluate(() => {
    let payload;
    const previous = downloadText;
    downloadText = text => { payload = JSON.parse(text); };
    try { exportJson(); } finally { downloadText = previous; }
    return payload;
  });
  assert.equal(exported.totals.automatic, 3);
  assert.equal(exported.totals.manual, 3);
  assert.equal(exported.totals.unknown, 0);
  assert.equal(exported.results.filter(result => result.status === 'manual').length, 3);
  await page.locator('#manualCheckToggle').click();
  assert.deepEqual(await page.locator('.manual-usernames a').allTextContents(), ['alice', 'bob', 'carol']);
  assert.deepEqual(await page.locator('.manual-usernames a').evaluateAll(links => links.map(link => link.href)),
    ['https://manual.example/alice', 'https://manual.example/bob', 'https://manual.example/carol']);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await input.fill('a, b, c, d');
  await input.press('Enter');
  assert.match(await page.locator('#searchError').innerText(), /up to 3 usernames/i);
  assert.equal(fixture.requests.scan, 4);

  fixture.requests.holdUsername = 'bob';
  await input.fill('alice, bob, carol');
  await input.press('Enter');
  await page.waitForFunction(() => document.getElementById('statChecked').textContent === '3');
  await page.locator('#cancelBtn').click();
  assert.equal(await page.locator('#statChecked').innerText(), '3');
  assert.equal(await page.locator('#statTotal').innerText(), '6');
  assert.equal(await page.locator('.result-card').count(), 3);
  assert.match(await page.locator('#progressStatus').innerText(), /cancelled/i);
  assert.deepEqual(await page.locator('.manual-usernames a').allTextContents(), ['alice']);
});

test('captured cross-references are individual unprobed leads with field provenance', async () => {
  const calls = [];
  const elements = new Map();
  const ctx = vm.createContext({
    URL, AbortController, TextDecoder, PROFILE_FIELD_NAMES: [], isPrivateProfileHost: isPrivateHost,
    results: [], lastScannedTarget: 'alice',
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { textContent: '', hidden: false });
        return elements.get(id);
      },
      querySelectorAll: () => [],
    },
    window: { confirm: () => true },
    acquireTurnstileToken: async () => 'token',
    fetch: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'client/profile-model.js'), 'utf8') + '\n' + uiSource, ctx);
  ctx.buildLinkMatchers([
    { name: 'GitHub', url: 'https://github.com/{}' },
    { name: 'Social', url: 'https://social.example/{}' },
    { name: 'Subdomain', url: 'https://{}.example/profile' },
    { name: 'Denied', url: 'https://forum.breastcancernow.org/{}' },
  ]);
  ctx.results = [{
    name: 'Fixture', status: 'found', url: 'https://origin.example/alice',
    enrichment: { fields: {
      twitterUsername: capturedField('captured_x'),
      githubUsername: capturedField('captured-gh'),
      keybaseProofs: capturedField([
        { service: 'GitHub', nametag: 'claimed', url: 'https://proof.example/post' },
        { service: 'GitHub', nametag: 'captured_x', url: 'https://proof.example/post' },
        { service: 'GitHub', nametag: 'private-proof', url: 'https://127.0.0.1/post' },
        { service: 'Unknown', nametag: 'unknown-service', url: 'https://proof.example/post' },
      ]),
      mastodonFields: capturedField([{ urls: [
        'https://social.example/linked', 'https://social.example/docs/bad',
        'https://social.example/with-query?ref=1', 'https://forum.breastcancernow.org/private',
        'https://subuser.example/profile', 'https://127.0.0.1/local',
      ] }]),
      bio: capturedField('See @mentioned and https://social.example/bio-link'),
      contactEmail: capturedField('secret@example.org'),
    } },
  }, { name: 'Not found', status: 'unknown', enrichment: { fields: {
    githubUsername: capturedField('not-found'),
  } } }];
  const leads = ctx.recursiveCandidatesFromScan();
  assert.deepEqual(Array.from(leads, lead => lead.value),
    ['captured_x', 'captured-gh', 'claimed', 'linked', 'bio-link', 'mentioned']);
  const lead = leads.find(item => item.value === 'captured_x');
  assert.equal(lead.provenance.field, 'twitterUsername');
  assert.equal(lead.provenance.schema, 'account_json');
  assert.equal(lead.provenance.observedAt, capturedAt);
  assert.equal(lead.sourceProfile, 'https://origin.example/alice');
  assert.equal(calls.length, 0);
  assert.ok(!JSON.stringify(leads).includes('secret@example.org'));
  const hostileBio = ctx.recursiveCapturedClues({ enrichment: { fields: {
    bio: capturedField('hello\u202e @hidden'),
    githubUsername: capturedField('bad/handle'),
  } } }, 'Fixture', null);
  assert.equal(hostileBio.length, 0);
  for (const [length, expected] of [[280, 1], [281, 1], [1000, 1], [1001, 0]]) {
    const suffix = ' @later';
    const bio = 'a'.repeat(length - suffix.length) + suffix;
    const bioLeads = ctx.recursiveCapturedClues({ enrichment: { fields: {
      bio: capturedField(bio),
    } } }, 'Fixture', null);
    assert.equal(bioLeads.length, expected, `bio length ${length}`);
    if (expected) assert.equal(bioLeads[0].value, 'later');
  }
  vm.runInContext('recursiveBaseScanComplete = true; recursiveExpansionAvailable = true;', ctx);
  await ctx.runRecursiveExpansion(lead, { disabled: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/recursive-expansion');
  assert.deepEqual(calls[0].body.seeds.map(seed => seed.value), ['captured_x']);
  assert.equal(calls[0].body.seeds[0].confirmed, true);
  assert.equal(calls[0].body.seeds[0].provenance.field, 'twitterUsername');
  assert.deepEqual(calls[0].body.seeds[0].path, ['alice', 'captured_x']);
  assert.deepEqual(calls[0].body.limits, { maxDepth: 2, maxBreadth: 5, maxNodes: 10, requests: 600, perHost: 10 });
});

test('offline UI uses only explicit, confirmed recursive seeds and preserves isolated partial results', { timeout: 90000 }, async t => {
  const browser = await openOfflineBrowser(t);
  if (!browser) return;
  const fixture = await fixtureServer(t);
  const page = await browser.newPage({ acceptDownloads: false });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    let widgetId = 0;
    const widgets = new Map();
    window.turnstile = {
      render(_container, options) {
        window.__turnstileActions = [...(window.__turnstileActions || []), options.action];
        const id = ++widgetId;
        widgets.set(id, options);
        setTimeout(() => options.callback(`fixture-turnstile-${options.action}`), 0);
        return id;
      },
      reset(id) {
        const options = widgets.get(id);
        if (options) setTimeout(() => options.callback(`fixture-turnstile-${options.action}`), 0);
      },
    };
    window.__exportedText = '';
    window.__exportedName = '';
    URL.createObjectURL = blob => {
      window.__exportedTextPromise = blob.text().then(text => { window.__exportedText = text; });
      return 'blob:fixture';
    };
    HTMLAnchorElement.prototype.click = function click() {
      if (this.download) window.__exportedName = this.download;
    };
  });
  await page.route('**/*', route => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== fixture.origin) return route.abort();
    return route.continue();
  });
  await page.goto(fixture.origin);
  await page.waitForFunction(() => window.turnstile && document.getElementById('recursiveExpansionPanel'));
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true);
  await page.locator('#usernameInput').fill('alice');
  await page.locator('#scanBtn').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionPanel').hidden === false);
  assert.equal(fixture.requests.scan, 1);
  assert.equal(fixture.requests.recursive.length, 0, 'opening a completed scan does not start another request');
  const forkDisclosure = page.locator('#recursiveExpansionDisclosure');
  assert.equal(await forkDisclosure.evaluate(element => element.open), false,
    'the optional fork stays collapsed until explicitly opened');
  assert.match(await forkDisclosure.locator('summary').innerText(), /optional follow-up/i);
  await forkDisclosure.locator('summary').click();
  const consentCopy = await page.locator('#recursiveExpansionPanel').innerText();
  assert.match(consentCopy, /fresh decision/i);
  assert.match(consentCopy, /each hop can attach to the wrong account/i);

  const candidates = await page.locator('#recursiveExpansionCandidates').innerText();
  assert.match(candidates, /@bob/);
  assert.match(candidates, /former-name\.example/);
  assert.match(candidates, /body-former/);
  assert.match(candidates, /@captured_x/);
  assert.match(candidates, /@captured-gh/);
  assert.match(candidates, /captured twitterUsername from Bluesky/);
  assert.doesNotMatch(candidates, /@custom-person|@alice$/m, 'unrecognized custom-domain and non-account URL paths are not inferred as handles');
  assert.match(await page.locator('#recursiveExpansionEstimate').innerText(), /up to 1 source check/);
  assert.match(await page.locator('#recursiveExpansionEstimate').innerText(), /10 nodes/);

  assert.equal(await page.locator('#recursiveExpansionCandidates [type="checkbox"]').count(), 0);
  assert.equal(await page.locator('#recursiveExpansionStart').count(), 0, 'there is no bulk start control');
  assert.doesNotMatch(consentCopy, /automatically check/i);
  assert.match(consentCopy, /There is no “check all” action/);
  const formerLead = page.locator('#recursiveExpansionCandidates .recursive-seed').filter({ hasText: 'former-name.example' });
  assert.match(await formerLead.innerText(), /Source platform\/profile: Bluesky/);
  assert.match(await formerLead.innerText(), /may now belong to someone else/);
  await formerLead.locator('button').click();
  assert.equal(fixture.requests.recursive.length, 0, 'dismissing a former-handle confirmation makes no request');
  const bodyFormerLead = page.locator('#recursiveExpansionCandidates .recursive-seed').filter({ hasText: 'body-former' });
  assert.match(await bodyFormerLead.innerText(), /Former handle shown by Fixture Source for @alice/);
  await bodyFormerLead.locator('button').click();
  assert.equal(fixture.requests.recursive.length, 0, 'dismissing a fetched-body former handle makes no request');
  await page.locator('#recursiveExpansionManual').fill('manual-confirmed');
  const manualLead = page.locator('#recursiveExpansionCandidates .recursive-seed').filter({ hasText: 'manual-confirmed' });
  assert.equal(await manualLead.locator('button').innerText(), 'Check this lead');
  assert.equal(fixture.requests.recursive.length, 0, 'entering a lead does not probe it');
  const bobLead = page.locator('#recursiveExpansionCandidates .recursive-seed').filter({ hasText: '@bob' });
  assert.match(await bobLead.innerText(), /Account listed on the Bluesky profile/);
  await bobLead.locator('button').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionExport').hidden === false);

  const [submitted] = fixture.requests.recursive;
  assert.equal(submitted.username, 'alice');
  assert.equal(submitted.cfToken, 'fixture-turnstile-aux');
  assert.deepEqual(await page.evaluate(() => window.__turnstileActions), ['scan', 'aux']);
  assert.deepEqual(submitted.limits, { maxDepth: 2, maxBreadth: 5, maxNodes: 10, requests: 600, perHost: 10 });
  assert.equal(submitted.seeds.length, 1, 'one confirmation submits exactly one lead');
  assert.equal(submitted.seeds[0].value, 'bob');
  assert.equal(submitted.seeds[0].confirmed, true);
  assert.equal(submitted.seeds[0].depth, 1);
  assert.deepEqual(submitted.seeds[0].path, ['alice', 'bob']);
  assert.equal(submitted.seeds[0].provenance.clueUrl, 'https://social.example/bob');
  assert.equal(submitted.seeds[0].provenance.sourcePlatform, 'Bluesky');
  assert.equal(submitted.seeds[0].provenance.sourceProfile, originalResult.url);

  assert.match(await page.locator('#recursiveExpansionDenominator').innerText(), /up to 20 source checks/);
  assert.match(await page.locator('#recursiveExpansionDenominator').innerText(), /maximum runtime: 5 minutes/);
  assert.match(await page.locator('#recursiveExpansionProgress').innerText(), /for this expansion/);
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node').count(), 2);
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-parent-group').count(), 2);
  assert.match(await page.locator('#recursiveExpansionNodes .recursive-parent-group').first().locator('h3').innerText(),
    /Found via @alice/);
  assert.match(await page.locator('#recursiveExpansionNodes [data-parent-id="bob"] h3').innerText(), /Found via @bob/);
  const bobNode = page.locator('#recursiveExpansionNodes [data-node-id="bob"]');
  assert.equal(await bobNode.locator('.recursive-node-results li').count(), 3);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /Social Fixture: found/);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /Code Fixture: not_found/);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /Malformed Fixture: status unavailable/);
  assert.doesNotMatch(await bobNode.locator('.recursive-node-results').innerText(), /Unknown/);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /does not contribute to the original scan verdict/);
  assert.match(await bobNode.locator('.recursive-node-path').innerText(), /@alice → @bob/);
  assert.match(await bobNode.locator('.recursive-node-justification').innerText(), /Source platform\/profile: Bluesky/);
  assert.match(await bobNode.locator('.recursive-node-justification').innerText(), /why: linked account/i);
  assert.match(await bobNode.locator('.recursive-node-title').innerText(), /from @alice/);
  const childNode = page.locator('#recursiveExpansionNodes [data-node-id="charlie"]');
  assert.match(await childNode.locator('.recursive-node-path').innerText(), /@alice → @bob → @charlie/);
  assert.match(await childNode.locator('.recursive-node-justification').innerText(), /why: profile link/);
  assert.match(await childNode.locator('.recursive-node-waiting').innerText(), /has not been checked/);
  assert.equal(await childNode.locator('[data-recursive-check-lead]').innerText(), 'Check this lead');
  assert.equal(fixture.requests.recursive.length, 1, 'discovering a descendant does not probe it');
  await childNode.locator('[data-recursive-check-lead]').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionExport').hidden === false);
  assert.equal(fixture.requests.recursive.length, 2);
  assert.equal(fixture.requests.recursive[1].seeds.length, 1);
  assert.equal(fixture.requests.recursive[1].seeds[0].value, 'charlie');
  assert.equal(fixture.requests.recursive[1].seeds[0].depth, 2);
  assert.deepEqual(fixture.requests.recursive[1].seeds[0].path, ['alice', 'bob', 'charlie']);
  assert.equal(fixture.requests.recursive[1].seeds[0].confirmationToken, 'signed-depth-two-lead-token');
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node-results li').count(), 6);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /Follow-up check complete \(recursive expansion\)/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /deeper leads are less reliable/);
  assert.equal(await page.locator('#resultsGrid .result-card').count(), 1);
  assert.equal(await page.locator('#statChecked').innerText(), '1');
  assert.equal(await page.locator('#statTotal').innerText(), '1');
  assert.equal(await page.evaluate(() => results.length), 1);
  assert.equal(await page.locator('#recursiveExpansionNodes script').count(), 0);

  await page.locator('#recursiveExpansionExport').click();
  await page.evaluate(() => window.__exportedTextPromise);
  assert.match(await page.evaluate(() => window.__exportedName), /^recursive-expansion-alice\.json$/);
  const exported = JSON.parse(await page.evaluate(() => window.__exportedText));
  assert.equal(exported.label, 'Separate bounded recursive expansion');
  assert.equal(exported.verdictContribution, 'none');
  assert.equal(exported.seeds.length, 2);
  assert.equal(exported.seeds[1].value, 'charlie');
  assert.equal('confirmationToken' in exported.seeds[1], false);
  assert.equal(exported.finish.counts.unprobedNodes, 0);

  const oldFinishedRunGeneration = await page.evaluate(() => recursiveRunGeneration);
  const nextScanGeneration = await page.evaluate(() => notifyRecursiveScanStarted());
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true);
  assert.equal(await page.evaluate(() => recursiveExpansionSnapshot), null,
    'a new base scan clears the finished recursive snapshot');
  assert.deepEqual(await page.evaluate(() => recursiveExpansionEvents), []);
  assert.equal(await page.locator('#recursiveExpansionNodes').innerText(), '');
  assert.equal(await page.locator('#recursiveExpansionCandidates').innerText(), '');
  assert.equal(await page.locator('#recursiveExpansionExport').isHidden(), true);
  assert.equal(await page.locator('#recursiveExpansionManual').inputValue(), '');
  assert.equal(await page.locator('#recursiveExpansionStatus').innerText(), '');
  await page.evaluate(({ oldGeneration, currentGeneration }) => {
    recursiveHandleEvent({
      type: 'node',
      node: { id: 'stale-finished-node', value: 'stale', depth: 1, parent: null },
    }, oldGeneration);
    notifyRecursiveScanComplete('alice', oldGeneration);
    notifyRecursiveScanComplete('alice', currentGeneration);
  }, { oldGeneration: oldFinishedRunGeneration, currentGeneration: nextScanGeneration });
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), false,
    'only the current scan generation can reopen the panel');
  assert.equal(await forkDisclosure.evaluate(element => element.open), false,
    'a fresh scan resets the optional fork to its collapsed state');
  await forkDisclosure.locator('summary').click();
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node').count(), 0,
    'a late event from the completed run cannot restore cleared nodes');
  const malformedLead = await page.evaluate(() => {
    recursiveRenderNode({ id: null, value: null, depth: null, path: null, parent: null,
      sourcePlatform: null, sourceProfile: null, discoveryKind: null, label: null, provenance: null });
    return document.querySelector('#recursiveExpansionNodes .recursive-node').innerText;
  });
  assert.match(malformedLead, /@unknown/);
  assert.match(malformedLead, /unavailable/);
  assert.match(malformedLead, /Source platform\/profile: unknown · unknown/);
  assert.match(malformedLead, /observed: unknown/);
  const partialLead = await page.evaluate(() => {
    recursiveRenderNode({ id: 'partial', value: 'partial', depth: 1, path: ['alice', null, 'partial'],
      parent: null, provenance: { sourceUrl: 'not a URL', observedAt: '' } });
    return document.querySelector('#recursiveExpansionNodes [data-node-id="partial"]').innerText;
  });
  assert.match(partialLead, /Provenance source unknown/);
  assert.match(partialLead, /source URL unknown/);
  assert.match(partialLead, /clue URL unknown/);
  assert.match(partialLead, /observed time unknown/);

  await page.locator('#recursiveExpansionCandidates .recursive-seed').filter({ hasText: '@bob' }).locator('button').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionStop').hidden === false);
  await waitForValue(() => fixture.requests.recursive.length, count => count === 3,
    'the cancellation fixture starts only after the POST begins');
  assert.equal(fixture.requests.recursive.length, 3);
  await page.locator('#recursiveExpansionStop').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionStatus').textContent.includes('stopped by you'));
  await waitForValue(() => fixture.requests.closed, count => count === 1,
    'aborting the fetch closes the server response');
  assert.equal(fixture.requests.closed, 1, 'stopping aborts the POST stream so the server can cancel work');
  assert.equal(await page.locator('#resultsGrid .result-card').count(), 1);
  assert.equal(await page.evaluate(() => results.length), 1);

  await page.locator('#recursiveExpansionCandidates .recursive-seed').filter({ hasText: '@bob' }).locator('button').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionStop').hidden === false);
  await waitForValue(() => fixture.requests.recursive.length, count => count === 4,
    'the active-run reset fixture starts only after the POST begins');
  const oldActiveRunGeneration = await page.evaluate(() => recursiveRunGeneration);
  await page.evaluate(() => notifyRecursiveScanStarted());
  await page.evaluate(generation => recursiveHandleEvent({
    type: 'node',
    node: { id: 'stale-active-node', value: 'stale', depth: 1, parent: null },
  }, generation), oldActiveRunGeneration);
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true);
  assert.equal(await page.evaluate(() => recursiveExpansionSnapshot), null,
    'starting another base scan clears an active recursive snapshot');
  assert.deepEqual(await page.evaluate(() => recursiveExpansionEvents), []);
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node').count(), 0);
  assert.equal(await page.locator('#recursiveExpansionExport').isHidden(), true);
  assert.equal(await page.locator('#recursiveExpansionManual').inputValue(), '');
  assert.equal(await page.locator('#recursiveExpansionStatus').innerText(), '');
  await waitForValue(() => fixture.requests.closed, count => count === 2,
    'starting a new scan aborts the in-flight recursive response');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node').count(), 0,
    'late cancellation from an active run cannot repopulate the new scan UI');
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true,
    'a stale completion callback cannot reopen the panel after the next scan starts');
});

test('recursive expansion control stays hidden when public-config disables the stage gate', { timeout: 90000 }, async t => {
  const browser = await openOfflineBrowser(t);
  if (!browser) return;
  const fixture = await fixtureServer(t);
  fixture.requests.configEnabled = false;
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const requestUrl = new URL(route.request().url());
    return requestUrl.origin === fixture.origin ? route.continue() : route.abort();
  });
  await page.addInitScript(() => {
    window.turnstile = {
      render(_container, options) {
        setTimeout(() => options.callback(`fixture-turnstile-${options.action}`), 0);
        return 1;
      },
      reset() {},
    };
  });
  await page.goto(fixture.origin);
  await page.waitForFunction(() => document.getElementById('recursiveExpansionPanel'));
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true);
  await page.locator('#usernameInput').fill('alice');
  await page.locator('#scanBtn').click();
  await page.waitForFunction(() => document.getElementById('progressStatus').textContent.includes('Scan complete'));
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true,
    'the stage-gated control stays absent after a completed production-configured scan');
  assert.equal(fixture.requests.recursive.length, 0);
});
