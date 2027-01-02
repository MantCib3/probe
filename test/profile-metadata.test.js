'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const metadata = require('../profile-metadata');
const { probeWithDeadline } = require('../server');
const { PROBE_DEADLINE_MS } = require('../lib/config');
const { setTestHostAllowlist } = require('../lib/net-guard');
// Fixtures serve on 127.0.0.1; the engine's SSRF guard refuses private
// hosts unless a test allowlists them (see lib/net-guard.js).
setTestHostAllowlist(['127.0.0.1']);

const SITE = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
const ogPage = tags => `<html><head><title>alice</title>${tags}</head><body>alice</body></html>`;

function withHints(t, sites) {
  metadata.setHints({ sites });
  t.after(() => metadata.setHints(JSON.parse(require('node:fs').readFileSync(require.resolve('../metadata-hints.json'), 'utf8'))));
}

test('unhinted generic metadata requires a page identity', t => {
  withHints(t, {});
  assert.equal(metadata.extractProfile(SITE, 'alice', ogPage('<meta property="og:title" content="Alice Smith">'), 'text/html', SITE.url), null);
});

test('unhinted OG and Twitter fields carry provenance and reject conflicting identities', t => {
  withHints(t, {});
  const { withProfile } = require('../lib/probe-engine');
  const result = { status: 'found', statusCode: 200, url: 'https://example.com/u/alice' };
  const page = `<head><meta property="profile:username" content="Alice">
    <meta property="og:title" content="Alice Smith - Example">
    <meta name="twitter:description" content="Painter">
    <meta name="twitter:image" content="https://cdn.example.com/alice.jpg"></head>`;
  const found = withProfile(result, SITE, 'alice', page, 'text/html', result.url);
  assert.deepEqual(found.profile, { picture: 'https://cdn.example.com/alice.jpg', name: 'Alice Smith', bio: 'Painter' });
  assert.deepEqual(found.profileProvenance, {
    picture: { kind: 'extracted', schema: 'twitter_card' },
    name: { kind: 'extracted', schema: 'open_graph' },
    bio: { kind: 'extracted', schema: 'twitter_card' },
  });
  const conflict = page.replace('</head>', '<meta property="profile:username" content="bob"></head>');
  assert.equal(withProfile(result, SITE, 'alice', conflict, 'text/html', result.url).profile, undefined);
  assert.equal(withProfile({ ...result, status: 'not_found' }, SITE, 'alice', page, 'text/html', result.url).profile, undefined);
  const wall = page.replace('Alice Smith - Example', 'Sign in');
  assert.equal(withProfile(result, SITE, 'alice', wall, 'text/html', result.url).profile, undefined);
  const unsafe = page.replace('https://cdn.example.com/alice.jpg', 'http://127.0.0.1/image.jpg');
  assert.equal(withProfile(result, SITE, 'alice', unsafe, 'text/html', result.url).profile.picture, undefined);
});

test('canonical identity requires the fetched profile URL and an exact username', t => {
  withHints(t, {});
  const page = '<link rel="canonical" href="https://example.com/u/alice"><meta property="og:title" content="Alice Smith">';
  assert.deepEqual(metadata.extractProfile(SITE, 'alice', page, 'text/html', 'https://example.com/u/alice'), { name: 'Alice Smith' });
  assert.equal(metadata.extractProfile(SITE, 'alice', page, 'text/html', 'https://example.com/search'), null);
  assert.equal(metadata.extractProfile(SITE, 'ali', page, 'text/html', 'https://example.com/u/ali'), null);
});

