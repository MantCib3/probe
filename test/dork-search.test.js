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

function request(engine, responses, query = '', target = 'torvalds') {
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
    handleDorkSearch(res, new URL(`https://example.com/?target=${encodeURIComponent(target)}&engine=${engine}${query}`));
  });
}

function staging(t, value) {
  const previous = process.env.PROBE_STAGING;
  t.after(() => {
    if (previous === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = previous;
  });
  if (value === undefined) delete process.env.PROBE_STAGING;
  else process.env.PROBE_STAGING = value;
}

test('indexed searches are unavailable outside staging while ordinary searches still work', async t => {
  staging(t, undefined);
  for (const value of [undefined, '0', 'true']) {
    if (value === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = value;
    const indexed = await request('google', [], '&site=x.com&sourceId=x');
    assert.equal(indexed.status, 404);
    assert.deepEqual(indexed.body, { error: 'Unavailable.' });
    assert.equal(indexed.calls.length, 0);
    const plain = await request('google', ['## [Result](https://example.org/a)\nSnippet']);
    assert.equal(plain.status, 200);
    assert.equal(plain.body.results[0].url, 'https://example.org/a');
    assert.equal(plain.body.provider, 'proxy-google');
  }
});

test('each tab queries only its own engine, in provider order', async () => {
  for (const [engine, urls, provider, resultUrl] of [
    ['google', ['https://r.jina.ai/https://www.google.com/search?q=%22torvalds%22'], 'proxy-google', 'https://example.org/a'],
    ['yandex', ['https://r.jina.ai/http://yandex.com/search/?text=%22torvalds%22'], 'proxy-yandex', 'https://example.org/a'],
    ['ddg', ['https://lite.duckduckgo.com/lite/?q=%22torvalds%22', 'https://r.jina.ai/https://duckduckgo.com/html/?q=%22torvalds%22'], 'proxy-ddg', 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa'],
    ['bing', ['https://www.bing.com/search?q=%22torvalds%22&setlang=en-US&cc=US', 'https://r.jina.ai/http://www.bing.com/search?q=%22torvalds%22'], 'proxy-bing', bingLink('https://example.org/a').replace(/&amp;/g, '&')],
  ]) {
    const result = await request(engine, [...Array(urls.length - 1).fill('{"code":429}'), `## [torvalds](${resultUrl})\nSnippet`]);
    assert.equal(result.status, 200);
    assert.equal(result.body.results[0].engine, engine);
    assert.equal(result.body.requestedEngine, engine);
    assert.equal(result.body.results[0].requestedEngine, engine);
    assert.equal(result.body.provider, provider);
    assert.equal(result.body.results[0].provider, provider);
    assert.equal(result.body.results[0].url, 'https://example.org/a');
    assert.deepEqual(result.calls.map(call => call[0]), urls);
    for (const call of result.calls) assert.deepEqual(call.slice(1), [6500, 4, {}]);
  }
  for (const [engine, html, provider] of [['ddg', fixture, 'lite-ddg'], ['bing', bingFixture.replace('First &amp;', 'torvalds &amp;'), 'bing-html']]) {
    const result = await request(engine, [html]);
    assert.equal(result.calls.length, 1);
    assert.equal(result.body.provider, provider);
    assert.equal(result.body.results[0].provider, provider);
  }
});

test('all failed attempts produce explicit unavailability, but a genuine empty page is not a failure', async () => {
  const failure = await request('google', ['{"code":429}']);
  assert.equal(failure.status, 503);
  assert.deepEqual(failure.body, { ok: false, error: 'Search engine temporarily unavailable.',
    engine: 'google', requestedEngine: 'google', unavailable: true });
  const unmarked = await request('google', ['<html>bot wall</html>']);
  assert.equal(unmarked.status, 503);
  assert.equal(unmarked.body.engine, 'google');
  assert.equal(unmarked.body.unavailable, true);
  const otherEngineFailure = await request('yandex', ['<html>bot wall</html>']);
  assert.equal(otherEngineFailure.status, 503);
  assert.equal(otherEngineFailure.body.engine, 'yandex');
  assert.equal(otherEngineFailure.calls[0][0], 'https://r.jina.ai/http://yandex.com/search/?text=%22torvalds%22');
  const empty = await request('bing', ['<html>No results found</html>', '{"code":429}']);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { ok: true, target: 'torvalds', engine: 'bing',
    requestedEngine: 'bing', provider: 'bing-html', results: [] });
  suppressed = true;
  const hidden = await request('bing', []);
  suppressed = false;
  assert.equal(hidden.calls.length, 0);
  assert.deepEqual(hidden.body, { ok: true, results: [] });
  const recovered = await request('bing', ['<html>No results found</html>', `## [torvalds](${bingLink('https://example.org/a').replace(/&amp;/g, '&')})\nSnippet`]);
  assert.equal(recovered.body.results[0].url, 'https://example.org/a');
});

test('Bing returns only target-related SERP entries and rejects consent or generic pages', async () => {
  const readFixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
  const html = readFixture('dork-bing-results.html');
  const consent = readFixture('dork-bing-consent.html');
  const result = await request('bing', [html], '', 'codinghorror');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.results.map(item => item.url),
    ['https://example.org/codinghorror', 'https://example.net/profile']);
  assert.equal(result.body.provider, 'bing-html');

  const irrelevant = await request('bing', [consent, '## [Microsoft](https://www.microsoft.com/)\nProducts'], '', 'codinghorror');
  assert.equal(irrelevant.status, 503);
  assert.equal(irrelevant.body.unavailable, true);
  assert.equal(irrelevant.body.engine, 'bing');

  const rawLink = await request('bing', [consent, 'https://example.org/codinghorror'], '', 'codinghorror');
  assert.equal(rawLink.status, 503);
  const footer = await request('bing', [consent, '## [Microsoft](https://www.microsoft.com/)\nProducts\n\nSearch for codinghorror'], '', 'codinghorror');
  assert.equal(footer.status, 503);
  const proxy = await request('bing', [consent, '## [CodingHorror](https://example.org/profile)\nA developer'], '', 'codinghorror');
  assert.equal(proxy.body.provider, 'proxy-bing');
  assert.equal(proxy.body.results[0].url, 'https://example.org/profile');
});

test('Bing filters before applying the result limit', async () => {
  const unrelated = Array.from({ length: 9 }, (_, i) =>
    `<li class="b_algo"><h2><a href="https://example.org/${i}">Generic</a></h2></li>`).join('');
  const relevant = '<li class="b_algo"><h2><a href="https://example.org/%74orvalds">Profile</a></h2></li>';
  const result = await request('bing', [`<ul>${unrelated}${relevant}</ul>`]);
  assert.equal(result.status, 200);
  assert.equal(result.body.results[0].url, 'https://example.org/%74orvalds');
});

test('Google and DuckDuckGo failures retain their requested engine without substitution', async () => {
  for (const engine of ['google', 'ddg']) {
    const result = await request(engine, [new Error('Unavailable'), new Error('Unavailable')]);
    assert.equal(result.status, 503);
    assert.equal(result.body.engine, engine);
    assert.equal(result.body.requestedEngine, engine);
    assert.equal(result.body.unavailable, true);
    assert.ok(result.calls.every(call => !/bing\.com|yandex\.com/.test(call[0])));
  }
});

test('unsupported engines are rejected instead of silently substituting Google', async () => {
  const result = await request('ask', []);
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, { ok: false, error: 'Unsupported search engine.' });
  assert.equal(result.calls.length, 0);
});

