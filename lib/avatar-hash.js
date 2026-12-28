'use strict';

const https = require('node:https');
const zlib = require('node:zlib');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { safeUrl } = require('./link-graph');
const { publicLookup } = require('./net-guard');
const defaultHashes = require('./default-avatar-hashes.json');

const MAX_AVATARS = 12;
const MAX_BYTES = 512 * 1024;
const HASH_THRESHOLD = 10;

// Crop centrally, composite over white, and area-average Rec.601 luma into
// 32x32 pixels. Fractional edge weights make resizing independent of scale.
function sampleImage(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      !rgba || rgba.length !== width * height * 4) throw new TypeError('Invalid image');
  const side = Math.min(width, height);
  const x0 = (width - side) / 2;
  const y0 = (height - side) / 2;
  const scale = side / 32;
  const values = new Float64Array(1024);
  const colours = new Map();
  for (let y = 0; y < 32; y++) {
    const top = y0 + y * scale, bottom = y0 + (y + 1) * scale;
    for (let x = 0; x < 32; x++) {
      const left = x0 + x * scale, right = x0 + (x + 1) * scale;
      let r = 0, g = 0, b = 0;
      for (let py = Math.floor(top); py < Math.ceil(bottom); py++) {
        const wy = Math.min(bottom, py + 1) - Math.max(top, py);
        for (let px = Math.floor(left); px < Math.ceil(right); px++) {
          const weight = wy * (Math.min(right, px + 1) - Math.max(left, px));
          const i = (py * width + px) * 4, alpha = rgba[i + 3] / 255;
          r += (rgba[i] * alpha + 255 * (1 - alpha)) * weight;
          g += (rgba[i + 1] * alpha + 255 * (1 - alpha)) * weight;
          b += (rgba[i + 2] * alpha + 255 * (1 - alpha)) * weight;
        }
      }
      const area = scale * scale;
      r /= area; g /= area; b /= area;
      values[y * 32 + x] = 0.299 * r + 0.587 * g + 0.114 * b;
      const colour = `${Math.min(15, Math.floor(r / 16))},${Math.min(15, Math.floor(g / 16))},${Math.min(15, Math.floor(b / 16))}`;
      colours.set(colour, (colours.get(colour) || 0) + 1);
    }
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const stddev = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
  return { values, lowInformation: stddev < 4 || (colours.size <= 4 && Math.max(...colours.values()) >= 0.85 * values.length) };
}

const COS = Array.from({ length: 8 }, (_, k) =>
  Array.from({ length: 32 }, (_, n) => Math.cos(Math.PI * (2 * n + 1) * k / 64)));

// DCT-II: the DC bit is zero; the other 63 bits compare against their median.
function hashSamples(values) {
  const coefficients = [];
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      if (!u && !v) continue;
      let value = 0;
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) value += values[y * 32 + x] * COS[u][x] * COS[v][y];
      }
      coefficients.push(value);
    }
  }
  const median = [...coefficients].sort((a, b) => a - b)[31];
  let hash = 0n;
  for (const coefficient of coefficients) hash = (hash << 1n) | BigInt(coefficient > median);
  return hash.toString(16).padStart(16, '0');
}

function perceptualHash(rgba, width, height) {
  return hashSamples(sampleImage(rgba, width, height).values);
}

function hashDistance(a, b) {
  if (!/^[0-9a-f]{16}$/.test(a) || !/^[0-9a-f]{16}$/.test(b)) throw new TypeError('Invalid hash');
  let bits = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), distance = 0;
  while (bits) { bits &= bits - 1n; distance++; }
  return distance;
}

function isDefaultAvatarHash(hash) {
  return defaultHashes.some(entry => hashDistance(hash, entry.hash) <= 4);
}

