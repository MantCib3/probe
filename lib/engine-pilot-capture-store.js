'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MAX_CAPTURE_BYTES } = require('./engine-pilot-observation');

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const FILE_NAME = /^capture-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;

function isWithin(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function openCaptureStore({ directory, key, worktreeRoots, now = () => Date.now() }) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
      !Buffer.isBuffer(key) || key.length !== 32 ||
      !Array.isArray(worktreeRoots) || worktreeRoots.length === 0 || typeof now !== 'function') {
    throw new TypeError('Private capture store needs an absolute directory, a 32-byte key, and worktree roots');
  }
  const realDirectory = fs.realpathSync(directory);
  if (!fs.statSync(realDirectory).isDirectory() ||
      worktreeRoots.some(root => isWithin(fs.realpathSync(root), realDirectory))) {
    throw new Error('Private capture store must be outside all worktrees');
  }
  function filePath(attemptId) {
    const name = `capture-${attemptId}.json`;
    if (!FILE_NAME.test(name)) throw new TypeError('Invalid capture attempt ID');
    return path.join(realDirectory, name);
  }
  function readEnvelope(file) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Capture entry is not a regular file');
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!envelope || envelope.version !== 1 || typeof envelope.attemptId !== 'string' ||
        !FILE_NAME.test(`capture-${envelope.attemptId}.json`) ||
        path.basename(file) !== `capture-${envelope.attemptId}.json` ||
        !Number.isSafeInteger(envelope.capturedAt) || !Number.isSafeInteger(envelope.expiresAt) ||
        envelope.expiresAt - envelope.capturedAt !== RETENTION_MS ||
        typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ciphertext !== 'string') {
      throw new Error('Invalid capture envelope');
    }
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid capture encryption fields');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`${envelope.attemptId}:${envelope.capturedAt}:${envelope.expiresAt}`));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
    return { envelope, body: plaintext };
  }
  function purgeExpired() {
    let removed = 0;
    for (const name of fs.readdirSync(realDirectory)) {
      if (!FILE_NAME.test(name)) continue;
      const file = path.join(realDirectory, name);
      const { envelope } = readEnvelope(file);
      if (envelope.expiresAt <= now()) {
        fs.unlinkSync(file);
        removed++;
      }
    }
    return removed;
  }
  return {
    save(attemptId, body, { complete, observedBytes } = {}) {
      if (!Buffer.isBuffer(body) || typeof complete !== 'boolean' ||
          !Number.isSafeInteger(observedBytes) || observedBytes < body.length) {
        throw new TypeError('Captured body needs its completeness and observed byte count');
      }
      const capturedAt = now();
      if (!Number.isSafeInteger(capturedAt)) throw new TypeError('Invalid capture time');
      const file = filePath(attemptId);
      const iv = crypto.randomBytes(12);
      const expiresAt = capturedAt + RETENTION_MS;
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`${attemptId}:${capturedAt}:${expiresAt}`));
      const prefix = body.subarray(0, MAX_CAPTURE_BYTES);
      const ciphertext = Buffer.concat([cipher.update(prefix), cipher.final()]);
      const envelope = {
        version: 1, attemptId, capturedAt, expiresAt,
        iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      };
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(envelope)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        capturedBytes: prefix.length,
        observedBytes,
        complete: complete && observedBytes === body.length && observedBytes <= MAX_CAPTURE_BYTES,
        truncated: observedBytes > MAX_CAPTURE_BYTES,
        sha256: crypto.createHash('sha256').update(prefix).digest('hex'),
        hashScope: complete && observedBytes === body.length && observedBytes <= MAX_CAPTURE_BYTES
          ? 'complete_body' : 'captured_prefix',
      };
    },
    read(attemptId) {
      const { envelope, body } = readEnvelope(filePath(attemptId));
      if (envelope.expiresAt <= now()) throw new Error('Capture retention period expired');
      return body;
    },
    purgeExpired,
  };
}

module.exports = { RETENTION_MS, openCaptureStore };
