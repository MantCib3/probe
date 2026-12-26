'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const zlib = require('node:zlib');
const { setLookupOverride } = require('../lib/net-guard');
const { perceptualHash, hashDistance, fetchAvatarHash, hashAvatars, isDefaultAvatarHash, MAX_BYTES } = require('../lib/avatar-hash');

// Independently seeded, smooth synthetic scenes; no real avatars are used.
function scene(seed, size, crop = 1) {
  let state = seed;
  const random = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
  const blobs = Array.from({ length: 14 }, () => ({
    x: random(), y: random(), radius: 0.07 + random() * 0.3,
    r: random() * 255, g: random() * 255, b: random() * 255,
  }));
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const sx = 0.5 + ((x + 0.5) / size - 0.5) * crop;
    const sy = 0.5 + ((y + 0.5) / size - 0.5) * crop;
    let r = 30, g = 30, b = 30, weight = 1;
    for (const blob of blobs) {
      const w = 3 * Math.exp(-((sx - blob.x) ** 2 + (sy - blob.y) ** 2) / (2 * blob.radius ** 2));
      r += blob.r * w; g += blob.g * w; b += blob.b * w; weight += w;
    }
    const i = (y * size + x) * 4;
    data[i] = Math.round(r / weight); data[i + 1] = Math.round(g / weight);
    data[i + 2] = Math.round(b / weight); data[i + 3] = 255;
  }
  return { data, width: size, height: size };
}
const hash = image => perceptualHash(image.data, image.width, image.height);

function resize(image, size) {
  const data = Buffer.alloc(size * size * 4);
  const scale = image.width / size;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const top = y * scale, bottom = (y + 1) * scale, left = x * scale, right = (x + 1) * scale;
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let py = Math.floor(top); py < Math.ceil(bottom); py++) {
        for (let px = Math.floor(left); px < Math.ceil(right); px++) {
          const weight = (Math.min(bottom, py + 1) - Math.max(top, py)) *
            (Math.min(right, px + 1) - Math.max(left, px));
          sum += image.data[(py * image.width + px) * 4 + c] * weight;
        }
      }
      data[(y * size + x) * 4 + c] = Math.round(sum / (scale * scale));
    }
  }
  return { data, width: size, height: size };
}

function centreCrop(image, inset) {
  const size = image.width - 2 * inset;
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    image.data.copy(data, y * size * 4, ((y + inset) * image.width + inset) * 4,
      ((y + inset) * image.width + inset + size) * 4);
  }
  return { data, width: size, height: size };
}

function placeholder(size = 64) {
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (x + 0.5) / size - 0.5, dy = (y + 0.5) / size - 0.5;
    const head = dx ** 2 + (dy + 0.17) ** 2 < 0.13 ** 2;
    const shoulders = (dx / 0.3) ** 2 + ((dy - 0.35) / 0.28) ** 2 < 1;
    const value = Math.round((head || shoulders ? 92 : 206) + 18 * dy + 8 * dx);
    const i = (y * size + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = value; data[i + 3] = 255;
  }
  return { data, width: size, height: size };
}

function flat(glyph = false) {
  const image = { data: Buffer.alloc(32 * 32 * 4), width: 32, height: 32 };
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const value = glyph && x >= 14 && x < 18 && y >= 8 && y < 24 ? 30 : 220;
    const i = (y * 32 + x) * 4;
    image.data[i] = image.data[i + 1] = image.data[i + 2] = value;
    image.data[i + 3] = 255;
  }
  return image;
}

function mockUpstream(t, pages) {
  const requests = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    requests.push(url);
    assert.equal(options.lookup, require('../lib/net-guard').publicLookup);
    assert.equal(options.agent, false);
    assert.deepEqual(options.headers, { Accept: 'image/png, image/jpeg' });
    const request = new EventEmitter();
    request.destroy = () => {};
    options.lookup(new URL(url).hostname, {}, error => {
      if (error) return process.nextTick(() => request.emit('error', error));
      const page = pages[url];
      if (!page) return process.nextTick(() => request.emit('error', new Error('unexpected request')));
      const response = new EventEmitter();
      response.statusCode = page.status || 200;
      response.headers = page.headers || { 'content-type': 'image/png' };
      response.destroy = () => {};
      process.nextTick(() => {
        callback(response);
        if (page.body) response.emit('data', page.body);
        response.emit('end');
      });
    });
    return request;
  });
  setLookupOverride(async host => [{ address: host === 'private.example' ? '127.0.0.1' : '8.8.8.8', family: 4 }]);
  t.after(() => setLookupOverride(null));
  return requests;
}