function validDimensions(width, height) {
  return width >= 8 && height >= 8 && width <= 4096 && height <= 4096 &&
    width * height <= 16777216;
}

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function decodePng(bytes) {
  if (bytes.length < 33 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.readUInt32BE(8) !== 13) throw new Error('Invalid PNG');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!validDimensions(width, height)) throw new Error('Invalid dimensions');
  const parts = [];
  let end = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset), next = offset + length + 12;
    if (next > bytes.length) throw new Error('Invalid PNG chunk');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IHDR' && offset !== 8) throw new Error('Duplicate PNG header');
    if (type === 'acTL') throw new Error('Animated image');
    if (type === 'IDAT') parts.push(bytes.subarray(offset + 8, offset + 8 + length));
    if (type === 'IEND') { end = true; break; }
    offset = next;
  }
  if (!end || !parts.length) throw new Error('Incomplete PNG');
  // pngjs's interlaced sync decoder otherwise inflates without an output cap.
  zlib.inflateSync(Buffer.concat(parts), { maxOutputLength: width * height * 8 + height * 8 + 128 });
  return PNG.sync.read(bytes);
}

function jpegDimensions(bytes) {
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error('Invalid JPEG');
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) throw new Error('Invalid JPEG');
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8) throw new Error('Invalid JPEG');
      return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  throw new Error('No JPEG dimensions');
}

function decodeImage(bytes, format) {
  let image;
  if (format === 'png') image = decodePng(bytes);
  else {
    const { width, height } = jpegDimensions(bytes);
    if (!validDimensions(width, height)) throw new Error('Invalid dimensions');
    image = jpeg.decode(bytes, { useTArray: true, maxResolutionInMP: 16.777216, maxMemoryUsageInMB: 256 });
  }
  if (!validDimensions(image.width, image.height)) throw new Error('Invalid dimensions');
  return image;
}

// Decoding and DCT run off the event loop so deadlines can interrupt hostile
// images, including while a decoder is performing synchronous work.
function processImage(bytes, format, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Aborted'));
    let worker;
    try { worker = new Worker(__filename, { workerData: { avatarHashWorker: true, bytes, format }, execArgv: [] }); }
    catch (error) { return reject(error); }
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
      if (error) { worker.terminate(); reject(error); } else resolve(value);
    };
    const abort = () => finish(new Error('Aborted'));
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', value => {
      if (!value || value.error) return finish(new Error('Decode failed'));
      finish(null, value);
    });
    worker.once('error', error => finish(error));
    worker.once('exit', code => {
      if (!finished) finish(new Error(`Worker exited ${code}`));
    });
    if (signal.aborted) abort();
  });
}

if (!isMainThread && workerData?.avatarHashWorker === true) {
  try {
    const image = decodeImage(Buffer.from(workerData.bytes), workerData.format);
    const samples = sampleImage(image.data, image.width, image.height);
    parentPort.postMessage({ width: image.width, height: image.height, lowInformation: samples.lowInformation,
      hash: samples.lowInformation ? null : hashSamples(samples.values) });
  } catch (_) { parentPort.postMessage({ error: true }); }
}

// Each redirect acquires the destination hostname separately; never hold two
// host slots together, which would deadlock when two hosts redirect mutually.
function hostLimiter() {
  const hosts = new Map();
  function acquire(host, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Aborted'));
      const queue = hosts.get(host) || [];
      hosts.set(host, queue);
      const entry = { start: null };
      const abort = () => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        if (!queue.length) hosts.delete(host);
        reject(new Error('Aborted'));
      };
      entry.start = () => {
        signal.removeEventListener('abort', abort);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          queue.shift();
          if (queue.length) queue[0].start(); else hosts.delete(host);
        });
      };
      queue.push(entry);
      signal.addEventListener('abort', abort, { once: true });
      if (queue.length === 1) entry.start();
    });
  }
  return acquire;
}