test('identity-bound rel=me and sameAs add up to twelve links without admitting other people', t => {
  withHints(t, { Example: { fields: { name: [{ schema: 'open_graph' }] } } });
  const links = Array.from({ length: 11 }, (_, i) => `<a itemprop="sameAs" rel="me" href="https://host${i}.test/alice">link</a>`).join('');
  const ld = `<script type="application/ld+json">${JSON.stringify([
    { '@type': 'Person', alternateName: 'alice', sameAs: ['https://last.test/alice', 'https://extra.test/alice'] },
    { '@type': 'Person', alternateName: 'bob', sameAs: ['https://wrong.test/bob'] },
    { '@type': 'Person', alternateName: 'bob', url: 'https://example.com/u/alice', sameAs: ['https://wrong.test/conflict'] },
  ])}</script>`;
  const page = `<meta property="profile:username" content="alice"><meta property="og:title" content="Alice Smith">
    <div itemscope itemtype="https://schema.org/Person"><meta itemprop="alternateName" content="alice">${links}</div>${ld}`;
  const details = metadata.extractProfileDetails(SITE, 'alice', page, 'text/html', 'https://example.com/u/alice');
  assert.equal(details.profile.links.length, 12);
  assert.equal(details.profile.links[11], 'https://last.test/alice');
  assert.deepEqual(details.provenance.links, { kind: 'extracted', schema: 'rel_me_same_as' });
  assert.equal(metadata.extractProfile(SITE, 'bob', page, 'text/html', 'https://example.com/u/bob').links, undefined);
});

test('reviewed fields retain staging provenance when identity-bound links are added', t => {
  withHints(t, { Example: { fields: { name: [{ schema: 'open_graph' }] } } });
  const page = `<meta property="profile:username" content="alice">
    <meta property="og:title" content="Alice Smith">
    <div itemscope itemtype="https://schema.org/Person"><meta itemprop="alternateName" content="alice">
      <a itemprop="sameAs" rel="me" href="https://elsewhere.test/alice"></a></div>`;
  const url = 'https://example.com/u/alice';
  assert.deepEqual(metadata.extractProfileWithProvenance(SITE, 'alice', page, 'text/html', url), {
    profile: { name: 'Alice Smith' },
    fields: { name: { schema: 'open_graph', epistemicState: 'extracted' } },
  });
  assert.deepEqual(metadata.extractProfileDetails(SITE, 'alice', page, 'text/html', url), {
    profile: { name: 'Alice Smith', links: ['https://elsewhere.test/alice'] },
    provenance: { links: { kind: 'extracted', schema: 'rel_me_same_as' } },
  });
});

test('generic rel=me links belong to an explicitly matched Person, not the page footer', t => {
  withHints(t, {});
  const page = `<meta property="profile:username" content="alice">
    <meta property="og:title" content="Alice Smith">
    <link rel="me" href="https://head.test/unrelated">
    <footer><a rel="me" href="https://footer.test/owner"></a>
      <div itemscope itemtype="https://schema.org/Person">
        <meta itemprop="alternateName" content="bob"><a itemprop="sameAs" rel="me" href="https://bob.test/"></a>
      </div>
    </footer>
    <div itemscope itemtype="https://schema.org/Person">
      <meta itemprop="alternateName" content="@Alice">
      <link itemprop="url" href="https://example.com/u/alice">
      <a itemprop="sameAs" rel="me" href="https://alice.test/"></a>
      <a itemprop="sameAs" rel="me" href="http://127.0.0.1/private"></a>
      <footer><a rel="me" href="https://nested-footer.test/"></a></footer>
      <div itemscope itemtype="https://schema.org/Person">
        <meta itemprop="alternateName" content="bob"><a itemprop="sameAs" rel="me" href="https://nested.test/"></a>
      </div>
    </div>
    <div itemscope itemtype="https://schema.org/Person">
      <meta itemprop="alternateName" content="alice">
      <link itemprop="url" href="https://example.com/u/bob">
      <a itemprop="sameAs" rel="me" href="https://conflict.test/"></a>
    </div>`;
  const details = metadata.extractProfileDetails(SITE, 'alice', page, 'text/html', 'https://example.com/u/alice');
  assert.deepEqual(details.profile.links, ['https://alice.test/']);
  assert.deepEqual(details.provenance.links, { kind: 'extracted', schema: 'rel_me_same_as' });
});

