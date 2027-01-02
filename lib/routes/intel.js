'use strict';

const {
  isValidEmail, normalizePhone, isValidPhone, normalizeDomain, isValidDomain, normalizeEmail,
} = require('../validation');
const { buildEmailPivots, buildPhonePivots, buildDomainPivots, publicDomain, publicEmail, lookupPublicData } = require('../intel-probes');
const { LAB_RUNTIME_FINGERPRINT } = require('../config');
const { SITES } = require('../config');
const { resolveLinks } = require('../link-graph');
const { hashAvatars, MAX_AVATARS } = require('../avatar-hash');
const { createClue } = require('../clues');
const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { HASH, lookupGravatar } = require('../gravatar');
const { unavailableOutsideStaging } = require('./staging-gate');
const { isPhoneCountrySupported, parsePublicPhone } = require('../public-phone');
const { presentResult } = require('../evidence-grade');

const EVIDENCE_CONTEXT = {
  catalogueHash: LAB_RUNTIME_FINGERPRINT.catalogueHash,
  metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
  handle: null,
};

function catalogHandle(site, url) {
  if (!site || !site.sourceId || typeof site.url !== 'string' || !site.url.includes('{}')) return null;
  const bare = url.replace(/^https:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const template = site.url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
  const pattern = template.split('{}').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([A-Za-z0-9._-]{1,50})');
  return new RegExp(`^${pattern}/?$`, 'i').exec(bare)?.[1] || null;
}

function sendPivots(res, target, pivots) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  const total = pivots.length;
  const send = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  send({ type: 'start', total, ...target });
  pivots.forEach((pivot, index) =>
    send({ type: 'result', ...presentResult(pivot), done: index + 1, total }));
  send({ type: 'done', done: total, total });
  res.end();
}

function handleEmailCheck(req, res, urlObj) {
  const email = (urlObj.searchParams.get('q') || '').trim();
  if (!isValidEmail(email)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid email address.' }));
  }
  const normalized = normalizeEmail(email);
  return sendPivots(res, { email: normalized }, buildEmailPivots(normalized, EVIDENCE_CONTEXT));
}

function handlePhoneCheck(req, res, urlObj) {
  const phone = (urlObj.searchParams.get('q') || '').trim();
  if (!isValidPhone(phone)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid phone number. Use 7-15 digits with optional leading +.' }));
  }
  const normalized = normalizePhone(phone);
  return sendPivots(res, { phone: normalized }, buildPhonePivots(normalized, EVIDENCE_CONTEXT));
}

function handleDomainCheck(req, res, urlObj) {
  const domain = (urlObj.searchParams.get('q') || '').trim();
  if (!isValidDomain(domain)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid domain. Use a hostname like example.com.' }));
  }
  const normalized = normalizeDomain(domain);
  return sendPivots(res, { domain: normalized }, buildDomainPivots(normalized, EVIDENCE_CONTEXT));
}

async function handlePublicIntel(req, res, pathname) {
  if (unavailableOutsideStaging(res)) return;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const send = (status, body) => {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    }
  };
  const types = { '/api/email-check': 'email', '/api/phone-check': 'phone', '/api/domain-check': 'domain' };
  const type = types[pathname];
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(400, { error: 'Invalid request.' }); }
  if (!type || req.method !== 'POST' || url.pathname !== pathname || req.url.includes('?')) return send(400, { error: 'Invalid request.' });
  let body;
  try { body = JSON.parse(await readBody(req, 4096)); }
  catch (_) { return send(400, { error: 'Invalid request.' }); }
  const allowedBodyKeys = ['value', 'cfToken', ...(type === 'phone' ? ['country'] : []),
    ...(type === 'email' ? ['pgpOptIn'] : [])];
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !allowedBodyKeys.includes(key))
    || typeof body.value !== 'string' || typeof body.cfToken !== 'string'
    || (Object.hasOwn(body, 'pgpOptIn') && typeof body.pgpOptIn !== 'boolean')) {
    return send(400, { error: 'Invalid request.' });
  }
  const value = body.value.trim();
  const country = type === 'phone' ? (body.country || 'AU') : undefined;
  const parsedPhone = type === 'phone' ? parsePublicPhone(value, country) : null;
  const valid = type === 'domain' ? Boolean(publicDomain(value))
    : type === 'email' ? Boolean(publicEmail(value))
      : isPhoneCountrySupported(country) && Boolean(parsedPhone)
        && parsedPhone.countrySource !== 'unknown-shared-code';
  if (!valid) return send(400, { error: 'Invalid request.' });
  const ip = getClientIp(req);
  const reservation = reservePublicAux(ip, pathname);
  if (!reservation.ok) return send(429, { error: 'Request limit reached.' });
  try {
    let verified;
    try { verified = await verifyTurnstile(body.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true }); }
    catch (_) { verified = false; }
    if (!verified || res.destroyed || res.writableEnded) {
      reservation.refund();
      return send(403, { error: 'Security check failed.' });
    }
    const results = await lookupPublicData(type, value, { country, pgpOptIn: body.pgpOptIn === true });
    const coverage = {
      sources: {
        attempted: results.length,
        completed: results.filter(item => ['found', 'not_found'].includes(item.status)).length,
        failed: results.filter(item => ['unknown', 'blocked'].includes(item.status)).length,
        notWired: results.filter(item => item.status === 'not_wired').length,
      },
      fields: {
        populated: results.reduce((sum, item) => sum + (item.coverage?.fields?.populated || 0), 0),
        attempted: results.reduce((sum, item) => sum + (item.coverage?.fields?.attempted || 0), 0),
      },
    };
    return send(200, { type, observedAt: new Date().toISOString(), coverage, results });
  } catch (_) {
    return send(500, { error: 'Request failed.' });
  } finally {
    reservation.release();
  }
}

