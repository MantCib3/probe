'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cheerio = require('cheerio');
const { serveRequestPath, handleHead } = require('../lib/static');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('accuracy stays an unlinked, noindex draft with only operator-confirm results', () => {
  const html = read('accuracy.html');
  const $ = cheerio.load(html);
  assert.equal($('meta[name="robots"]').attr('content'), 'noindex,nofollow');
  assert.ok($('body').text().includes('DRAFT — operator confirmation required before publication'));
  for (const field of ['harness run ID', 'control-set version', 'classifierVersion', 'catalogueHash',
    'classifierSha256', 'exact command and manifest']) {
    assert.ok(html.includes(`[OPERATOR CONFIRM: ${field}`), field);
  }
  assert.match($('body').text(), /Accuracy figures may only come from a reproducible harness run/);
  assert.match($('body').text(), /never hand-enter a metric without the run/);
  assert.ok($('tbody td').length > 0);
  for (const cell of $('tbody td').toArray()) assert.equal($(cell).text(), '[OPERATOR CONFIRM]');
  for (const file of ['sitemap.xml', 'index.html', 'llms.txt', 'blog/index.html']) {
    assert.doesNotMatch(read(file), /(?:href=["']\/accuracy(?:\.html)?["']|https:\/\/usernameprobe\.com\/accuracy)/, file);
  }
  for (const line of html.split('\n').filter(line => line.includes('%'))) {
    assert.match(line, /OPERATOR CONFIRM|\/blog\/(?:checking-the-checks|improving-accuracy-without-guessing).*2026-\d{2}-\d{2}/);
  }
  for (const slug of ['checking-the-checks', 'improving-accuracy-without-guessing']) {
    const snapshot = $(`p:has(a[href="/blog/${slug}"])`);
    assert.match(snapshot.text(), /Historical/);
    assert.match(snapshot.find('time').attr('datetime'), /^2026-\d{2}-\d{2}$/);
  }
});

test('accuracy draft is not servable and internal proposal and schema docs are private', () => {
  // Draft pending operator confirmation: kept in the repo, never public.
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