test('fixture gate: image transformations and distinct scenes', t => {
  const original = scene(1, 240);
  const png = PNG.sync.read(PNG.sync.write(original));
  const jpeg90 = jpeg.decode(jpeg.encode(original, 90).data, { useTArray: true });
  const jpeg60 = jpeg.decode(jpeg.encode(jpeg90, 60).data, { useTArray: true });
  const resized96 = resize(png, 96);
  const resized48 = resize(resized96, 48);
  const base = hash(png);
  const same = {
    identical: hashDistance(base, hash(png)),
    resized96: hashDistance(base, hash(resized96)),
    resized48: hashDistance(base, hash(resized48)),
    jpeg90: hashDistance(base, hash(jpeg90)),
    jpeg60: hashDistance(base, hash(jpeg60)),
    crop10: hashDistance(base, hash(centreCrop(png, 12))),
  };
  const distinct = Array.from({ length: 6 }, (_, index) => hash(scene(index + 1, 240)));
  const pairs = [];
  for (let i = 0; i < distinct.length; i++) for (let j = i + 1; j < distinct.length; j++) {
    pairs.push(`${i + 1}-${j + 1}:${hashDistance(distinct[i], distinct[j])}`);
  }
  t.diagnostic(`Same-image distances: ${JSON.stringify(same)}; different-image distances: ${pairs.join(', ')}`);
  assert.equal(same.identical, 0);
  for (const distance of Object.values(same)) assert.ok(distance <= 10, 'same image exceeds threshold');
  for (let i = 0; i < distinct.length; i++) for (let j = i + 1; j < distinct.length; j++) {
    assert.ok(hashDistance(distinct[i], distinct[j]) > 10, 'different images collide at threshold');
  }
});

test('fixture placeholder hashes are suppressed within distance four', async t => {
  const fixture = placeholder();
  const fixtureHash = hash(fixture);
  assert.ok(isDefaultAvatarHash(fixtureHash), `placeholder hash: ${fixtureHash}`);
  const near = (BigInt(`0x${fixtureHash}`) ^ 15n).toString(16).padStart(16, '0');
  assert.equal(hashDistance(fixtureHash, near), 4);
  assert.ok(isDefaultAvatarHash(near));
  mockUpstream(t, {
    'https://image.example/default': { body: PNG.sync.write(fixture) },
    'https://image.example/flat': { body: PNG.sync.write(flat()) },
    'https://image.example/glyph': { body: PNG.sync.write(flat(true)) },
  });
  assert.equal((await fetchAvatarHash('https://image.example/default')).status, 'default_suppressed');
  for (const name of ['flat', 'glyph']) {
    const result = await fetchAvatarHash(`https://image.example/${name}`);
    assert.equal(result.status, 'low_information');
    assert.equal(result.hash, undefined);
    assert.equal(result.width, 32);
  }
});

