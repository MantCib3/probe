'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const fetchModule = require('../lib/http-fetch');
const suppression = require('../lib/suppression');
const originalFetch = fetchModule.fetchText;
const originalSuppressed = suppression.isSuppressed;
let fetchStub;
let suppressed = false;
fetchModule.fetchText = (...args) => fetchStub(...args);
suppression.isSuppressed = () => suppressed;
const { handleDorkSearch, extractLiteEntries, extractBingEntries, isUpstreamFailureBody } = require('../lib/routes/dork-search');
fetchModule.fetchText = originalFetch;
suppression.isSuppressed = originalSuppressed;

const fixture = `
<table>
<tr><td><a href='//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa&amp;rut=1' class='other result-link'>First &amp; <b>best</b></a></td></tr>
<tr><td class="result-snippet">A &amp; <b>useful</b> snippet</td></tr>
<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa">Duplicate</a></td></tr>
<tr><td class="result-snippet">Duplicate snippet</td></tr>
<tr><td><a class="result-link" href="//duckduckgo.com/settings">Navigation</a></td></tr>
<tr><td><a href='https://example.net/b' class="result-link">Second &#39;result&#39;</a></td></tr>
<tr><td class='result-snippet'> More
  details &lt;here&gt; </td></tr>
</table>`;

test('Lite parser unwraps, cleans, deduplicates and filters results', () => {
  assert.deepEqual(extractLiteEntries(fixture), [
    { title: 'First & best', url: 'https://example.org/a', snippet: 'A & useful snippet' },
    { title: "Second 'result'", url: 'https://example.net/b', snippet: 'More details <here>' },
  ]);
});

test('Lite parser caps result count and text lengths', () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    `<tr><td><a class="result-link" href="https://example.org/${i}">${'x'.repeat(200)}</a></td></tr>
     <tr><td class="result-snippet">${'y'.repeat(300)}</td></tr>`).join('');
  const results = extractLiteEntries(`<table>${rows}</table>`);
  assert.equal(results.length, 8);
  assert.equal(results[0].title.length, 160);
  assert.equal(results[0].snippet.length, 280);
});

const bingLink = url => `https://www.bing.com/ck/a?!&amp;u=a1${Buffer.from(url).toString('base64url')}&amp;ntb=1`;
const bingFixture = `
<ul>
<li class="b_algo"><h2><a href="${bingLink('https://example.org/a')}">First &amp; <b>best</b></a></h2>
  <div class="b_caption"><p>A &amp; <b>useful</b> snippet</p></div></li>
<li class="b_algo"><h2><a href="${bingLink('https://example.org/a')}">Duplicate</a></h2></li>
<li class="b_algo"><h2><a href="${bingLink('https://www.bing.com/settings')}">Navigation</a></h2></li>
<li class="b_algo"><h2><a href="https://example.net/b">Second &#39;result&#39;</a></h2>
  <p> More
  details &lt;here&gt; </p></li>
<li class="b_algo"><h2><a href="javascript:alert(1)">Invalid</a></h2></li>
</ul>`;

test('Bing parser unwraps, cleans, deduplicates and filters results', () => {
  assert.deepEqual(extractBingEntries(bingFixture), [
    { title: 'First & best', url: 'https://example.org/a', snippet: 'A & useful snippet' },
    { title: "Second 'result'", url: 'https://example.net/b', snippet: 'More details <here>' },
  ]);
});

test('Bing parser caps result count and text lengths', () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    `<li class="b_algo"><h2><a href="https://example.org/${i}">${'x'.repeat(200)}</a></h2>
     <div class="b_caption"><p>${'y'.repeat(300)}</p></div></li>`).join('');
  const results = extractBingEntries(`<ul>${rows}</ul>`);
  assert.equal(results.length, 8);
  assert.equal(results[0].title.length, 160);
  assert.equal(results[0].snippet.length, 280);
});

test('upstream failures are distinguished from Lite pages', () => {
  for (const body of ['', ' \n ', '{"code":429,"name":"RateLimitTriggeredError"}',
    '{"status":42903}', '<form action="/anomaly.js">', "<form id='img-form'>",
    '<title>Verify you are human</title>', '<title>Unusual traffic</title>']) {
    assert.equal(isUpstreamFailureBody(body), true, body);
  }
  assert.equal(isUpstreamFailureBody(fixture), false);
  assert.equal(isUpstreamFailureBody('<title>captcha - Search</title><p>Please solve this puzzle</p>'), false);
});

