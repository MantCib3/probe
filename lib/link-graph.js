'use strict';

const https = require('node:https');
const { load } = require('./html-query');
const { isBlockedHost, publicLookup } = require('./net-guard');

const MAX_BODY = 256 * 1024;
const MAX_LINKS = 12;

function safeUrl(input, base) {
  if (typeof input !== 'string' || input.length > 2048) return null;
  try {
    const url = new URL(input, base);
    url.username = '';
    url.password = '';
    url.hash = '';
    if (url.protocol !== 'https:' || url.port || isBlockedHost(url.hostname) || url.href.length > 2048) return null;
    return url.href;
  } catch (_) { return null; }
}

function extractLinks(body, base) {
  const $ = load(body);
  const relMe = [];
  const sameAs = [];
  const add = (list, value) => {
    try {
      const raw = new URL(value, base);
      if (raw.username || raw.password) return;
    } catch (_) { return; }
    const url = safeUrl(value, base);
    if (url && !list.includes(url) && list.length < 50) list.push(url);
  };
  $('a[rel], link[rel]').each((_, el) => {
    if (String($(el).attr('rel')).toLowerCase().split(/\s+/).includes('me')) add(relMe, $(el).attr('href'));
  });
  $('script[type="application/ld+json"]').each((_, el) => {
    let json;
    try { json = JSON.parse($(el).text()); } catch (_) { return; }
    let visited = 0;
    const visit = (value, depth) => {
      if (!value || typeof value !== 'object' || depth > 16 || ++visited > 5000) return;
      if (Array.isArray(value)) return value.forEach(item => visit(item, depth + 1));
      for (const [key, item] of Object.entries(value)) {
        if (key === 'sameAs') for (const link of [].concat(item)) add(sameAs, link);
        else visit(item, depth + 1);
      }
    };
    visit(json, 0);
  });
  return { relMe, sameAs };
}

function sameProfile(candidate, source) {
  try {
    const rawA = new URL(candidate);
    const rawB = new URL(source);
    if (rawA.username || rawA.password || rawB.username || rawB.password) return false;
    const a = new URL(safeUrl(candidate));
    const b = new URL(safeUrl(source));
    const path = value => value.replace(/\/+$/, '') || '/';
    return a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
      a.port === b.port && path(a.pathname) === path(b.pathname) && a.search === b.search;
  } catch (_) { return false; }
}

function fetchPage(input, signal) {
  return new Promise((resolve, reject) => {
    const initial = safeUrl(input);
    if (!initial) return reject(new Error('Invalid URL'));
    const seen = new Set();
    let active;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { active?.destroy(); finish(new Error('Timeout')); };
    const timer = setTimeout(abort, 5000);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    const visit = (url, redirects) => {
      if (seen.has(url)) return finish(new Error('Redirect loop'));
      seen.add(url);
      active = https.get(url, { lookup: publicLookup, agent: false, headers: { Accept: 'text/html, application/xhtml+xml' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const next = safeUrl(res.headers.location, url);
          res.destroy();
          if (!next || redirects >= 3) return finish(new Error('Redirect refused'));
          return visit(next, redirects + 1);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.destroy();
          return finish(new Error('Unsuccessful response'));
        }
        const type = String(res.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        if (!['text/html', 'application/xhtml+xml'].includes(type)) {
          res.destroy();
          return finish(null, { finalUrl: url, finalHost: new URL(url).hostname, relMe: [], sameAs: [] });
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_BODY) { res.destroy(); return finish(new Error('Body too large')); }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const links = extractLinks(Buffer.concat(chunks).toString('utf8'), url);
          finish(null, { finalUrl: url, finalHost: new URL(url).hostname, ...links });
        });
        res.on('error', error => finish(error));
        res.on('aborted', () => finish(new Error('Incomplete response')));
      });
      active.on('error', error => finish(error));
    };
    visit(initial, 0);
  });
}

async function fetchLink(input, sourceUrl, signal) {
  const source = safeUrl(sourceUrl);
  if (!source) throw new Error('Invalid URL');
  const target = await fetchPage(input, signal);
  const backlink = target.relMe.some(link => sameProfile(link, source));
  let reciprocal = false;
  if (backlink) {
    try {
      const sourcePage = await fetchPage(source, signal);
      reciprocal = sameProfile(sourcePage.finalUrl, source) &&
        sourcePage.relMe.some(link => sameProfile(link, input) || sameProfile(link, target.finalUrl));
    } catch (_) { /* A missing source observation cannot verify reciprocity. */ }
  }
  return { ...target, reciprocal, sameAsBacklink: target.sameAs.some(link => sameProfile(link, source)) };
}

async function resolveLinks(links, signal) {
  if (!Array.isArray(links) || links.length > MAX_LINKS ||
      links.some(item => !item || typeof item !== 'object' || !safeUrl(item.url) || !safeUrl(item.sourceUrl))) {
    throw new TypeError('Invalid links');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await Promise.all(links.map(async item => {
      try { return { url: safeUrl(item.url), sourceUrl: safeUrl(item.sourceUrl), ...(await fetchLink(item.url, item.sourceUrl, controller.signal)) }; }
      catch (_) { return { url: safeUrl(item.url), sourceUrl: safeUrl(item.sourceUrl), error: 'Unable to resolve link' }; }
    }));
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

module.exports = { safeUrl, extractLinks, sameProfile, fetchLink, resolveLinks };
