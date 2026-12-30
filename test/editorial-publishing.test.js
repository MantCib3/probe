'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const cheerio = require('../lib/html-query');

const root = path.join(__dirname, '..');
const slugs = [
  'audit-your-username-footprint',
  'choosing-a-private-username',
  'how-to-search-a-username',
  'when-a-profile-field-stays-empty',
];
const newSlugs = ['giving-up-your-privacy', 'accuracy-methodology'];
const redirects = {
  'measuring-username-search-accuracy': '/blog/accuracy-methodology',
  'improving-accuracy-without-guessing': '/blog/accuracy-methodology',
  'reading-an-accuracy-snapshot': '/blog/accuracy-methodology',
  'what-were-building-next': '/roadmap',
  'the-soft-404-epidemic': '/blog/',
  'decay-of-the-open-web': '/blog/',
  'the-internet-isnt-forever': '/blog/',
  'what-your-username-doesnt-hide': '/blog/',
};
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

test('new articles have consistent SEO, discovery links and local assets', () => {
  const index = cheerio.load(read('blog/index.html'));
  const blog = JSON.parse(index('script[type="application/ld+json"]').text());
  for (const slug of slugs) {
    const canonical = `https://usernameprobe.com/blog/${slug}`;
    const $ = cheerio.load(read(`blog/${slug}.html`));
    const structured = JSON.parse($('script[type="application/ld+json"]').text());
    assert.equal($('link[rel="canonical"]').attr('href'), canonical);
    assert.equal($('meta[property="og:url"]').attr('content'), canonical);
    assert.equal(structured.url, canonical);
    assert.equal(structured.mainEntityOfPage, canonical);
    assert.equal(structured.headline, $('h1').text());
    assert.ok(structured.datePublished);
    const image = `https://usernameprobe.com/social/${slug}.png?v=7`;
    for (const selector of ['meta[property="og:image"]', 'meta[property="og:image:secure_url"]', 'meta[name="twitter:image"]']) {
      assert.equal($(selector).attr('content'), image);
    }
    assert.equal(structured.image, image);
    assert.ok($('meta[property="og:image:alt"]').attr('content'));
    assert.ok($('meta[name="twitter:image:alt"]').attr('content'));
    assert.equal(index(`.post-row[href="/blog/${slug}"]`).length, 1);
    assert.ok(blog.blogPost.some(post => post.url === canonical));
    assert.ok(read('sitemap.xml').includes(`<loc>${canonical}</loc>`));
    assert.ok(read('llms.txt').includes(canonical));
    assert.ok(read('social/captions.txt').includes(canonical));
    for (const element of $('link[href^="/"],script[src^="/"]').toArray()) {
      const asset = $(element).attr('href') || $(element).attr('src');
      assert.ok(fs.existsSync(path.join(root, asset.split('?')[0])), asset);
    }
  }
});

test('cards have 1200 by 630 PNG dimensions and roadmap cache metadata is updated', () => {
  for (const slug of ['probe-roadmap', ...slugs]) {
    const png = fs.readFileSync(path.join(root, 'social', `${slug}.png`));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 1200);
    assert.equal(png.readUInt32BE(20), 630);
  }
  const $ = cheerio.load(read('roadmap.html'));
  assert.equal($('meta[property="og:image"]').attr('content'), 'https://usernameprobe.com/social/probe-roadmap.png?v=7');
  assert.equal($('meta[name="twitter:image"]').attr('content'), $('meta[property="og:image"]').attr('content'));
  const source = read('social/render-cards.js');
  assert.ok(source.includes('class="timeline"'));
  assert.ok(!source.includes('ROADMAP STAGES'));
  assert.ok(source.includes('original-brand.png'));
  assert.ok(source.includes('font-size:${STYLE.headline}px;line-height:.86;letter-spacing:-3px;font-weight:700'));
});