test('generic rel=me accepts a subject identified by profile URL and rejects unbound links', t => {
  withHints(t, {});
  const head = '<meta property="profile:username" content="alice">';
  const footer = '<footer><a rel="me" href="https://footer.test/"></a></footer>';
  assert.equal(metadata.extractProfile(SITE, 'alice', head + footer, 'text/html', 'https://example.com/u/alice'), null);
  const subject = `<div itemscope itemtype="http://schema.org/Person">
    <link itemprop="url" href="/u/alice"><a itemprop="sameAs" rel="me" href="https://alice.test/"></a></div>`;
  assert.deepEqual(metadata.extractProfile(SITE, 'alice', head + subject + footer, 'text/html', 'https://example.com/u/alice'),
    { links: ['https://alice.test/'] });
});

test('real found probe delivers extracted profile and reusable capture without changing verdict', async t => {
  withHints(t, {});
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<head><title>Alice Smith</title><meta property="profile:username" content="alice"><meta property="og:title" content="Alice Smith"></head>');
  });
  const site = { name: 'Local', category: 'test', url: `http://127.0.0.1:${port}/u/{}` };
  const result = await probeWithDeadline(site, 'alice', PROBE_DEADLINE_MS).promise;
  assert.equal(result.status, 'found');
  assert.equal(result.profile.name, 'Alice Smith');
  assert.equal(result.profileProvenance.name.schema, 'open_graph');
  assert.equal(result.captureMetadata.title, 'Alice Smith');
  assert.equal(result.captureMetadata.url, site.url.replace('{}', 'alice'));
});

test('bio and reviewed link extraction remain bounded at the expanded limits', t => {
  withHints(t, { Example: { fields: { bio: [{ schema: 'meta' }], links: [{ schema: 'link_rel' }] } } });
  const links = Array.from({ length: 14 }, (_, i) => `<a rel="me" href="https://host${i}.test/alice"></a>`).join('');
  const page = `<meta name="description" content="${'x'.repeat(1200)}">${links}`;
  const profile = metadata.extractProfile(SITE, 'alice', page, 'text/html', 'https://example.com/u/alice');
  assert.equal(profile.bio.length, 1000);
  assert.equal(profile.links.length, 12);
});

test('scan HTML capture is reusable only for the actual found profile URL', t => {
  withHints(t, { Example: { fields: { bio: [{ schema: 'meta' }] } } });
  const { withProfile } = require('../lib/probe-engine');
  const url = 'https://example.com/u/alice';
  const result = { status: 'found', statusCode: 200, url, displayName: 'Alice Smith' };
  const html = `<title>Alice Smith</title><meta name="description" content="${'x'.repeat(1500)}">`;
  const found = withProfile(result, SITE, 'alice', html, 'text/html; charset=utf-8', url);
  assert.equal(found.profile.name, 'Alice Smith');
  assert.equal(found.profileProvenance.name.schema, 'html_title');
  assert.equal(found.captureMetadata.description.length, 1000);
  assert.equal(found.captureMetadata.url, url);
  assert.equal(withProfile(result, SITE, 'alice', html, 'text/html', 'https://example.com/api/alice').captureMetadata, undefined);
  assert.equal(withProfile(result, SITE, 'alice', html, 'application/json', url).captureMetadata, undefined);
  assert.equal(withProfile({ ...result, status: 'unknown' }, SITE, 'alice', html, 'text/html', url).captureMetadata, undefined);
  assert.equal(withProfile(result, SITE, 'alice', '<html>empty</html>', 'text/html', url).captureMetadata, undefined);
});