test('fetching rejects unsafe redirects, private DNS and response violations', async t => {
  const png = PNG.sync.write(scene(1, 96));
  const requests = mockUpstream(t, {
    'https://image.example/private': { status: 302, headers: { location: 'https://127.0.0.1/secret' } },
    'https://image.example/loop': { status: 302, headers: { location: '/loop' } },
    'https://image.example/one': { status: 302, headers: { location: '/two' } },
    'https://image.example/two': { status: 302, headers: { location: '/three' } },
    'https://image.example/three': { status: 302, headers: { location: '/four' } },
    'https://image.example/four': { status: 302, headers: { location: '/five' } },
    'https://image.example/large': { body: Buffer.alloc(MAX_BYTES + 1) },
    'https://image.example/length': { headers: { 'content-type': 'image/png', 'content-length': String(MAX_BYTES + 1) }, body: png },
    'https://image.example/mismatch': { headers: { 'content-type': 'image/jpeg' }, body: png },
    'https://image.example/svg': { headers: { 'content-type': 'image/svg+xml' }, body: Buffer.from('<svg/>') },
    'https://image.example/html': { headers: { 'content-type': 'text/html' }, body: Buffer.from('<html/>') },
    'https://image.example/missing': { status: 404 },
    'https://image.example/good': { body: png },
  });
  for (const [path, reason] of Object.entries({ private: 'unsafe_redirect', loop: 'redirect_loop',
    one: 'redirect_limit', large: 'too_large', length: 'too_large', mismatch: 'content_mismatch', missing: 'http_error' })) {
    const result = await fetchAvatarHash(`https://image.example/${path}`);
    assert.equal(result.status, 'unavailable', path);
    assert.equal(result.reason, reason);
    if (path === 'missing') assert.equal(result.httpStatus, 404);
  }
  assert.equal((await fetchAvatarHash('https://private.example/a')).reason, 'network_error');
  assert.equal((await fetchAvatarHash('http://image.example/good')).reason, 'invalid_url');
  const credentialled = new URL('https://image.example/good#fragment');
  credentialled.username = 'fixture';
  credentialled.password = 'fixture';
  assert.equal((await fetchAvatarHash(credentialled.href)).status, 'ok');
  assert.equal(requests.includes('https://127.0.0.1/secret'), false);
  assert.equal(requests.includes('https://image.example/five'), false);
  assert.equal(requests.includes('https://image.example/good'), true);
  for (const [path, format] of [['svg', 'svg'], ['html', 'other']]) {
    const result = await fetchAvatarHash(`https://image.example/${path}`);
    assert.equal(result.status, 'unsupported_format');
    assert.equal(result.reason, 'unsupported_format');
    assert.equal(result.format, format);
  }
  const sourceUrl = 'https://source.example/user';
  await assert.rejects(hashAvatars(Array(13).fill({ pictureUrl: 'https://image.example/good', sourceUrl })), TypeError);
  await assert.rejects(hashAvatars([{ pictureUrl: 'http://image.example/good', sourceUrl }]), TypeError);
  const result = await hashAvatars(['good', 'missing'].map(path => ({ pictureUrl: `https://image.example/${path}`, sourceUrl })));
  assert.deepEqual(result.map(item => item.status), ['ok', 'unavailable']);
});

test('oversized dimensions and high-expansion PNG are rejected before decoding', async t => {
  const normalPng = PNG.sync.write(flat());
  const oversizedPng = Buffer.from(normalPng);
  oversizedPng.writeUInt32BE(4097, 16);
  const secondHeader = Buffer.from(oversizedPng.subarray(8, 33));
  secondHeader.writeInt32BE(require('pngjs/lib/crc').crc32(secondHeader.subarray(4, 21)), 21);
  const duplicateHeader = Buffer.concat([normalPng.subarray(0, 33), secondHeader, normalPng.subarray(33)]);
  const body = zlib.deflateSync(Buffer.alloc(1024 * 1024));
  const idat = Buffer.alloc(body.length + 12);
  idat.writeUInt32BE(body.length, 0);
  idat.write('IDAT', 4);
  body.copy(idat, 8);
  idat.writeInt32BE(require('pngjs/lib/crc').crc32(idat.subarray(4, -4)), idat.length - 4);
  const header = Buffer.from(normalPng.subarray(0, 33));
  header[28] = 1; // Adam7: pngjs otherwise uses an unbounded inflate.
  header.writeInt32BE(require('pngjs/lib/crc').crc32(header.subarray(12, 29)), 29);
  const inflatedPng = Buffer.concat([header, idat, normalPng.subarray(normalPng.length - 12)]);
  const oversizedJpeg = Buffer.from(jpeg.encode(scene(1, 48), 90).data);
  let marker = 2;
  while (marker < oversizedJpeg.length - 9) {
    if (oversizedJpeg[marker] !== 0xff) throw new Error('Bad JPEG fixture');
    const type = oversizedJpeg[marker + 1], size = oversizedJpeg.readUInt16BE(marker + 2);
    if (type === 0xc0) { oversizedJpeg.writeUInt16BE(4097, marker + 7); break; }
    marker += size + 2;
  }
  assert.ok(marker < oversizedJpeg.length - 9);
  mockUpstream(t, {
    'https://image.example/huge-png': { body: oversizedPng },
    'https://image.example/duplicate-header': { body: duplicateHeader },
    'https://image.example/inflate': { body: inflatedPng },
    'https://image.example/huge-jpeg': { headers: { 'content-type': 'image/jpeg' }, body: oversizedJpeg },
  });

  for (const path of ['huge-png', 'duplicate-header', 'inflate', 'huge-jpeg']) {
    assert.equal((await fetchAvatarHash(`https://image.example/${path}`)).reason, 'decode_error');
  }
});

