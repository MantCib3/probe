'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { load } = require('../lib/html-query');
const hints = require('../metadata-hints.json');

test('HTML parsing retains browser error recovery and document text', () => {
  const $ = load('<table><tr><td>one<td>two</table><p>alpha<div>beta</div>tail');
  assert.deepEqual($('table td').map((_, node) => $(node).text()).get(), ['one', 'two']);
  assert.equal($('p').text(), 'alpha');
  assert.equal($('body').text(), 'onetwoalphabetatail');
  assert.equal($('missing').attr('href'), undefined);
});

test('deep HTML trees can be queried and read without overflowing the stack', () => {
  const $ = load('<div>'.repeat(10000) + '<span id="target">deep</span>' + '</div>'.repeat(10000));
  assert.equal($('div').length, 10000);
  assert.equal($('#target').text(), 'deep');
  assert.equal($('body').text(), 'deep');
});

test('template content is discoverable without crossing its fragment boundary', () => {
  const $ = load('<div><template><p class="inside">template</p></template></div><div>joined</div><div>since 2020</div>');
  assert.equal($('.inside').text(), 'template');
  assert.equal($('template').find('p').length, 0);
  assert.equal($('template').contents().find('p').length, 1);
  assert.equal($('.inside').closest('template').length, 0);
  assert.equal($('div:has(p.inside)').length, 1);
  assert.equal($('template:has(p.inside)').length, 1);
  assert.equal($("div:not(:has(*)):not(:empty):has(+ div:contains('since'))").text(), 'joined');
});

test('script contents, rel tokens and scoped item properties retain their values', () => {
  const json = '{"text":"<tag> &amp;"}';
  const $ = load(`<script type="application/ld+json">${json}</script>
    <div itemscope id="owner"><a itemprop="sameAs" rel="external me" href="https://example.test/a">A</a>
      <div itemscope><a itemprop="sameAs" rel="me" href="https://example.test/b">B</a></div>
    </div>`);
  assert.equal($('script').contents().text(), json);
  const scope = $('#owner')[0];
  const owned = $(scope).find('[itemprop~="sameAs"]')
    .filter((_, node) => $(node).closest('[itemscope]')[0] === scope);
  assert.deepEqual(owned.map((_, node) => $(node).attr('href')).get(), ['https://example.test/a']);
  assert.equal($('a[rel~="me"]').length, 2);
  assert.equal($(owned.toArray()).first().text(), 'A');
});

test('shipped dynamic hint selectors compile and match representative content', () => {
  const $ = load('<div class="author-header__stat"><span class="author-header__stat-label">Joined</span><span class="author-header__stat-value">2020</span></div>');
  assert.equal($(".author-header__stat:has(.author-header__stat-label:contains('Joined')) .author-header__stat-value").text(), '2020');
  const selectors = new Set();
  function collect(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.selector === 'string') selectors.add(value.selector);
    for (const child of Object.values(value)) collect(child);
  }
  collect(hints);
  assert.ok(selectors.size > 0);
  for (const selector of selectors) assert.doesNotThrow(() => $(selector), selector);
});

test('XML mode preserves case, self-closing tags and entities', () => {
  const $ = load('<urlset><url><loc>https://example.test/?a=1&amp;b=2</loc><empty/></url><URL><loc>other</loc></URL></urlset>', { xmlMode: true });
  assert.equal($('url').length, 1);
  assert.equal($('URL').length, 1);
  assert.equal($('url > loc').text(), 'https://example.test/?a=1&b=2');
  assert.equal($('empty').length, 1);
});

test('sibling traversal stops at the next result row', () => {
  const $ = load('<table><tr><td><a class="result-link">one</a></td></tr><tr><td class="result-snippet">snippet</td></tr><tr><td><a class="result-link">two</a></td></tr><tr><td class="result-snippet">other</td></tr></table>');
  assert.equal($('a.result-link').first().closest('tr').nextUntil('tr:has(a.result-link)').find('.result-snippet').text(), 'snippet');
});
