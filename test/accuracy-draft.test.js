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

test('accuracy draft is served for GET/HEAD but internal proposal and schema docs are private', () => {
  for (const [pathname, expected] of [
    ['/accuracy', 200], ['/docs/drafts/pricing-funnel-proposal.md', 404], ['/docs/evidence-schema.md', 404],
  ]) {
    for (const serve of [serveRequestPath, handleHead]) {
      const res = { writeHead(status) { this.status = status; }, end() {} };
      serve(res, pathname);
      assert.equal(res.status, expected, pathname);
    }
  }
});

test('pricing scenarios stay labelled proposals and never appear on public pages', () => {
  const proposal = read('docs/drafts/pricing-funnel-proposal.md');
  assert.ok(proposal.startsWith('# DRAFT PROPOSAL — NOT DECIDED. Operator confirmation required. Pricing must be decided before step 6. Do not publish these figures as PROBE pricing.'));
  assert.match(proposal, /Pricing|pricing/);
  const figureLines = proposal.split('\n').filter(line => /\$\d/.test(line));
  assert.ok(figureLines.length >= 2 && figureLines.length <= 3);
  for (const line of figureLines) {
    assert.match(line, /proposal|scenario/i);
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