test('JPEG decoding, alpha compositing and cancellation', async t => {
  const image = scene(4, 96);
  const encoded = jpeg.encode(image, 90).data;
  const transparent = flat();
  for (let i = 0; i < transparent.data.length; i += 4) {
    transparent.data[i] = 0;
    transparent.data[i + 1] = 0;
    transparent.data[i + 2] = 0;
    transparent.data[i + 3] = 0;
  }
  const white = flat();
  for (let i = 0; i < white.data.length; i += 4) white.data.fill(255, i, i + 4);
  assert.equal(hash(transparent), hash(white));
  mockUpstream(t, { 'https://image.example/a': { headers: { 'content-type': 'image/jpeg' }, body: encoded } });
  const result = await fetchAvatarHash('https://image.example/a');
  assert.equal(result.status, 'ok');
  assert.equal(result.format, 'jpeg');
  assert.equal(result.width, 96);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await fetchAvatarHash('https://image.example/a', controller.signal)).reason, 'timeout');
  const batch = await hashAvatars([{ pictureUrl: 'https://image.example/a', sourceUrl: 'https://source.example/a' }], controller.signal);
  assert.equal(batch[0].status, 'unavailable');
});

test('unsupported formats use fixed tokens and never echo upstream headers', async t => {
  mockUpstream(t, {
    'https://image.example/webp': { headers: { 'content-type': 'image/webp; secret=example.test' } },
    'https://image.example/gif': { headers: { 'content-type': 'image/gif' } },
    'https://image.example/other': { headers: { 'content-type': 'image/example.test/secret' } },
  });
  for (const [path, format] of [['webp', 'webp'], ['gif', 'gif'], ['other', 'other']]) {
    const result = await fetchAvatarHash(`https://image.example/${path}`);
    assert.equal(result.reason, 'unsupported_format');
    assert.equal(result.format, format);
    assert.doesNotMatch(result.reason + result.format, /example|secret|https|[/:;]/);
  }
});

test('batch limits concurrency across redirect destinations', async t => {
  const png = PNG.sync.write(scene(1, 48));
  const active = new Map();
  let total = 0, maxTotal = 0, maxHost = 0;
  t.mock.method(https, 'get', (url, options, callback) => {
    const host = new URL(url).hostname;
    const request = new EventEmitter();
    request.destroy = () => {};
    active.set(host, (active.get(host) || 0) + 1);
    maxHost = Math.max(maxHost, active.get(host));
    maxTotal = Math.max(maxTotal, ++total);
    setTimeout(() => {
      let completed = false;
      const release = () => {
        if (completed) return;
        completed = true;
        active.set(host, active.get(host) - 1);
        total--;
      };
      const response = new EventEmitter();
      response.destroy = release;
      response.statusCode = host === 'redirect.example' ? 302 : 200;
      response.headers = host === 'redirect.example'
        ? { location: 'https://shared.example/redirected' } : { 'content-type': 'image/png' };
      callback(response);
      if (response.statusCode === 200) { response.emit('data', png); release(); response.emit('end'); }
    }, 10);
    return request;
  });
  const sourceUrl = 'https://source.example/user';
  const urls = ['redirect.example', 'shared.example', 'other.example', 'third.example', 'fourth.example', 'shared.example'];
  const results = await hashAvatars(urls.map(host => ({ pictureUrl: `https://${host}/avatar`, sourceUrl })));
  assert.deepEqual(results.map(result => result.status), Array(6).fill('ok'));
  assert.equal(maxHost, 1);
  assert.ok(maxTotal <= 4);
});

test('aborting a batch cancels the active request and queued same-host requests', async t => {
  let requests = 0, destroyed = 0;
  t.mock.method(https, 'get', () => {
    requests++;
    const request = new EventEmitter();
    request.destroy = () => { destroyed++; };
    return request;
  });
  const controller = new AbortController();
  const sourceUrl = 'https://source.example/user';
  const pending = hashAvatars(Array.from({ length: 4 }, (_, i) => ({
    pictureUrl: `https://image.example/${i}`, sourceUrl,
  })), controller.signal);
  setTimeout(() => controller.abort(), 20);
  const results = await pending;
  assert.deepEqual(results.map(item => item.status), Array(4).fill('unavailable'));
  assert.equal(requests, 1);
  assert.equal(destroyed, 1);
});
