'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cheerio = require('../lib/html-query');
const { serveRequestPath, handleHead } = require('../lib/static');
const { activeSourceCounts } = require('../lib/source-counts');
const { getScanSites, getCataloguedCount } = require('../lib/config');
const { measureControls, formatRate } = require('../lib/accuracy-rates');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('accuracy stays unlinked and noindex with both rates and honest pending results', () => {
  const html = read('accuracy.html');
  const $ = cheerio.load(html);
  assert.equal($('meta[name="robots"]').attr('content'), 'noindex,nofollow');
  assert.match($('body').text(), /Staging — not approved for production publication/);
  assert.match($('body').text(), /Accuracy figures may only come from a reproducible harness run/);
  assert.match($('body').text(), /never hand-enter a metric without the run/);
  for (const id of ['false-found', 'missed-found', 'undecided']) {
    const row = $(`#${id}`).text();
    assert.match(row, /\/.*\(n not yet available\)/);
    assert.match(row, /pending campaign data/);
    assert.match(row, /date and campaign ID not yet available/);
  }
  assert.match($('body').text(), /Unknown and Blocked are excluded/);
  assert.match($('body').text(), /Degraded or partial runs.*excluded/);
  assert.match($('body').text(), /Competitor comparison — draft/);
  assert.match($('body').text(), /pending the reliable-Found fix/);
  assert.match($('body').text(), /Unknown, Blocked and other abstentions remain separate/);
  for (const name of ['Maigret', 'Sherlock', 'user-scanner']) {
    assert.match($('body').text(), new RegExp(name));
  }
  assert.match($('body').text(), /Logging and retention unverified/);
  assert.doesNotMatch($('body').text(), /\d+(?:\.\d+)?%/);
  for (const file of ['sitemap.xml', 'index.html', 'llms.txt', 'blog/index.html']) {
    assert.doesNotMatch(read(file), /(?:href=["']\/accuracy(?:\.html)?["']|https:\/\/usernameprobe\.com\/accuracy)/, file);
  }
});

test('accuracy draft is not servable in production and internal docs are private', () => {
  for (const [pathname, expected] of [
    ['/accuracy', 404], ['/accuracy.html', 404],
    ['/docs/drafts/pricing-funnel-proposal.md', 404], ['/docs/evidence-schema.md', 404],
  ]) {
    for (const serve of [serveRequestPath, handleHead]) {
      const res = { writeHead(status) { this.status = status; }, end() {} };
      serve(res, pathname);
      assert.equal(res.status, expected, pathname);
    }
  }
});

function stagingResponse(env, pathname, head = false) {
  const script = `const s = require('./lib/static'); const r = { writeHead(status) { this.status = status; },
    end(body) { console.log(JSON.stringify({ status: this.status, body: body && body.toString() })); } };
    s.${head ? 'handleHead' : 'serveRequestPath'}(r, ${JSON.stringify(pathname)});`;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', PROBE_DEV: '', PROBE_STAGING: '',
      RENDER_SERVICE_NAME: '', PROBE_SERVICE_NAME: '', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('staging page renders live counts and requires a staging identity', () => {
  const staging = { PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'probe-staging' };
  for (const pathname of ['/accuracy', '/accuracy.html']) {
    const response = stagingResponse(staging, pathname);
    assert.equal(response.status, 200);
    assert.equal(stagingResponse(staging, pathname, true).status, 200);
    const $ = cheerio.load(response.body);
    const counts = activeSourceCounts(getScanSites(), []);
    // Staging also runs the sources awaiting live measurement.
    const candidates = getScanSites().filter(site => site.stagingAutomatic).length;
    for (const [name, value] of Object.entries({ active: counts.total, automatic: counts.automatic + candidates,
      manual: counts.manual - candidates, catalogued: getCataloguedCount() })) {
      assert.equal(Number($(`[data-count="${name}"]`).text()), value, name);
    }
    assert.match($('time').attr('datetime'), /^\d{4}-\d{2}-\d{2}$/);
    assert.match($('code').first().text(), /^[a-f0-9]{64}$/);
    assert.doesNotMatch(response.body, /\{\{/);
    for (const env of [{}, { PROBE_STAGING: '1' }, { RENDER_SERVICE_NAME: 'probe-staging' },
      { PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'probe-production' },
      { PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'probe-production', PROBE_SERVICE_NAME: 'probe-staging' }]) {
      assert.equal(stagingResponse(env, pathname).status, 404);
      assert.equal(stagingResponse(env, pathname, true).status, 404);
    }
  }
});

test('synthetic control rates exclude and count abstentions and degraded runs', () => {
  const result = measureControls([
    { quality: 'clean', controls: [
      { truth: 'absent', status: 'Found' }, { truth: 'absent', status: 'Not found' },
      { truth: 'absent', status: 'Unknown' }, { truth: 'absent', status: 'Blocked' },
      { truth: 'present', status: 'Not found' }, { truth: 'present', status: 'Found' },
      { truth: 'present', status: 'Unknown' }, { truth: 'present', status: 'Blocked' },
    ] },
    { quality: 'degraded', controls: [{ truth: 'absent', status: 'Found' }] },
    { quality: 'partial', controls: [{ truth: 'present', status: 'Not found' }] },
  ]);
  for (const group of [result.absent, result.present]) {
    assert.deepEqual(group, { found: 1, notFound: 1, unknown: 1, blocked: 1,
      errors: 1, decided: 2, total: 4, errorRate: 0.5, undecidedRate: 0.5 });
  }
  assert.equal(result.excludedRuns, 2);
  const empty = measureControls([{ quality: 'clean', controls: [{ truth: 'absent', status: 'Unknown' }] }]);
  assert.equal(formatRate(empty.absent.errorRate), 'not measured');
  assert.equal(formatRate(empty.present.undecidedRate), 'not measured');
  assert.equal(formatRate(result.absent.errorRate), '50.0%');
  assert.throws(() => measureControls([{ quality: 'clean', controls: [{ truth: 'absent', status: 'Error' }] }]));
});

test('evidence promotion preparation records inventory, gates and non-goals', () => {
  const doc = read('docs/evidence-promotion-prep.md');
  for (const phrase of ['Evidence v2', 'Clue v1', 'Partner envelope v1', 'frozen',
    'backup', 'staging-to-main diff', 'npm run check', 'npm test', 'CI',
    'Render', '/version.json', 'rollback', 'verify-deploy.js', 'source counts',
    'homepage wording', 'maintainer decision', 'No production promotion',
    'No paid enabling', 'not a flag', 'No DNS change', 'Terms/privacy']) {
    assert.ok(doc.toLowerCase().includes(phrase.toLowerCase()), phrase);
  }
});

test('pricing scenarios carry no figures and never appear on public pages', () => {
  const proposal = read('docs/drafts/pricing-funnel-proposal.md');
  assert.ok(proposal.startsWith('# DRAFT PROPOSAL — NOT DECIDED. Operator confirmation required. Pricing must be decided before step 6. Do not publish these figures as PROBE pricing.'));
  assert.match(proposal, /Pricing|pricing/);
  // No scenario figures in the public repo: pricing is undecided.
  assert.doesNotMatch(proposal, /\$\d|USD\s+\d/);
  const scenarioLines = proposal.split('\n').filter(line => /Proposal scenario [ABC]/.test(line));
  assert.equal(scenarioLines.length, 3);
  for (const line of scenarioLines) {
    assert.match(line, /price undecided/);
    assert.ok(line.includes('[OPERATOR CONFIRM: supplier cost, margin, caps]'));
  }
  assert.match(proposal, /first paid wedge[^.\n]*capture \+ local case file/i);
  assert.match(proposal, /accounts\/auth[^.\n]*explicit opt-in[^.\n]*operator decision/i);
  assert.match(proposal, /API.partner/i);
  for (const field of ['classifierVersion', 'catalogueHash', 'evidenceHash']) assert.ok(proposal.includes(field));
  assert.match(proposal, /comments.*cut from v1/i);
  const publicPages = fs.readdirSync(root).filter(file => file.endsWith('.html'))
    .concat(fs.readdirSync(path.join(root, 'blog')).filter(file => file.endsWith('.html')).map(file => `blog/${file}`));
  for (const file of publicPages) {
    const html = read(file);
    assert.doesNotMatch(html, /\$\d|USD\s+\d+\s*[–-]\s*\$?\d+|pricing-funnel-proposal/, file);
    const $ = cheerio.load(html);
    if (file !== 'accuracy.html') assert.equal($('a[href^="/accuracy"]').length, 0, file);
  }
  assert.doesNotMatch(read('accuracy.html'), /(?:USD|\$)\s*\d/);
});