function request(engine, responses) {
  const calls = [];
  fetchStub = async (...args) => {
    calls.push(args);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  };
  return new Promise(resolve => {
    const res = {
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, body: JSON.parse(body), calls }); },
    };
    handleDorkSearch(res, new URL(`https://example.com/?target=torvalds&engine=${engine}`));
  });
}

test('all engines try Lite, Bing HTML, then proxy and keep their requested engine', async () => {
  for (const engine of ['google', 'ddg', 'bing', 'yandex']) {
    const url = engine === 'bing' ? bingLink('https://example.org/a').replace(/&amp;/g, '&')
      : engine === 'yandex' ? 'https://example.org/a'
        : 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa';
    const fallback = `## [Result](${url})\nSnippet`;
    const result = await request(engine, ['{"code":429}', new Error('unavailable'), fallback]);
    assert.equal(result.status, 200);
    assert.equal(result.body.results[0].engine, engine);
    assert.equal(result.body.results[0].url, 'https://example.org/a');
    assert.equal(result.body.provider, `proxy-${engine}`);
    assert.equal(result.body.results[0].provider, `proxy-${engine}`);
    assert.equal(result.calls.length, 3);
    assert.equal(result.calls[0][0], 'https://lite.duckduckgo.com/lite/?q=%22torvalds%22');
    assert.equal(result.calls[1][0], 'https://www.bing.com/search?q=%22torvalds%22&setlang=en-US&cc=US');
    assert.match(result.calls[2][0], /^https:\/\/r\.jina\.ai\//);
    for (const call of result.calls) assert.deepEqual(call.slice(1), [6500, 4, {}]);
    const bing = await request(engine, ['<html>bot wall</html>', bingFixture]);
    assert.equal(bing.body.results[0].engine, engine);
    assert.equal(bing.body.results[0].url, 'https://example.org/a');
    assert.equal(bing.calls.length, 2);
  }
  const lite = await request('ddg', [fixture]);
  assert.equal(lite.calls.length, 1);
  assert.equal(lite.body.provider, 'lite-ddg');
  assert.equal(lite.body.results[0].provider, 'lite-ddg');
  const bing = await request('bing', ['<html>No results found</html>', bingFixture]);
  assert.equal(bing.calls.length, 2);
  assert.equal(bing.body.provider, 'bing-html');
  assert.equal(bing.body.results[0].provider, 'bing-html');
});

test('all failed attempts produce 502, but a genuine empty page is not a failure', async () => {
  const failure = await request('google', ['{"code":429}', new Error('unavailable'), '{"status":42903}']);
  assert.equal(failure.status, 502);
  assert.deepEqual(failure.body, { ok: false, error: 'Dork lookup failed.' });
  const unmarked = await request('google', Array(3).fill('<html>bot wall</html>'));
  assert.equal(unmarked.status, 502);
  assert.deepEqual(unmarked.body, { ok: false, error: 'Dork lookup failed.' });
  const empty = await request('bing', ['<html>No results found</html>', '{"code":429}', '<html>bot wall</html>']);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.results, []);
  suppressed = true;
  const hidden = await request('bing', []);
  suppressed = false;
  assert.equal(hidden.calls.length, 0);
  assert.deepEqual(hidden.body, empty.body);
  const recovered = await request('google', ['<html>No results found</html>', bingFixture]);
  assert.equal(recovered.body.results[0].url, 'https://example.org/a');
});

const root = path.join(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'script.js'), 'utf8');
const route = fs.readFileSync(path.join(root, 'lib/routes/dork-search.js'), 'utf8');
function between(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1);
  return source.slice(from, to);
}

