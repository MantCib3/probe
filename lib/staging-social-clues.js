'use strict';

const https = require('node:https');
const { publicLookup } = require('./net-guard');
const { createClue } = require('./clues');

const MAX_BYTES = 64 * 1024;
const MAX_ITEMS = 12;
const HOSTS = Object.freeze({
  twitter: ['twitter.com', 'x.com'],
  instagram: ['instagram.com'],
  linkedin: ['linkedin.com'],
  youtube: ['youtube.com'],
  twitch: ['twitch.tv'],
});

function fetchSocialAccounts(url, signal) {
  return new Promise(resolve => {
    if (typeof url !== 'string' ||
        !/^https:\/\/api\.github\.com\/users\/[A-Za-z0-9_-]{1,39}\/social_accounts\?per_page=100$/.test(url)) {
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
    const req = https.get(url, {
      lookup: publicLookup, agent: false,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PROBE/1.0' },
    }, res => {
      if (res.statusCode !== 200) { res.destroy(); return finish(null); }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) { res.destroy(); return finish(null); }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return finish(null);
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { finish(null); }
      });
      res.on('error', () => finish(null));
      res.on('close', () => { if (!res.complete) finish(null); });
    });
    timer = setTimeout(abort, 5000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    req.on('error', () => finish(null));
  });
}

function accountClues({ accounts, username, sourceId, sourceUrl, observedAt }) {
  if (!Array.isArray(accounts)) return [];
  const { profileCaptureDeniedHost } = require('./probe-engine');
  const seen = new Set();
  const clues = [];
  for (const account of accounts.slice(0, 100)) {
    if (!account || typeof account.provider !== 'string' || typeof account.url !== 'string') continue;
    const service = account.provider.toLowerCase();
    if (!/^[a-z0-9_-]{1,40}$/.test(service)) continue;
    let parsed;
    try { parsed = new URL(account.url); } catch (_) { continue; }
    let linkedHandle;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (profileCaptureDeniedHost(parsed.hostname)) continue;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (HOSTS[service]?.includes(host) && !parsed.search && !parsed.hash &&
        segments.length === 1 && /^[A-Za-z0-9._-]{1,50}$/.test(segments[0])) {
      linkedHandle = segments[0];
    }
    const clue = createClue({
      kind: 'public_account_claim', epistemicState: 'observed',
      target: { handle: username, sourceId },
      payload: { service, linkUrl: account.url, ...(linkedHandle ? { linkedHandle } : {}), assertion: 'self_asserted' },
      provenance: { sourceUrl, observedAt, extractionMethod: 'github_social_accounts', sourceTier: 'first_party_public' },
    });
    if (!clue || seen.has(clue.payload.linkUrl)) continue;
    seen.add(clue.payload.linkUrl);
    clues.push(clue);
    if (clues.length === MAX_ITEMS) break;
  }
  return clues;
}

async function githubSocialClues({ result, site, username, capture, signal, fetch = fetchSocialAccounts }) {
  if (result?.status !== 'found' || site?.name !== 'GitHub' ||
      site.apiUrl !== 'https://api.github.com/users/{}' ||
      site.url !== 'https://github.com/{}' || !/^[A-Za-z0-9_-]{1,39}$/.test(username) ||
      !capture?.complete || capture.truncated || !Buffer.isBuffer(capture.body) ||
      result.enrichment?.source?.fetchedUrl !== `https://api.github.com/users/${encodeURIComponent(username)}`) return [];
  try {
    const profile = JSON.parse(capture.body.toString('utf8'));
    if (typeof profile.login !== 'string' || profile.login.toLowerCase() !== username.toLowerCase()) return [];
    const sourceUrl = `https://api.github.com/users/${encodeURIComponent(username)}/social_accounts?per_page=100`;
    const accounts = await fetch(sourceUrl, signal);
    if (signal?.aborted) return [];
    return accountClues({ accounts, username, sourceId: site.sourceId || site.id || 'GitHub',
      sourceUrl, observedAt: new Date().toISOString() });
  } catch (_) { return []; }
}

module.exports = { githubSocialClues, accountClues, fetchSocialAccounts };
