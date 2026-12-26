'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'script.min.js'), 'utf8');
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
  },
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
  }],
};

function sse(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function fixtureServer(t) {
  const requests = { recursive: [], scan: 0, closed: 0, configEnabled: true };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return response.end(html);
    }
    if (url.pathname === '/script.min.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' });
      return response.end(script);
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
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      sse(response, { type: 'start', username: url.searchParams.get('username'), total: 1 });
      sse(response, { ...originalResult, done: 1, total: 1 });
      sse(response, { type: 'done', done: 1, total: 1 });
      return response.end();
    }
    if (url.pathname === '/api/recursive-expansion') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const requestNumber = requests.recursive.push(JSON.parse(body));
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.on('close', () => {
        if (!response.writableEnded) requests.closed++;
      });
      const caps = { maxDepth: 2, maxBreadth: 5, maxNodes: 10, requests: 600, perHost: 10 };
      sse(response, {
        type: 'start', username: 'alice', caps, plannedSourcesPerNode: 2, deadlineMs: 300000,
      });
      if (requestNumber === 1) {
        const bobNode = {
          id: 'bob', value: 'bob', depth: 1, path: ['bob'], parent: null,
          label: 'Linked Social Fixture from Bluesky', vetting: 'input_approved',
          provenance: {
            source: 'linked account listed by Bluesky',
            sourceUrl: originalResult.url,
            clueUrl: 'https://social.example/bob',
            observedAt: '2026-03-05T12:00:00.000Z',
          },
          verdictContribution: 'none',
        };
        const formerNode = {
          id: 'former-name.example', value: 'former-name.example', depth: 1,
          path: ['former-name.example'], parent: null, label: 'Former Bluesky handle clue',
          vetting: 'input_approved', provenance: {
            source: 'Bluesky PLC audit log former-handle clue',
            sourceUrl: originalResult.url,
            clueUrl: `https://plc.directory/${plcDid}/log/audit`,
            observedAt: '2026-03-05T12:00:00.000Z',
            formerUse: { did: plcDid, formerHandle: 'former-name.example',
              firstSeen: '2024-01-01T00:00:00.000Z', superseded: '2024-03-01T00:00:00.000Z' },
          },
          verdictContribution: 'none',
        };
        const manualNode = {
          id: 'manual-confirmed', value: 'manual-confirmed', depth: 1,
          path: ['manual-confirmed'], parent: null, label: 'Manual investigator-confirmed variant',
          vetting: 'input_approved',
          provenance: { source: 'investigator-supplied; manually confirmed', recordedAt: '2026-03-05T12:00:00.000Z' },
          verdictContribution: 'none',
        };
        const childNode = {
          id: 'charlie', value: 'charlie', depth: 2, path: ['bob', 'charlie'], parent: 'bob',
          label: 'discovered lead', vetting: 'unvetted',
          provenance: { source: 'Synthetic linked source', sourceUrl: 'https://social.example/bob',
            clueUrl: 'https://social.example/charlie', observedAt: '2026-03-05T12:01:00.000Z' },
          warning: 'This lead may belong to a different person.',
          verdictContribution: 'none',
        };
        sse(response, { type: 'node', node: bobNode });
        sse(response, { type: 'node', node: formerNode });
        sse(response, { type: 'node', node: manualNode });
        sse(response, { type: 'node', node: childNode });
        sse(response, {
          type: 'result', node: bobNode,
          result: { name: 'Social Fixture', sourceId: 'social-fixture', url: 'https://social.example/bob', status: 'found' },
          done: 1, total: 2,
        });
        sse(response, {
          type: 'result', node: bobNode,
          result: { name: 'Code Fixture', sourceId: 'code-fixture', url: 'https://code.example/bob', status: 'not_found' },
          done: 2, total: 2,
        });
        sse(response, {
          type: 'result', node: bobNode,
          result: { name: 'Malformed Fixture', sourceId: 'malformed-fixture', url: 'https://malformed.example/bob' },
          done: 2, total: 2,
        });
        sse(response, {
          type: 'finish',
          partial: true,
          reasons: ['max_depth', 'budget_exhausted', 'deadline_exceeded'],
          stopDepth: 2,
          counts: {
            nodes: 4, completedSources: 2, plannedSources: 8, unprobedSources: 6,
            unprobedNodes: 3, incompleteNodes: 3, omittedNodes: 1,
          },
          budget: { used: 2, requests: 2, perHost: { 'social.example': 2 } },
        });
        return response.end();
      }
      response.on('close', () => {});
      return undefined;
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
  const consentCopy = await page.locator('#recursiveExpansionPanel').innerText();
  assert.match(consentCopy, /fresh decision/i);
  assert.match(consentCopy, /each hop can attach to the wrong account/i);

  const candidates = await page.locator('#recursiveExpansionCandidates').innerText();
  assert.match(candidates, /@bob/);
  assert.match(candidates, /former-name\.example/);
  assert.doesNotMatch(candidates, /@custom-person|@alice$/m, 'unrecognized custom-domain and non-account URL paths are not inferred as handles');
  assert.match(await page.locator('#recursiveExpansionEstimate').innerText(), /1 sources per scan/);
  assert.match(await page.locator('#recursiveExpansionEstimate').innerText(), /10 usernames \(nodes\) × 1/);

  const candidateLabels = page.locator('#recursiveExpansionCandidates label');
  await candidateLabels.filter({ hasText: '@bob' }).locator('input').check();
  await candidateLabels.filter({ hasText: 'former-name.example' }).locator('input').check();
  await page.locator('#recursiveExpansionManual').fill('manual-confirmed');
  await page.locator('#recursiveExpansionOptIn').check();
  assert.equal(fixture.requests.recursive.length, 0, 'opt-in alone does not submit');
  assert.equal(await page.locator('#recursiveExpansionStart').isEnabled(), true);
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#recursiveExpansionStart').click();
  assert.equal(fixture.requests.recursive.length, 0, 'declining a former-handle decision prevents probing');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#recursiveExpansionStart').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionExport').hidden === false);

  const [submitted] = fixture.requests.recursive;
  assert.equal(submitted.username, 'alice');
  assert.equal(submitted.cfToken, 'fixture-turnstile-aux');
  assert.deepEqual(await page.evaluate(() => window.__turnstileActions), ['scan', 'aux']);
  assert.deepEqual(submitted.limits, { maxDepth: 2, maxBreadth: 5, maxNodes: 10, requests: 600, perHost: 10 });
  assert.ok(submitted.seeds.every(seed => seed.confirmed === true));
  const bob = submitted.seeds.find(seed => seed.value === 'bob');
  assert.deepEqual(bob.provenance, {
    source: 'linked account listed by Bluesky',
    sourceUrl: originalResult.url,
    clueUrl: 'https://social.example/bob',
    observedAt: '2026-03-05T12:00:00.000Z',
  });
  const former = submitted.seeds.find(seed => seed.value === 'former-name.example');
  assert.equal(former.value, 'former-name.example', 'the entire former handle is kept, not its first label');
  assert.equal(former.provenance.clueUrl, `https://plc.directory/${plcDid}/log/audit`);
  assert.equal(former.provenance.observedAt, '2026-03-05T12:00:00.000Z');
  const manual = submitted.seeds.find(seed => seed.value === 'manual-confirmed');
  assert.equal(manual.provenance.source, 'investigator-supplied; manually confirmed');
  assert.ok(manual.provenance.recordedAt);
  assert.equal('sourceUrl' in manual.provenance, false);

  assert.match(await page.locator('#recursiveExpansionDenominator').innerText(), /up to 20 source checks/);
  assert.match(await page.locator('#recursiveExpansionDenominator').innerText(), /maximum runtime: 5 minutes/);
  assert.match(await page.locator('#recursiveExpansionProgress').innerText(), /for this expansion/);
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node').count(), 4);
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-parent-group').count(), 2);
  assert.match(await page.locator('#recursiveExpansionNodes .recursive-parent-group').first().locator('h3').innerText(),
    /Found via @alice \(original scan username\)/);
  assert.match(await page.locator('#recursiveExpansionNodes [data-parent-id="bob"] h3').innerText(), /Found via @bob/);
  const bobNode = page.locator('#recursiveExpansionNodes [data-node-id="bob"]');
  assert.equal(await bobNode.locator('.recursive-node-results li').count(), 3);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /Social Fixture: found/);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /Code Fixture: not_found/);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /Malformed Fixture: status unavailable/);
  assert.doesNotMatch(await bobNode.locator('.recursive-node-results').innerText(), /Unknown/);
  assert.match(await bobNode.locator('.recursive-node-results').innerText(), /does not contribute to the original scan verdict/);
  assert.match(await bobNode.locator('.recursive-node-path').innerText(), /@alice → @bob/);
  assert.match(await bobNode.locator('.recursive-node-justification').innerText(), /Why this lead: from @alice/);
  assert.match(await bobNode.locator('.recursive-node-title').innerText(), /from @alice/);
  assert.match(await bobNode.locator('.recursive-node-provenance').innerText(), /discovered lead — not shown to be the same person/);
  assert.match(await page.locator('#recursiveExpansionNodes [data-node-id="former-name.example"] .recursive-node-provenance').innerText(),
    /discovered lead — not shown to be the same person/);
  assert.match(await page.locator('#recursiveExpansionNodes [data-node-id="manual-confirmed"] .recursive-node-provenance').innerText(),
    /discovered lead — not shown to be the same person/);
  assert.match(await page.locator('#recursiveExpansionNodes [data-node-id="charlie"] .recursive-node-path').innerText(),
    /@alice → @bob → @charlie/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /Follow-up check partly done \(partial recursive expansion\)/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /deeper leads are less reliable/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /depth 2 of 2/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /3 discovered usernames \(nodes\) were not checked \(unprobed\)/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /max depth, budget exhausted, deadline exceeded/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /server time limit was reached; returned results are partial/);
  assert.match(await page.locator('#recursiveExpansionStatus').innerText(), /Unknown — that is not evidence a username is absent/);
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
  assert.equal(exported.seeds.find(seed => seed.value === 'former-name.example').provenance.clueUrl,
    `https://plc.directory/${plcDid}/log/audit`);
  assert.equal(exported.finish.counts.unprobedNodes, 3);

  const oldFinishedRunGeneration = await page.evaluate(() => recursiveRunGeneration);
  const nextScanGeneration = await page.evaluate(() => notifyRecursiveScanStarted());
  assert.equal(await page.locator('#recursiveExpansionPanel').isHidden(), true);
  assert.equal(await page.evaluate(() => recursiveExpansionSnapshot), null,
    'a new base scan clears the finished recursive snapshot');
  assert.deepEqual(await page.evaluate(() => recursiveExpansionEvents), []);
  assert.equal(await page.locator('#recursiveExpansionNodes').innerText(), '');
  assert.equal(await page.locator('#recursiveExpansionCandidates').innerText(), '');
  assert.equal(await page.locator('#recursiveExpansionExport').isHidden(), true);
  assert.equal(await page.locator('#recursiveExpansionOptIn').isChecked(), false);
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
  assert.equal(await page.locator('#recursiveExpansionNodes .recursive-node').count(), 0,
    'a late event from the completed run cannot restore cleared nodes');

  await page.locator('#recursiveExpansionCandidates label').filter({ hasText: '@bob' }).locator('input').check();
  await page.locator('#recursiveExpansionOptIn').check();
  await page.locator('#recursiveExpansionStart').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionStop').hidden === false);
  await waitForValue(() => fixture.requests.recursive.length, count => count === 2,
    'the cancellation fixture starts only after the POST begins');
  assert.equal(fixture.requests.recursive.length, 2);
  await page.locator('#recursiveExpansionStop').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionStatus').textContent.includes('stopped by you'));
  await waitForValue(() => fixture.requests.closed, count => count === 1,
    'aborting the fetch closes the server response');
  assert.equal(fixture.requests.closed, 1, 'stopping aborts the POST stream so the server can cancel work');
  assert.equal(await page.locator('#resultsGrid .result-card').count(), 1);
  assert.equal(await page.evaluate(() => results.length), 1);

  await page.locator('#recursiveExpansionStart').click();
  await page.waitForFunction(() => document.getElementById('recursiveExpansionStop').hidden === false);
  await waitForValue(() => fixture.requests.recursive.length, count => count === 3,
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
  assert.equal(await page.locator('#recursiveExpansionOptIn').isChecked(), false);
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