test('Discourse class requires a matching identity and extracts only explicit safe fields', t => {
  withHints(t, { Example: { fields: {}, followUp: { url: 'https://example.com/u/{}', fields: { picture: [{ schema: 'open_graph' }] } } } });
  const site = { ...SITE, apiUrl: 'https://example.com/u/{}.json' };
  const body = JSON.stringify({ user: { username: 'alice', name: 'Alice Smith',
    avatar_template: '/letter_avatar/alice/{size}/1.png', bio_excerpt: 'Writer', bio_raw: 'Other bio',
    location: 'London', website: 'https://personal.example/', created_at: '2020-01-01T00:00:00Z', id: 17,
    last_seen_at: '2021-02-02T00:00:00Z', last_posted_at: '2021-02-03T00:00:00Z', trust_level: 2,
    badge_count: 0, groups: [{ name: 'mem\u0085bers' }, 'members', 'artists'],
    primary_group_name: 'artists', profile_view_count: 42, time_read: 120,
    pronouns: 'she/her', timezone: 'Europe/London', admin: true, moderator: false,
    title: 'Administrator', email: 'alice@example.com' } });
  const result = metadata.extractProfileWithProvenance(site, 'alice', body, 'application/json', 'https://example.com/u/alice.json');
  assert.equal(Object.keys(result.profile).length, 19);
  assert.equal(result.profile.picture, 'https://example.com/letter_avatar/alice/240/1.png');
  assert.equal(result.profile.name, 'Alice Smith');
  assert.equal(result.profile.bio, 'Writer');
  assert.deepEqual(result.profile.groups, ['members', 'artists']);
  assert.equal(result.profile.isAdmin, true);
  assert.equal(result.profile.isModerator, false);
  assert.equal(result.profile.title, 'Administrator');
  assert.deepEqual(metadata.readPlan(site), { maxBytes: 524288, headOnly: false });
  assert.equal(metadata.followUpPlan(site, 'alice', result.profile), null);
  for (const [field, meta] of Object.entries(result.fields)) {
    assert.deepEqual(meta, { schema: 'account_json', epistemicState: 'observed', endpoint: 'discourse:/u/{}.json',
      ...(field === 'accountId' ? { fieldPath: 'user.id', namespace: 'example.com', stability: 'unverified' } : {}) });
  }
  assert.equal(metadata.extractProfile(site, 'bob', body, 'application/json', site.url), null);
  assert.equal(metadata.extractProfile(SITE, 'alice', body, 'application/json', SITE.url), null);
});

test('template, brand suffix, placeholders and entities are cleaned', t => {
  withHints(t, {
    Example: {
      fields: {
        name: [{ schema: 'open_graph', prefix: '', suffix: ' on Example ({u})' }],
        bio: [{ schema: 'meta' }],
      },
    },
  });
  const page = ogPage('<meta property="og:title" content="Alice Smith on Example (alice)"><meta name="description" content="I like &amp;#x2F; tea">');
  assert.deepEqual(metadata.extractProfile(SITE, 'alice', page, 'text/html', 'https://example.com/u/alice'), {
    name: 'Alice Smith',
    bio: 'I like / tea',
  });

  withHints(t, { Example: { fields: { name: [{ schema: 'open_graph' }] } } });
  const branded = ogPage('<meta property="og:title" content="Alice Smith - Example">');
  assert.deepEqual(metadata.extractProfile(SITE, 'alice', branded, 'text/html', SITE.url), { name: 'Alice Smith' });
  for (const junk of ['Private', 'alice', 'Example']) {
    const page2 = ogPage(`<meta property="og:title" content="${junk}">`);
    assert.equal(metadata.extractProfile(SITE, 'alice', page2, 'text/html', SITE.url), null, junk);
  }
});

test('Carbonmade uses reviewed personal page-title metadata', t => {
  const hints = JSON.parse(require('node:fs').readFileSync(require.resolve('../metadata-hints.json'), 'utf8'));
  withHints(t, hints.sites);
  const site = { name: 'Carbonmade', category: 'art', url: 'https://carbonmade.com/{}' };
  const page = '<html><head><title>Dan Reeves /// Graphic Designer</title></head><body>danreeves</body></html>';
  assert.deepEqual(metadata.extractProfile(site, 'danreeves', page, 'text/html', 'https://carbonmade.com/danreeves'), {
    name: 'Dan Reeves /// Graphic Designer',
  });
});

test('template mismatch drops the value instead of guessing', t => {
  withHints(t, { Example: { fields: { name: [{ schema: 'open_graph', prefix: 'Profile of ', suffix: '' }] } } });
  const page = ogPage('<meta property="og:title" content="Sign up to see more">');
  assert.equal(metadata.extractProfile(SITE, 'alice', page, 'text/html', SITE.url), null);
});

