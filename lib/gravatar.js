'use strict';

const https = require('node:https');
const net = require('node:net');
const { publicLookup, isPrivateHost } = require('./net-guard');
const { profileCaptureDeniedHost } = require('./probe-engine');

const HASH = /^[a-f0-9]{64}$/;
const QUALIFIER = 'A clue about a public profile attached to an address supplied by the investigator; it does not show that any account belongs to any person.';

function safeLink(value, profile, hash) {
  if (typeof value !== 'string' || value.length > 2048 || value.toLowerCase().includes(hash)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (decodeURIComponent(url.href).toLowerCase().includes(hash)) return null;
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        isPrivateHost(host) || net.isIP(host) || profileCaptureDeniedHost(host)) return null;
    if (profile && host !== 'gravatar.com' && !host.endsWith('.gravatar.com')) return null;
    return url.href;
  } catch (_) { return null; }
}

function cleanText(value, max, hash) {
  if (typeof value !== 'string' || value.toLowerCase().includes(hash)) return null;
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max).trim();
  return clean && !clean.toLowerCase().includes(hash) ? clean : null;
}

function cleanProfile(input, hash) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid profile');
  if (Object.hasOwn(input, 'hash') && input.hash !== hash) throw new Error('Invalid profile');
  if (input.hash !== hash && !safeLink(input.profile_url, true, hash)) throw new Error('Invalid profile');
  const result = {};
  for (const [key, max] of Object.entries({
    display_name: 120, avatar_alt_text: 500, location: 120, description: 500,
    job_title: 120, company: 120, pronunciation: 120, pronouns: 120,
  })) {
    const value = cleanText(input[key], max, hash);
    if (value) result[key] = value;
  }
  const profileUrl = safeLink(input.profile_url, true, hash);
  if (profileUrl) result.profile_url = profileUrl;
  const accounts = [];
  const seen = new Set();
  if (Array.isArray(input.verified_accounts)) {
    for (const account of input.verified_accounts) {
      if (!account || typeof account !== 'object' || account.is_hidden === true) continue;
      const url = safeLink(account.url, false, hash);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const item = { url };
      for (const key of ['service_type', 'service_label']) {
        const value = cleanText(account[key], 60, hash);
        if (value) item[key] = value;
      }
      accounts.push(item);
      if (accounts.length === 4) break;
    }
  }
  result.verified_accounts = accounts;
  return result;
}

function fetchOne(url, host, maxBytes, signal, budget, redirects = 0) {
  if (signal.aborted || budget.remaining-- <= 0) return Promise.reject(new Error('Unavailable'));
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== host || parsed.port ||
      parsed.username || parsed.password || isPrivateHost(parsed.hostname)) return Promise.reject(new Error('Unavailable'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let response;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const request = https.get(parsed, { agent: false, lookup: publicLookup, headers: { Accept: host === 'api.gravatar.com' ? 'application/json' : 'image/*' } }, res => {
      response = res;
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.resume();
        if (!res.headers.location || redirects >= 2) return finish(new Error('Unavailable'));
        let next;
        try { next = new URL(res.headers.location, parsed); } catch (_) { return finish(new Error('Unavailable')); }
        if (next.protocol !== 'https:' || next.hostname !== host || next.port || next.username || next.password) return finish(new Error('Unavailable'));
        finish(null, fetchOne(next, host, maxBytes, signal, budget, redirects + 1));
        return;
      }
      if (status !== 200) { res.resume(); return finish(null, { status }); }
      const type = String(res.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      const valid = host === 'api.gravatar.com' ? type === 'application/json' : /^image\/(?:png|jpeg|gif|webp)$/.test(type);
      const failure = () => Object.assign(new Error('Unavailable'), { status });
      if (!valid) { res.destroy(); return finish(failure()); }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(); finish(failure()); }
        else chunks.push(chunk);
      });
      res.on('end', () => finish(null, { status, type, body: Buffer.concat(chunks) }));
      res.on('error', () => finish(failure()));
      res.on('aborted', () => finish(failure()));
    });
    const abort = () => { if (response) response.destroy(); request.destroy(); finish(new Error('Unavailable')); };
    const timer = setTimeout(abort, 5000);
    signal.addEventListener('abort', abort, { once: true });
    request.on('error', () => finish(new Error('Unavailable')));
  });
}

async function lookupGravatar(hash, signal) {
  if (!HASH.test(hash)) throw new TypeError('Invalid hash');
  const result = {
    state: 'unavailable', verdictContribution: 'none',
    provenance: { source: 'gravatar', method: 'investigator_supplied_email_hash', observedAt: new Date().toISOString(), profileStatus: null, avatarStatus: null, qualifier: QUALIFIER },
  };
  const budget = { remaining: 2 };
  let profile;
  try {
    profile = await fetchOne(`https://api.gravatar.com/v3/profiles/${hash}`, 'api.gravatar.com', 256 * 1024, signal, budget);
    result.provenance.profileStatus = profile.status;
    if (profile.status === 200) {
      result.profile = cleanProfile(JSON.parse(profile.body.toString('utf8')), hash);
      result.state = 'profile_found';
    } else if (profile.status !== 404) {
      if (profile.status === 429) result.retryHint = 'Gravatar is rate limited; try again later.';
      return result;
    }
  } catch (error) {
    if (Number.isInteger(error.status)) result.provenance.profileStatus = error.status;
    return result;
  }
  try {
    const avatar = await fetchOne(`https://gravatar.com/avatar/${hash}?d=404&s=256`, 'gravatar.com', 512 * 1024, signal, budget);
    result.provenance.avatarStatus = avatar.status;
    if (avatar.status === 200) {
      result.avatar = `data:${avatar.type};base64,${avatar.body.toString('base64')}`;
      result.avatarState = 'available';
      if (profile.status === 404) result.state = 'avatar_only';
    } else if (avatar.status === 404) {
      result.avatarState = 'not_available';
      if (profile.status === 404) result.state = 'no_public_result';
    } else {
      result.avatarState = 'unavailable';
      if (avatar.status === 429) result.retryHint = 'Gravatar is rate limited; try again later.';
    }
  } catch (error) {
    if (Number.isInteger(error.status)) result.provenance.avatarStatus = error.status;
    result.avatarState = 'unavailable';
  }
  return result;
}

module.exports = { HASH, lookupGravatar };