test('route and tab handler preserve failure handling and explicit-search consent', () => {
  assert.match(route, /lite\.duckduckgo\.com\/lite/);
  assert.match(route, /if \(!receivedPage && lastError\) throw lastError/);
  assert.match(route, /ok: false, error: 'Dork lookup failed\.'/);
  const tabs = between(script, 'if (dorkTabs) {', '\n  if (dorkSearchBtn)');
  assert.match(tabs, /dorkResultsCache\.has\(cacheKey\)/);
  assert.match(tabs, /renderDorkResults\(searched, false\)/);
  assert.doesNotMatch(tabs, /\bfetch\s*\(|\brunDorkSearch\s*\(/);
  assert.equal((script.match(/\brunDorkSearch\(\)/g) || []).length, 2);
});

test('search caches empty results and drops responses from a new scan', async () => {
  const search = between(script, 'async function runDorkSearch()', '\nfunction initSidePanel()');
  let resolveFetch;
  const rendered = [];
  const context = vm.createContext({
    fetch: () => new Promise(resolve => { resolveFetch = resolve; }),
    AbortSignal,
    dorkSearchBtn: {},
    dorkTabs: null,
    dorkStatus: {},
    dorkResultsList: {},
    renderDorkResults: searched => rendered.push(searched),
  });
  vm.runInContext("let lastScannedTarget = 'alice', activeDorkEngine = 'google', dorkResults = [], dorkProvider = '', dorkSearchGeneration = 0; const dorkResultsCache = new Map();", context);
  vm.runInContext(search, context);
  let pending = vm.runInContext('runDorkSearch()', context);
  resolveFetch({ ok: true, json: async () => ({ ok: true, results: [] }) });
  await pending;
  assert.equal(vm.runInContext("dorkResultsCache.has('alice\\ngoogle')", context), true);
  assert.deepEqual(rendered, [true]);

  pending = vm.runInContext('runDorkSearch()', context);
  vm.runInContext("lastScannedTarget = 'bob'; dorkSearchGeneration++; dorkResultsCache.clear();", context);
  resolveFetch({ ok: true, json: async () => ({ ok: true, results: [{ url: 'https://example.com' }] }) });
  await pending;
  assert.equal(vm.runInContext('dorkResultsCache.size', context), 0);
  assert.deepEqual(rendered, [true]);
});

test('switching tabs restores cached results without searching', () => {
  const tabs = between(script, 'if (dorkTabs) {', '\n  if (dorkSearchBtn)');
  let click;
  const rendered = [];
  const context = vm.createContext({
    dorkTabs: {
      addEventListener: (_, handler) => { click = handler; },
      querySelectorAll: () => [],
    },
    updateDorkPanel() {},
    renderDorkResults: (searched, previews) => rendered.push({ searched, previews, count: vm.runInContext('dorkResults.length', context) }),
  });
  vm.runInContext("let lastScannedTarget = 'alice', activeDorkEngine = 'google', dorkResults = [], dorkProvider = ''; const dorkResultsCache = new Map([['alice\\ngoogle', {results: [{url: 'https://example.org'}], provider: 'proxy-google'}], ['alice\\nddg', {results: [], provider: ''}]]);", context);
  vm.runInContext(tabs, context);
  for (const engine of ['ddg', 'bing', 'google']) {
    click({ target: { closest: () => ({ disabled: false, dataset: { engine } }) } });
  }
  assert.deepEqual(rendered, [
    { searched: true, previews: false, count: 0 },
    { searched: false, previews: false, count: 0 },
    { searched: true, previews: false, count: 1 },
  ]);
});

for (const filename of ['script.js', 'script.min.js']) {
  test(`${filename}: real renderer keeps 502 failure distinct from empty and labels the provider`, async () => {
    const status = {};
    const list = { querySelectorAll: () => [] };
    const elements = { dorkStatus: status, dorkResultsList: list, dorkSearchBtn: {} };
    let response;
    const context = vm.createContext({
      URL, AbortSignal,
      fetch: async () => response,
      document: { getElementById: id => elements[id] || null, addEventListener() {} },
    });
    if (filename === 'script.js') {
      vm.runInContext(fs.readFileSync(path.join(root, 'client', 'util.js'), 'utf8'), context);
      vm.runInContext(fs.readFileSync(path.join(root, 'client', 'profile-fields.js'), 'utf8'), context);
      vm.runInContext(fs.readFileSync(path.join(root, 'client', 'profile-model.js'), 'utf8'), context);
      vm.runInContext(fs.readFileSync(path.join(root, 'client', 'analyst-core.js'), 'utf8'), context);
    }
    vm.runInContext(fs.readFileSync(path.join(root, filename), 'utf8'), context);
    vm.runInContext("lastScannedTarget = 'alice'; activeDorkEngine = 'google'", context);
    response = { ok: false, json: async () => ({ ok: false, error: 'Dork lookup failed.' }) };
    await vm.runInContext('runDorkSearch()', context);
    assert.equal(status.textContent, 'Dork lookup failed.');
    assert.match(list.innerHTML, /Search failed/);
    assert.doesNotMatch(status.textContent + list.innerHTML, /No (?:indexed references|results)/i);

    response = { ok: true, json: async () => ({ ok: true, results: [] }) };
    await vm.runInContext('runDorkSearch()', context);
    assert.match(status.textContent, /No indexed references to show/);
    response = { ok: true, json: async () => ({ ok: true, provider: 'proxy-google', results: [
      { url: 'https://example.org/alice', title: 'Alice', provider: 'proxy-google' },
    ] }) };
    await vm.runInContext('runDorkSearch()', context);
    assert.match(status.textContent, /Google via proxy/);
    assert.equal(vm.runInContext("dorkResultsCache.get('alice\\ngoogle').provider", context), 'proxy-google');
  });
}