test('indexed trace requests are exact-site, selected-engine clues with unknown coverage', async t => {
  staging(t, '1');
  const calls = [];
  fetchStub = async (...args) => {
    calls.push(args);
    return `## [Alice on X](https://x.com/alice/status/123)\nPosted by @alice — public snippet`;
  };
  const res = await new Promise(resolve => {
    const response = {
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, body: JSON.parse(body) }); },
    };
    handleDorkSearch(response, new URL('https://probe.test/?target=alice&engine=bing&site=x.com&sourceId=x'));
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => /site%3Ax\.com/.test(call[0])));
  assert.match(calls[0][0], /bing\.com/);
  assert.equal(res.body.requestedEngine, 'bing');
  assert.equal(res.body.provider, 'proxy-bing');
  assert.equal(res.body.clues[0].kind, 'indexed_authored');
  assert.equal(res.body.clues[0].verdictContribution, 'none');
  assert.match(res.body.clues[0].payload.coverage, /denominator unknown/);
  const bad = await new Promise(resolve => {
    const response = { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: JSON.parse(body) }); } };
    handleDorkSearch(response, new URL('https://probe.test/?target=alice&site=evil.test&sourceId=x'));
  });
  assert.equal(bad.status, 400);
});

test('indexed trace site allowlist includes the additional public platforms', async t => {
  staging(t, '1');
  const calls = [];
  fetchStub = async (...args) => {
    calls.push(args);
    return '## [Alice on Threads](https://www.threads.net/@alice/post/123)\nPosted by @alice';
  };
  const res = await new Promise(resolve => {
    const response = {
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, body: JSON.parse(body) }); },
    };
    handleDorkSearch(response, new URL('https://probe.test/?target=alice&engine=google&site=threads.net&sourceId=threads'));
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /site%3Athreads\.net/);
  assert.equal(res.body.clues[0].payload.source, 'Threads');
  assert.equal(res.body.clues[0].kind, 'indexed_authored');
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
  assert.match(route, /error: 'Search engine temporarily unavailable\.'/);
  assert.match(route, /if \(!\['google', 'bing', 'ddg', 'yandex'\]\.includes\(engine\)\)/);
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
  test(`${filename}: real renderer keeps 503 unavailability distinct from empty and labels the provider`, async () => {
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
    response = { ok: false, json: async () => ({ ok: false,
      error: 'Search engine temporarily unavailable.', engine: 'google', unavailable: true }) };
    await vm.runInContext('runDorkSearch()', context);
    assert.equal(status.textContent, 'Google is currently unavailable. Try another engine or try again later.');
    assert.match(list.innerHTML, /Google is currently unavailable/);
    assert.doesNotMatch(status.textContent + list.innerHTML, /No (?:indexed references|results)/i);

    vm.runInContext("activeDorkEngine = 'ddg'", context);
    response = { ok: false, json: async () => ({ ok: false,
      error: 'Search engine temporarily unavailable.', engine: 'ddg', unavailable: true }) };
    await vm.runInContext('runDorkSearch()', context);
    assert.equal(status.textContent, 'DuckDuckGo is currently unavailable. Try another engine or try again later.');
    assert.match(list.innerHTML, /DuckDuckGo is currently unavailable/);
    vm.runInContext("activeDorkEngine = 'google'", context);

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