test('every published article has complete social card metadata matching its image', () => {
  const files = fs.readdirSync(path.join(root, 'blog')).filter(file => file.endsWith('.html') && file !== 'index.html');
  for (const file of files) {
    const $ = cheerio.load(read(`blog/${file}`));
    for (const property of ['og:title', 'og:description', 'og:image']) {
      assert.ok($(`meta[property="${property}"]`).attr('content'), `${file}: ${property}`);
    }
    assert.equal($('meta[name="twitter:card"]').attr('content'), 'summary_large_image', file);
    const image = $('meta[property="og:image"]').attr('content');
    assert.equal($('meta[property="og:image:secure_url"]').attr('content'), image, file);
    assert.equal($('meta[property="og:image:type"]').attr('content'), 'image/png', file);
    const url = new URL(image);
    assert.equal(url.origin, 'https://usernameprobe.com', file);
    const png = fs.readFileSync(path.join(root, url.pathname));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file);
    assert.equal($('meta[property="og:image:width"]').attr('content'), String(png.readUInt32BE(16)), file);
    assert.equal($('meta[property="og:image:height"]').attr('content'), String(png.readUInt32BE(20)), file);
  }
});

test('accuracy table is keyboard-scrollable and has responsive editorial styles', () => {
  const $ = cheerio.load(read('blog/accuracy-methodology.html'));
  const wrapper = $('.article-copy .article-table-wrap');
  assert.equal(wrapper.length, 1);
  assert.equal(wrapper.attr('tabindex'), '0');
  assert.ok(wrapper.attr('aria-label'));
  assert.equal(wrapper.children('table').length, 1);
  assert.equal(wrapper.find('thead th').length, 6);
  assert.equal(wrapper.find('thead th[scope="col"]').length, 6);
  const css = read('editorial.css');
  assert.match(css, /\.article-table-wrap\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /\.article-table-wrap table\s*\{[^}]*min-width:\s*720px/s);
  assert.match(css, /\.article-copy code\s*\{[^}]*overflow-wrap:\s*anywhere/s);
});

test('editorial pages use the current shared stylesheet version', () => {
  const files = ['accuracy.html', 'roadmap.html', ...fs.readdirSync(path.join(root, 'blog')).filter(file => file.endsWith('.html')).map(file => `blog/${file}`)];
  for (const file of files) {
    const $ = cheerio.load(read(file));
    assert.equal($('link[href^="/editorial.min.css"]').attr('href'), '/editorial.min.css?v=6', file);
  }
});

test('methodology preserves diagnostic limitations and correct arithmetic', () => {
  const article = cheerio.load(read('blog/accuracy-methodology.html'))('.article-copy').text();
  for (const value of ['772', '265', '620', '152', '129', '643', '99', '30', '98.71%', '80.31%']) assert.ok(article.includes(value), value);
  assert.equal(((186 + 426) / 620 * 100).toFixed(2), '98.71');
  assert.equal((620 / 772 * 100).toFixed(2), '80.31');
  assert.ok(article.includes('No new campaign was run'));
  assert.ok(article.includes('not a guarantee for future searches'));
  assert.ok(article.includes('definitive held-out estimate'));
  assert.ok(read('social/captions.txt').includes('Only 129 rows were calibration-eligible'));
});

test('index, structured data and sitemap contain exactly the published articles', () => {
  const index = cheerio.load(read('blog/index.html'));
  const files = fs.readdirSync(path.join(root, 'blog')).filter(file => file.endsWith('.html') && file !== 'index.html')
    .map(file => `https://usernameprobe.com/blog/${file.slice(0, -5)}`).sort();
  const listed = index('.post-row').toArray().map(row => `https://usernameprobe.com${index(row).attr('href')}`).sort();
  const structured = JSON.parse(index('script[type="application/ld+json"]').text()).blogPost.map(post => post.url).sort();
  const sitemap = cheerio.load(read('sitemap.xml'), { xmlMode: true });
  const mapped = sitemap('loc').toArray().map(node => sitemap(node).text()).filter(url => url.startsWith('https://usernameprobe.com/blog/') && !url.endsWith('/')).sort();
  assert.equal(files.length, 10);
  assert.deepEqual(listed, files);
  assert.deepEqual(structured, files);
  assert.deepEqual(mapped, files);
  for (const slug of [...Object.keys(redirects), 'honest-by-default']) {
    assert.ok(!fs.existsSync(path.join(root, 'blog', `${slug}.html`)));
    assert.ok(!listed.includes(`https://usernameprobe.com/blog/${slug}`));
  }
  assert.doesNotMatch(read('blog/index.html') + read('sitemap.xml'), /honest.by.default/i);
});