async function handleLinkGraph(req, res) {
  if (unavailableOutsideStaging(res)) return;
  const ip = getClientIp(req);
  const reservation = reservePublicAux(ip, '/api/link-graph');
  if (!reservation.ok) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'Request limit reached.' }));
  }
  res.once('finish', reservation.release);
  res.once('close', reservation.release);
  let body;
  try { body = JSON.parse(await readBody(req, 32768)); }
  catch (_) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'Invalid request.' }));
  }
  const valid = await verifyTurnstile(body?.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true });
  if (!valid) {
    reservation.refund();
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: 'Security check failed.' }));
  }
  if (res.destroyed || res.writableEnded) return;
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const results = await resolveLinks(body.links, controller.signal);
    for (const [index, result] of results.entries()) {
      if (!result.finalUrl) continue;
      const input = body.links[index];
      const source = SITES.find(site => site.sourceId && site.sourceId === input.sourceId);
      const sourceHandle = catalogHandle(source, result.sourceUrl);
      if (!sourceHandle || sourceHandle.toLowerCase() !== String(input.handle || '').toLowerCase()) continue;
      for (const site of SITES) {
        const handle = catalogHandle(site, result.finalUrl);
        if (!handle) continue;
        result.clue = createClue({ kind: 'profile_link', epistemicState: result.reciprocal ? 'verified' : 'extracted',
          target: { handle: input.handle, sourceId: input.sourceId },
          payload: { linkedHandle: handle, linkedSourceId: site.sourceId, linkUrl: result.finalUrl },
          provenance: { sourceUrl: result.sourceUrl, observedAt: new Date().toISOString(), extractionMethod: 'link_graph' } });
        if (result.clue) result.clue.verdictContribution = 'none';
        break;
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ results }));
    }
  } catch (_) {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Invalid links.' }));
    }
  }
}

async function handleAvatarHash(req, res) {
  if (unavailableOutsideStaging(res)) return;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const ip = getClientIp(req);
  const reservation = reservePublicAux(ip, '/api/avatar-hash');
  if (!reservation.ok) {
    res.writeHead(429, headers);
    return res.end(JSON.stringify({ error: 'Request limit reached.' }));
  }
  res.once('finish', reservation.release);
  res.once('close', reservation.release);
  let body;
  try { body = JSON.parse(await readBody(req, 32768)); }
  catch (_) {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ error: 'Invalid request.' }));
    }
    return;
  }
  let valid;
  try {
    valid = await verifyTurnstile(body?.cfToken, ip, TURNSTILE_ACTIONS.aux, { requireAction: true });
  } catch (_) {
    reservation.refund();
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(500, headers);
      res.end(JSON.stringify({ error: 'Request failed.' }));
    }
    return;
  }
  if (!valid || res.destroyed || res.writableEnded) {
    reservation.refund();
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(403, headers);
      res.end(JSON.stringify({ error: 'Security check failed.' }));
    }
    return;
  }
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    if (!Array.isArray(body?.items) || body.items.length > MAX_AVATARS) throw new TypeError('Invalid items');
    const items = [];
    const indexes = [];
    const results = body.items.map((item, index) => {
      const source = SITES.find(site => site.sourceId && site.sourceId === item?.sourceId);
      const handle = typeof item?.sourceUrl === 'string' ? catalogHandle(source, item.sourceUrl) : null;
      if (handle && typeof item.handle === 'string' && handle.toLowerCase() === item.handle.toLowerCase()) {
        items.push(item);
        indexes.push(index);
      }
      return { status: 'unavailable', reason: 'ineligible', observedAt: new Date().toISOString() };
    });
    if (items.length) {
      const hashed = await hashAvatars(items, controller.signal);
      indexes.forEach((index, i) => { results[index] = hashed[i]; });
    }
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(200, headers);
      res.end(JSON.stringify({ results }));
    }
  } catch (_) {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ error: 'Invalid request.' }));
    }
  }
}

async function handleGravatar(req, res, urlObj) {
  if (unavailableOutsideStaging(res)) return;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const send = (status, body) => {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    }
  };
  if (urlObj.search) return send(400, { error: 'Invalid request.' });
  let raw;
  try { raw = await readBody(req, 1024); }
  catch (_) { return send(400, { error: 'Invalid request.' }); }
  const match = /^\s*\{\s*"hash"\s*:\s*"([a-f0-9]{64})"\s*\}\s*$/.exec(raw);
  try { JSON.parse(raw); } catch (_) { return send(400, { error: 'Invalid request.' }); }
  raw = '';
  if (!match || !HASH.test(match[1])) return send(400, { error: 'Invalid request.' });
  const reservation = reservePublicAux(getClientIp(req), '/api/gravatar/profile');
  if (!reservation.ok) return send(429, { error: 'Request limit reached. Try again later.' });
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try { send(200, await lookupGravatar(match[1], controller.signal)); }
  catch (_) { send(500, { error: 'Request failed.' }); }
  finally { reservation.release(); }
}

module.exports = { handleEmailCheck, handlePhoneCheck, handleDomainCheck, handlePublicIntel, handleLinkGraph, handleAvatarHash, handleGravatar };
