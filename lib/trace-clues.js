'use strict';

const { createClue } = require('./clues');
const { isPrivateHost } = require('./net-guard');
const net = require('node:net');
const { profileCaptureDeniedHost } = require('./probe-engine');
const { canonicalJson } = require('./evidence-envelope');
const { traceFields } = require('./trace-presentation');
const { validIso } = require('./enrichment');
const crypto = require('node:crypto');

const MAX_CAPTURES = 20;
const MAX_INDEX_RESULTS = 8;
const HANDLE = /^[A-Za-z0-9._-]{1,50}$/;

function traceProvenance(sourceMaterial) {
  return {
    evidenceHash: crypto.createHash('sha256').update(canonicalJson(sourceMaterial)).digest('hex'),
    classifierVersion: 'unknown',
    catalogueHash: 'unknown',
  };
}

function publicProfileUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.search ||
        !url.hostname.includes('.') || net.isIP(url.hostname.replace(/^\[|\]$/g, '')) || isPrivateHost(url.hostname)) return null;
    return url.href;
  } catch (_) { return null; }
}

function publicEvidenceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !url.hostname.includes('.') || net.isIP(url.hostname.replace(/^\[|\]$/g, '')) || isPrivateHost(url.hostname)) return null;
    return url.href;
  } catch (_) { return null; }
}

function captureDate(value) {
  if (typeof value !== 'string' || !/^\d{14}$/.test(value)) return null;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}:${value.slice(12, 14)}.000Z`;
  const date = new Date(iso);
  return Number.isFinite(date.valueOf()) && date.toISOString() === iso ? iso : null;
}

function parseCdx(rows, { profileUrl, handle, sourceId, observedAt, overrideHost = null }) {
  const original = publicProfileUrl(profileUrl);
  if (!original || !HANDLE.test(handle || '') || !Array.isArray(rows) || !Array.isArray(rows[0])) return [];
  const header = rows[0];
  const columns = ['timestamp', 'original', 'statuscode'].map(name => header.indexOf(name));
  if (columns.slice(0, 2).some(index => index < 0)) return [];
  const sourceUrl = 'https://web.archive.org/cdx/search/cdx';
  return rows.slice(1, MAX_CAPTURES + 1).flatMap(row => {
    if (!Array.isArray(row)) return [];
    const timestamp = captureDate(row[columns[0]]);
    if (!timestamp || publicProfileUrl(row[columns[1]]) !== original) return [];
    const status = columns[2] < 0 ? null : row[columns[2]];
    const captureStatus = /^[1-5]\d\d$/.test(status || '') ? status : null;
    const statusNote = captureStatus === '404' || captureStatus === '410'
      ? `; archived response reported HTTP ${captureStatus}, not proof of account deletion` : '';
    const clue = createClue({
      kind: 'archived_snapshot', epistemicState: 'observed', target: { handle, sourceId },
      payload: { originalUrl: original, archivedUrl: `https://web.archive.org/web/${row[columns[0]]}id_/${original}`,
        timestamp, source: 'Wayback CDX', tier: 'archive_capture', coverage: 'denominator unknown',
        label: `archived public capture — page as archived on ${timestamp}, not current state; archived trace only (deletion/rename status unknown)${statusNote}${overrideHost ? `; session-only sensitive-host override: ${overrideHost}` : ''}`,
        ...(captureStatus ? { captureStatus } : {}) },
      provenance: { sourceUrl, observedAt, extractionMethod: 'wayback_cdx', validFrom: timestamp,
        ...traceProvenance({ timestamp: row[columns[0]], original: row[columns[1]], statuscode: status }) },
    });
    if (clue) clue.payload.presentation = traceFields(clue);
    return clue ? [clue] : [];
  });
}

function parseIndexedResults(results, { handle, sourceId, observedAt, source, sourceUrl, sourceDomain, total, engine, profileUrl, originalUrl }) {
  if (!HANDLE.test(handle || '') || !Array.isArray(results) || !publicEvidenceUrl(sourceUrl)) return [];
  const returned = Math.min(results.length, MAX_INDEX_RESULTS);
  const coverage = Number.isSafeInteger(total) && total >= returned
    ? `${returned} results returned; index total ${total}; public/indexed only, never all`
    : `${returned} results returned; denominator unknown; public/indexed only, never all`;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mention = new RegExp(`(^|[^A-Za-z0-9._-])@?${escaped}(?![A-Za-z0-9._-])`, 'i');
  const allowedHosts = sourceDomain === 'x.com' ? ['x.com', 'twitter.com']
    : sourceDomain ? [sourceDomain] : null;
  return results.slice(0, MAX_INDEX_RESULTS).flatMap(item => {
    if (!item || !publicEvidenceUrl(item.url) || profileCaptureDeniedHost(new URL(item.url).hostname)) return [];
    const resultHost = new URL(item.url).hostname.toLowerCase().replace(/^www\./, '');
    if (allowedHosts && !allowedHosts.some(host => resultHost === host || resultHost.endsWith(`.${host}`))) return [];
    const excerpt = typeof item.snippet === 'string' ? item.snippet : '';
    const title = typeof item.title === 'string' ? item.title : '';
    if (!mention.test(`${title} ${excerpt}`)) return [];
    const escapedHandle = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const explicitAuthor = new RegExp(`(?:^|\\b)(?:author|posted|published|by)\\s*[:\\-]?\\s*@?${escapedHandle}(?![A-Za-z0-9._-])`, 'i')
      .test(`${title} ${excerpt}`);
    const url = new URL(item.url);
    const xPostAuthor = /^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname)
      && new RegExp(`^/@?${escapedHandle}/status/\\d+/?$`, 'i').test(url.pathname);
    const author = (typeof item.author === 'string' && item.author.replace(/^@/, '').toLowerCase() === handle.toLowerCase())
      || explicitAuthor || xPostAuthor;
    const clue = createClue({
      kind: author ? 'indexed_authored' : 'indexed_mention', epistemicState: 'extracted',
      target: { handle, sourceId }, payload: { url: item.url, source, tier: author ? 'explicit_author' : 'mention',
        label: `index-only, incomplete — ${author ? 'explicit author attribution' : 'mention'}; excerpt, not full text`,
        coverage, ...(excerpt.trim() ? { excerpt } : {}),
        ...(typeof item.timestamp === 'string' && Number.isFinite(Date.parse(item.timestamp))
          ? { timestamp: new Date(item.timestamp).toISOString() } : {}) },
      provenance: { sourceUrl, observedAt, extractionMethod: 'public_index',
        ...traceProvenance({ url: item.url, title, snippet: excerpt,
          author: typeof item.author === 'string' ? item.author : null,
          timestamp: typeof item.timestamp === 'string' ? item.timestamp : null }) },
    });
    if (clue) {
      const indexEngine = typeof engine === 'string' ? engine : item.engine;
      if (typeof indexEngine === 'string') {
        const cleanEngine = indexEngine.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 100);
        if (cleanEngine) clue.payload.engine = cleanEngine;
      }
      const profile = publicProfileUrl(originalUrl || profileUrl);
      if (profile) clue.payload.originalUrl = profile;
      const captureDate = validIso(item.captureDate);
      if (captureDate) clue.payload.captureDate = captureDate;
      clue.payload.presentation = traceFields(clue);
    }
    return clue ? [clue] : [];
  });
}

module.exports = { MAX_CAPTURES, MAX_INDEX_RESULTS, publicProfileUrl, publicEvidenceUrl, captureDate, parseCdx, parseIndexedResults };