test('pictures must be https, non-default and not rejected', t => {
  withHints(t, {
    Example: {
      fields: { picture: [{ schema: 'open_graph' }] },
      rejectValues: { picture: ['https://cdn.example.com/a/generic.png'] },
    },
  });
  const pic = url => metadata.extractProfile(SITE, 'alice', ogPage(`<meta property="og:image" content="${url}">`), 'text/html', SITE.url);
  assert.deepEqual(pic('/avatars/alice.jpg'), { picture: 'https://example.com/avatars/alice.jpg' });
  assert.deepEqual(pic('http://cdn.example.com/alice.jpg'), { picture: 'https://cdn.example.com/alice.jpg' });
  assert.equal(pic('https://cdn.example.com/static/default-avatar.png'), null);
  assert.equal(pic('https://cdn.example.com/a/generic.png'), null);
  assert.equal(pic('javascript:alert(1)'), null);
  assert.equal(pic('data:image/png;base64,AAAA'), null);
});

test('broken, unsafe or default avatar markup drops only the picture', t => {
  withHints(t, { Example: { fields: { name: [{ schema: 'open_graph' }], picture: [{ schema: 'open_graph' }] } } });
  for (const tag of [
    '<meta property="og:image" content="https://cdn.example.com/alice.jpg',
    '<meta property="og:image" content>',
    '<meta property="og:image" content="https://[broken/alice.jpg">',
    '<meta property="og:image" content="javascript:alert(1)">',
    '<meta property="og:image" content="https://cdn.example.com/default-avatar.png">',
    '<img src="https://cdn.example.com/alice.jpg" <img src=',
  ]) {
    const page = `<meta property="og:title" content="Alice Smith">${tag}`;
    assert.deepEqual(metadata.extractProfile(SITE, 'alice', page, 'text/html', SITE.url),
      { name: 'Alice Smith' }, tag);
  }
});

test('rejected control values, numeric and username bios are dropped', t => {
  withHints(t, { Example: { fields: { bio: [{ schema: 'meta' }] }, rejectValues: { bio: ['Join Example today'] } } });
  const bio = text => metadata.extractProfile(SITE, 'alice', ogPage(`<meta name="description" content="${text}">`), 'text/html', SITE.url);
  assert.equal(bio('Join Example today'), null);
  assert.equal(bio('304'), null);
  assert.equal(bio('@alice'), null);
  assert.deepEqual(bio('Painter & potter'), { bio: 'Painter & potter' });
});

test('follow-up plans only cover missing fields and only over https', t => {
  withHints(t, {
    Example: {
      fields: { name: [{ schema: 'json_api' }] },
      followUp: { url: 'https://example.com/u/{}', fields: { picture: [{ schema: 'open_graph' }], bio: [{ schema: 'open_graph' }] }, headOnly: true, maxBytes: 999999999 },
    },
  });
  const plan = metadata.followUpPlan(SITE, 'al ice', { name: 'Alice' });
  assert.deepEqual(plan, { url: 'https://example.com/u/al%20ice', maxBytes: metadata.MAX_EXTENDED_BYTES, headOnly: true });
  assert.equal(metadata.followUpPlan(SITE, 'alice', { picture: 'https://x/a.jpg', bio: 'Hi' }), null);

  withHints(t, { Example: { fields: {}, followUp: { url: 'http://example.com/u/{}', fields: { bio: [{ schema: 'meta' }] } } } });
  assert.equal(metadata.followUpPlan(SITE, 'alice', null), null);
});

