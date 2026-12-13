'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

function suppressionDigest(key, username, sourceId) {
  const input = `probe-suppression-v1\n${sourceId ? `${sourceId}\n` : ''}${username.trim().toLowerCase()}`;
  return crypto.createHmac('sha256', key).update(input).digest('hex');
}

function createSuppression(env = process.env, logger = console) {
  const key = env.SUPPRESSION_HMAC_KEY || '';
  const file = env.SUPPRESSION_FILE || '';
  const hasList = Object.hasOwn(env, 'SUPPRESSION_HASHES') || Boolean(file);
  const configured = Boolean(key && hasList);
  let fileEntries = new Set();
  let lastCheck = -Infinity;
  let lastMtime = null;
  let fileUnavailable = false;
  const parse = lines => {
    const entries = new Set();
    let invalid = 0;
    for (const raw of lines) {
      const entry = raw.trim();
      if (!entry || entry.startsWith('#')) continue;
      if (/^[0-9a-f]{64}$/.test(entry)) entries.add(entry);
      else invalid++;
    }
    if (invalid) logger.warn(`[suppression] invalid_entries=${invalid}`);
    return entries;
  };
  const entries = parse((env.SUPPRESSION_HASHES || '').split(','));
  if (hasList && !key) logger.error('[suppression] list configured without key; suppression off');
  else if (!configured) logger.log('[suppression] off');
  else logger.log('[suppression] configured');

  function unavailable() {
    const error = new Error('suppression_list_unavailable');
    error.code = 'SUPPRESSION_LIST_UNAVAILABLE';
    return error;
  }
  function refresh() {
    const now = Date.now();
    if (!file) return;
    if (now - lastCheck < 60000) {
      if (fileUnavailable) throw unavailable();
      return;
    }
    lastCheck = now;
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (fileUnavailable || mtime !== lastMtime) {
        fileEntries = parse(fs.readFileSync(file, 'utf8').split(/\r?\n/));
        lastMtime = mtime;
      }
      fileUnavailable = false;
    } catch (error) {
      fileUnavailable = true;
      logger.error(`[suppression] file reload failed (${error.code || 'error'}); checks unavailable`);
      throw unavailable();
    }
  }
  function isSuppressed(username, sourceId) {
    if (!configured) return false;
    refresh();
    const contains = digest => entries.has(digest) || fileEntries.has(digest);
    return contains(suppressionDigest(key, username)) ||
      Boolean(sourceId && contains(suppressionDigest(key, username, sourceId)));
  }
  return { isSuppressed, suppressionConfigured: () => configured };
}

let suppression;
function current() {
  if (!suppression) suppression = createSuppression();
  return suppression;
}
module.exports = {
  createSuppression, suppressionDigest,
  isSuppressed: (username, sourceId) => current().isSuppressed(username, sourceId),
  suppressionConfigured: () => current().suppressionConfigured(),
};
