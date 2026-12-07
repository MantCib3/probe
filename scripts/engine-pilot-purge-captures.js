'use strict';

const path = require('node:path');
const { openCaptureStore } = require('../lib/engine-pilot-capture-store');

const ROOT = path.resolve(__dirname, '..');

function purgeCaptures(env = process.env) {
  const encoded = env.PROBE_ENGINE_CAPTURE_KEY_BASE64;
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error('PROBE_ENGINE_CAPTURE_KEY_BASE64 must contain a base64-encoded 32-byte key');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('PROBE_ENGINE_CAPTURE_KEY_BASE64 is not a valid 32-byte key');
  }
  const store = openCaptureStore({
    directory: env.PROBE_ENGINE_CAPTURE_DIR,
    key,
    worktreeRoots: [ROOT, path.dirname(ROOT)],
  });
  return store.purgeExpired();
}

if (require.main === module) {
  try { console.log(`Expired captures removed: ${purgeCaptures()}`); }
  catch (error) {
    console.error(`[engine-pilot-purge] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { purgeCaptures };