test('follow-up pages fill gaps but never override or speak for other users', t => {
  withHints(t, {
    Example: {
      fields: { name: [{ schema: 'json_api' }] },
      followUp: { url: 'https://example.com/u/{}', fields: { name: [{ schema: 'open_graph' }], picture: [{ schema: 'open_graph' }] }, rejectValues: { picture: ['https://example.com/img/generic.jpg'] } },
    },
  });
  const page = ogPage('<meta property="og:title" content="Someone Else"><meta property="og:image" content="https://cdn.example.com/alice.jpg">');
  assert.deepEqual(
    metadata.mergeFollowUp(SITE, 'alice', { name: 'Alice Smith' }, page, 'text/html', 'https://example.com/u/alice'),
    { picture: 'https://cdn.example.com/alice.jpg', name: 'Alice Smith' },
  );
  const loginWall = '<html><head><meta property="og:title" content="Log in"><meta property="og:image" content="https://cdn.example.com/brand.jpg"></head></html>';
  assert.deepEqual(metadata.mergeFollowUp(SITE, 'alice', { name: 'Alice Smith' }, loginWall, 'text/html', SITE.url), { name: 'Alice Smith' });
  assert.equal(metadata.mergeFollowUp(SITE, 'alice', null, loginWall, 'text/html', SITE.url), null);
  const generic = ogPage('<meta property="og:image" content="https://example.com/img/generic.jpg">');
  assert.equal(metadata.mergeFollowUp(SITE, 'alice', null, generic, 'text/html', SITE.url), null);
});

test('Roblox follow-up metadata is bound to the exact requested profile identity', t => {
  const hints = JSON.parse(require('node:fs').readFileSync(require.resolve('../metadata-hints.json'), 'utf8'));
  withHints(t, hints.sites);
  const site = { name: 'Roblox', category: 'gaming', url: 'https://www.roblox.com/user.aspx?username={}' };
  const page = id => `<meta property="og:title" content="Alice Wonder's Profile">
    <meta property="og:image" content="https://tr.rbxcdn.com/avatar.jpg">
    <meta property="og:description" content="on Roblox and explore together! Player bio">
    <meta property="og:url" content="https://www.roblox.com/users/${id}/profile">`;
  assert.deepEqual(metadata.mergeFollowUp(site, 'alice', null, page('123'), 'text/html',
    'https://www.roblox.com/user.aspx?username=alice'), {
    picture: 'https://tr.rbxcdn.com/avatar.jpg',
    bio: 'Player bio',
    accountId: '123',
  });
  assert.equal(metadata.mergeFollowUp(site, 'alice', null, page('123'), 'text/html',
    'https://www.roblox.com/user.aspx?username=bob'), null);
  assert.equal(metadata.mergeFollowUp(site, 'alice', null, page('123'), 'text/html',
    'https://www.roblox.com/users/123/profile'), null, 'canonical URL alone does not bind the handle');
  assert.deepEqual(metadata.mergeFollowUp(site, 'alice', null, page('123'), 'text/html',
    'https://www.roblox.com/users/123/profile', 'https://www.roblox.com/user.aspx?username=alice'), {
    picture: 'https://tr.rbxcdn.com/avatar.jpg',
    bio: 'Player bio',
    accountId: '123',
  });
  assert.equal(metadata.mergeFollowUp(site, 'alice', null, page('123'), 'text/html',
    'https://www.roblox.com/users/456/profile', 'https://www.roblox.com/user.aspx?username=alice'), null);
  assert.equal(metadata.mergeFollowUp(site, 'alice', null, page('123'), 'text/html',
    'https://www.roblox.com/users/123/profile', 'https://www.roblox.com/user.aspx?username=bob'), null);
  assert.equal(metadata.mergeFollowUp(site, 'alice', null, page('not-an-id'), 'text/html',
    'https://www.roblox.com/user.aspx?username=alice'), null);
});

test('follow-up byte limits count UTF-8 bytes and head-only capture stops across chunks', async t => {
  const https = require('node:https');
  const { fetchFollowUpPage } = require('../lib/probe-engine');
  const originalRequest = https.request;
  t.after(() => { https.request = originalRequest; });

  const run = async (plan, chunks) => {
    https.request = (_options, onResponse) => {
      const request = new (require('node:events').EventEmitter)();
      request.end = () => {
        const response = new (require('node:events').EventEmitter)();
        response.statusCode = 200;
        response.headers = { 'content-type': 'text/html' };
        response.destroy = () => response.emit('close');
        onResponse(response);
        for (const chunk of chunks) {
          if (response.destroyed) break;
          response.emit('data', Buffer.from(chunk));
        }
        if (!response.destroyed) response.emit('close');
      };
      request.destroy = () => {};
      return request;
    };
    return fetchFollowUpPage({ engineId: null }, { url: 'https://example.com/profile', ...plan }, null);
  };

  const capped = await run({ maxBytes: 4, headOnly: false }, ['ééé']);
  assert.equal(capped.body, 'éé');
  const head = await run({ maxBytes: 100, headOnly: true }, [
    '<html><head><title>Alice</title></he',
    'ad><body>must not be captured</body></html>',
  ]);
  assert.equal(head.body, '<html><head><title>Alice</title></head>');
});

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}