test('new articles have organisation authors and roadmap contains dated scope', () => {
  for (const slug of newSlugs) {
    const $ = cheerio.load(read(`blog/${slug}.html`));
    const structured = JSON.parse($('script[type="application/ld+json"]').text());
    assert.deepEqual([structured.author['@type'], structured.author.name], ['Organization', 'PROBE']);
    assert.equal($('meta[name="author"], [rel="author"], .byline').length, 0);
    assert.equal(structured.headline, $('h1').text());
    assert.equal(structured.datePublished, '2026-12-18');
  }
  const roadmap = cheerio.load(read('roadmap.html'))('main').text();
  for (const value of ['18 December 2026', '425', '382', '43', '424', '50', 'Not planned', 'face identification', 'infostealer', 'considered last']) assert.ok(roadmap.includes(value), value);
  assert.doesNotMatch(read('roadmap.html'), /paid|purchase|refund|webhook|internal note/i);
});

test('new clean routes, legacy redirects and PNGs are delivered by the local server', async t => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, env: { ...process.env, PORT: '0', RENDER: '' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  let output = '';
  const origin = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Preview failed to start: ${output}`)), 120000);
    const fail = error => { clearTimeout(timeout); reject(error); };
    child.once('error', fail);
    child.once('exit', code => fail(new Error(`Preview exited ${code}: ${output}`)));
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/localhost:(\d+)/);
      if (match) { clearTimeout(timeout); resolve(`http://127.0.0.1:${match[1]}`); }
    });
  });
  for (const slug of slugs) {
    for (const method of ['GET', 'HEAD']) {
      const page = await fetch(`${origin}/blog/${slug}`, { method });
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type'), /^text\/html/);
      assert.match(page.headers.get('cache-control'), /no-store/);
      if (method === 'GET') assert.ok((await page.text()).includes(`https://usernameprobe.com/blog/${slug}`));
      const legacy = await fetch(`${origin}/blog/${slug}.html`, { method, redirect: 'manual' });
      assert.equal(legacy.status, 301);
      assert.equal(legacy.headers.get('location'), `/blog/${slug}`);
    }
    for (const [slug, title] of [['giving-up-your-privacy', 'Giving up your privacy'], ['accuracy-methodology', 'Accuracy methodology']]) {
      for (const method of ['GET', 'HEAD']) {
        const page = await fetch(`${origin}/blog/${slug}`, { method });
        assert.equal(page.status, 200);
        if (method === 'GET') assert.ok((await page.text()).includes(`<h1 class="editorial-title article-title">${title}</h1>`));
      }
    }
    for (const [slug, target] of Object.entries(redirects)) {
      for (const suffix of ['', '.html']) for (const method of ['GET', 'HEAD']) {
        const response = await fetch(`${origin}/blog/${slug}${suffix}?test=1`, { method, redirect: 'manual' });
        assert.equal(response.status, 301);
        assert.equal(response.headers.get('location'), `${target}?test=1`);
      }
    }
    for (const suffix of ['', '.html']) for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`${origin}/blog/honest-by-default${suffix}`, { method, redirect: 'manual' });
      assert.equal(response.status, 404);
    }
  }
  for (const slug of ['probe-roadmap', ...slugs]) {
    const image = await fetch(`${origin}/social/${slug}.png?v=3`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.ok((await image.arrayBuffer()).byteLength > 1000);
  }
  const version = await fetch(`${origin}/version.json`);
  assert.equal(version.status, 200);
  assert.match(version.headers.get('cache-control'), /no-store/);
  const identity = await version.json();
  assert.match(identity.catalogSha256, /^[0-9a-f]{64}$/);
  assert.equal(identity.catalogueHash, require('../lib/config').LAB_RUNTIME_FINGERPRINT.catalogueHash);
  assert.match(identity.engineCatalogSha256, /^[0-9a-f]{64}$/);
  assert.match(identity.metadataHintsSha256, /^[0-9a-f]{64}$/);
  assert.equal(identity.classifierVersion, '1.0.0');
  assert.equal(identity.evidenceSchemaVersion, 2);
  for (const method of ['GET', 'HEAD']) {
    // Draft pending operator confirmation: not servable.
    const draft = await fetch(`${origin}/accuracy`, { method });
    assert.equal(draft.status, 404);
    const draftFile = await fetch(`${origin}/accuracy.html`, { method });
    assert.equal(draftFile.status, 404);
  }
  assert.equal(identity.sources.active, JSON.parse(read('sites.json')).filter(site => !site.defunct).length);
  assert.equal(identity.node, process.version);
  const generator = await fetch(`${origin}/social/render-cards.js`);
  assert.equal(generator.status, 404);
});
