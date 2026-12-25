'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const { publicLookup } = require('./net-guard');
const { createClue } = require('./clues');

const PROVIDERS = Object.freeze({ GitHub: 'github.com', GitLab: 'gitlab.com', Codeberg: 'codeberg.org' });
const MAX_BYTES = 64 * 1024;
const MAX_KEYS = 64;

function keyUrl(account) {
  if (!account || typeof account !== 'object' || Array.isArray(account) ||
      Object.keys(account).sort().join(',') !== 'provider,username' ||
      !Object.hasOwn(PROVIDERS, account.provider) || typeof account.username !== 'string' ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,38}$/.test(account.username)) return null;
  return `https://${PROVIDERS[account.provider]}/${encodeURIComponent(account.username)}.keys`;
}

function fingerprints(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BYTES) return null;
  const lines = body.split('\n');
  if (lines.length > MAX_KEYS + (lines.at(-1) === '' ? 1 : 0)) return null;
  const found = new Set();
  for (const line of lines) {
    const match = /^(ssh-(?:rsa|ed25519)|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})(?:\s|$)/.exec(line);
    if (!match) continue;
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length < 8 || bytes.length > 8192 ||
        bytes.toString('base64').replace(/=+$/, '') !== match[2].replace(/=+$/, '')) continue;
    const typeLength = bytes.readUInt32BE(0);
    if (typeLength !== Buffer.byteLength(match[1]) ||
        bytes.subarray(4, 4 + typeLength).toString('ascii') !== match[1]) continue;
    let offset = 4 + typeLength;
    const fields = [];
    while (offset + 4 <= bytes.length && fields.length < 2) {
      const length = bytes.readUInt32BE(offset);
      offset += 4;
      if (!length || length > bytes.length - offset) break;
      fields.push(bytes.subarray(offset, offset + length));
      offset += length;
    }
    if (offset !== bytes.length ||
        (match[1] === 'ssh-ed25519' && (fields.length !== 1 || fields[0].length !== 32)) ||
        (match[1] === 'ssh-rsa' && fields.length !== 2) ||
        (match[1].startsWith('ecdsa-') &&
          (fields.length !== 2 || fields[0].toString('ascii') !== match[1].slice('ecdsa-sha2-'.length)))) continue;
    found.add(`SHA256:${crypto.createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '')}`);
  }
  return [...found];
}

function fetchKeys(url, signal) {
  return new Promise(resolve => {
    if (typeof url !== 'string' ||
        !/^https:\/\/(?:github\.com|gitlab\.com|codeberg\.org)\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,38}\.keys$/.test(url)) {
      return resolve(null);
    }
    if (signal?.aborted) return resolve(null);
    let done = false;
    let timer;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(value);
    };
    const abort = () => { req.destroy(); finish(null); };
    const req = https.get(url, { lookup: publicLookup, agent: false, headers: { 'User-Agent': 'PROBE/1.0' } }, res => {
      if (res.statusCode !== 200) { res.destroy(); return finish(null); }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) { res.destroy(); return finish(null); }
        chunks.push(chunk);
      });
      res.on('end', () => finish(res.complete ? Buffer.concat(chunks).toString('utf8') : null));
      res.on('error', () => finish(null));
      res.on('close', () => { if (!res.complete) finish(null); });
    });
    timer = setTimeout(abort, 5000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    req.on('error', () => finish(null));
  });
}

async function comparePublicKeys({ left, right, signal, fetch = fetchKeys }) {
  const leftUrl = keyUrl(left), rightUrl = keyUrl(right);
  if (!leftUrl || !rightUrl || leftUrl.toLowerCase() === rightUrl.toLowerCase()) return null;
  try {
    const [leftBody, rightBody] = await Promise.all([fetch(leftUrl, signal), fetch(rightUrl, signal)]);
    if (typeof leftBody !== 'string' || typeof rightBody !== 'string' || signal?.aborted) {
      return { complete: false, clues: [] };
    }
    const leftFingerprints = fingerprints(leftBody), rightValues = fingerprints(rightBody);
    if (!leftFingerprints || !rightValues) return { complete: false, clues: [] };
    const rightFingerprints = new Set(rightValues);
    const observedAt = new Date().toISOString();
    const clues = leftFingerprints.filter(value => rightFingerprints.has(value)).map(fingerprint => createClue({
      kind: 'ssh_key_match', epistemicState: 'observed',
      target: { handle: left.username, sourceId: left.provider },
      payload: { fingerprint, peerHandle: right.username, peerSourceId: right.provider, peerUrl: rightUrl },
      provenance: { sourceUrl: leftUrl, observedAt, extractionMethod: 'public_ssh_key_fingerprint', sourceTier: 'first_party_public' },
    })).filter(Boolean);
    return { complete: true, clues };
  } catch (_) { return { complete: false, clues: [] }; }
}

module.exports = { keyUrl, fingerprints, fetchKeys, comparePublicKeys };