test('a found result keeps reading past 32 KB to reach profile tags', async t => {
  const filler = `<meta name="filler" content="${'x'.repeat(40000)}">`;
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(ogPage(`${filler}<meta property="og:title" content="Alice Smith"><meta property="og:image" content="https://cdn.example.com/alice.jpg">`));
  });
  const site = { name: 'Local', category: 'test', url: `http://127.0.0.1:${port}/u/{}` };
  withHints(t, { Local: { fields: { name: [{ schema: 'open_graph' }], picture: [{ schema: 'open_graph' }] }, headOnly: true, maxBytes: 131072 } });

  const result = await probeWithDeadline(site, 'alice', PROBE_DEADLINE_MS).promise;
  assert.equal(result.status, 'found');
  assert.deepEqual(result.profile, { picture: 'https://cdn.example.com/alice.jpg', name: 'Alice Smith' });
});

test('unhinted Discourse keeps reading its JSON beyond 32 KiB on a found result', async t => {
  const body = JSON.stringify({ filler: 'x'.repeat(40000), user: { username: 'alice', name: 'Alice Smith', trust_level: 2 } });
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });
  const site = { name: 'Local', category: 'test', url: `http://127.0.0.1:${port}/u/{}`,
    apiUrl: `http://127.0.0.1:${port}/u/{}.json` };
  withHints(t, {});
  const result = await probeWithDeadline(site, 'alice', PROBE_DEADLINE_MS).promise;
  assert.equal(result.status, 'found');
  assert.equal(result.profile.name, 'Alice Smith');
  assert.equal(result.profile.trustLevel, 2);
});

test('a not-found result never reads past the classification window or gets a profile', async t => {
  let written = 0;
  const port = await serve(t, (req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.write(`<html><head><meta property="og:title" content="Alice Smith"></head><body>`);
    const chunk = 'y'.repeat(16384);
    const timer = setInterval(() => { written += chunk.length; res.write(chunk); }, 5);
    res.on('close', () => clearInterval(timer));
  });
  const site = { name: 'Local', category: 'test', url: `http://127.0.0.1:${port}/u/{}` };
  withHints(t, { Local: { fields: { name: [{ schema: 'open_graph' }] }, maxBytes: 524288 } });

  const result = await probeWithDeadline(site, 'alice', PROBE_DEADLINE_MS).promise;
  assert.equal(result.status, 'not_found');
  assert.equal(result.profile, undefined);
  assert.ok(written < 400000, `upstream wrote ${written} bytes before the probe closed`);
});

test('a found API check keeps its verdict when the follow-up cannot be used', async t => {
  let followUps = 0;
  const port = await serve(t, (req, res) => {
    if (req.url.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ username: 'alice', name: 'Alice Smith' }));
    }
    followUps++;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(ogPage('<meta property="og:image" content="https://cdn.example.com/alice.jpg">'));
  });
  const site = { name: 'Local', category: 'test', url: `http://127.0.0.1:${port}/u/{}`, apiUrl: `http://127.0.0.1:${port}/api/{}`, checkMethod: 'status_code' };
  withHints(t, {
    Local: {
      fields: { name: [{ schema: 'json_api' }] },
      followUp: { url: `http://127.0.0.1:${port}/u/{}`, fields: { picture: [{ schema: 'open_graph' }] } },
    },
  });

  const result = await probeWithDeadline(site, 'alice', PROBE_DEADLINE_MS).promise;
  assert.equal(result.status, 'found');
  assert.deepEqual(result.profile, { name: 'Alice Smith' });
  assert.equal(followUps, 0, 'plain-http follow-up must be refused');
});