function requestImage(url, signal) {
  return new Promise((resolve, reject) => {
    let active, response, done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { response?.destroy(); active?.destroy(); finish(new Error('Aborted')); };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      active = https.get(url, { lookup: publicLookup, agent: false, headers: { Accept: 'image/png, image/jpeg' } }, res => {
        response = res;
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.destroy();
          return finish(null, { redirect: res.headers.location });
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.destroy(); return finish(null, { failure: 'http_error', httpStatus: res.statusCode });
        }
        const type = String(res.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        if (type !== 'image/png' && type !== 'image/jpeg') {
          const formats = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp',
            'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif' };
          res.destroy(); return finish(null, { unsupported: true, format: Object.hasOwn(formats, type) ? formats[type] : 'other' });
        }
        const length = res.headers['content-length'];
        if (length !== undefined && (!/^\d+$/.test(String(length)) || Number(length) > MAX_BYTES)) {
          res.destroy(); return finish(null, { failure: 'too_large' });
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_BYTES) { res.destroy(); return finish(null, { failure: 'too_large' }); }
          chunks.push(chunk);
        });
        res.on('end', () => finish(null, { bytes: Buffer.concat(chunks), format: type === 'image/png' ? 'png' : 'jpeg' }));
        res.on('error', error => finish(error));
        res.on('aborted', () => finish(new Error('Incomplete response')));
      });
      active.on('error', error => finish(error));
    } catch (error) { finish(error); }
  });
}

async function fetchAvatarHash(input, signal, acquire = hostLimiter()) {
  const observedAt = new Date().toISOString();
  const unavailable = (reason, extra = {}) => ({ status: 'unavailable', reason, ...extra, observedAt });
  const initial = safeUrl(input);
  if (!initial) return unavailable('invalid_url');
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
  const deadline = Date.now() + 5000;
  const timer = setTimeout(abort, 5000);
  try {
    let url = initial;
    const seen = new Set();
    for (let redirects = 0; ; redirects++) {
      if (controller.signal.aborted) return unavailable('timeout');
      if (seen.has(url)) return unavailable('redirect_loop');
      seen.add(url);
      const release = await acquire(new URL(url).hostname.toLowerCase().replace(/\.$/, ''), controller.signal);
      let result;
      try { result = await requestImage(url, controller.signal); } finally { release(); }
      if (result.redirect) {
        const next = safeUrl(result.redirect, url);
        if (!next) return unavailable('unsafe_redirect');
        if (redirects >= 3) return unavailable('redirect_limit');
        url = next;
        continue;
      }
      const finalHost = new URL(url).hostname;
      if (result.failure) return unavailable(result.failure, result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus });
      if (result.unsupported) return { status: 'unsupported_format', reason: 'unsupported_format', format: result.format, finalHost, observedAt };
      const { bytes, format } = result;
      const magic = format === 'png'
        ? bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)
        : bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      if (!magic) return unavailable('content_mismatch');
      let image;
      try { image = await processImage(bytes, format, controller.signal); }
      catch (_) { return unavailable(controller.signal.aborted ? 'timeout' : 'decode_error'); }
      if (controller.signal.aborted || Date.now() >= deadline) return unavailable('timeout');
      const details = { width: image.width, height: image.height, format, finalHost, observedAt };
      if (image.lowInformation) return { status: 'low_information', ...details };
      const { hash } = image;
      if (isDefaultAvatarHash(hash)) return { status: 'default_suppressed', ...details };
      return { status: 'ok', hash, ...details };
    }
  } catch (_) { return unavailable(controller.signal.aborted ? 'timeout' : 'network_error'); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

async function hashAvatars(items, signal) {
  if (!Array.isArray(items) || items.length > MAX_AVATARS ||
      items.some(item => !item || typeof item !== 'object' || !safeUrl(item.pictureUrl) || !safeUrl(item.sourceUrl))) {
    throw new TypeError('Invalid avatars');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 15000);
  const acquire = hostLimiter(), results = new Array(items.length);
  let next = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fetchAvatarHash(items[index].pictureUrl, controller.signal, acquire);
      }
    }));
    return results;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

module.exports = { fetchAvatarHash, hashAvatars, perceptualHash, hashDistance,
  isDefaultAvatarHash, MAX_AVATARS, MAX_BYTES, HASH_THRESHOLD };
