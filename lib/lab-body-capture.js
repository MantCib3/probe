'use strict';

const MAX_LAB_BODY_BYTES = 1024 * 1024;
const CAPTURE_TIMEOUT_MS = 10000;

function createLabBodyCapture({ captureAll = false, maxBytes = MAX_LAB_BODY_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_LAB_BODY_BYTES) {
    throw new TypeError('Invalid capture size');
  }
  let current = null;
  let selected = false;
  let requestInfo = null;
  let errorCode = null;
  let tls = null;
  const started = Date.now();
  const timings = {};
  let lookupAt = null;
  let connectedAt = null;
  let resolveCapture;
  const promise = new Promise(resolve => { resolveCapture = resolve; });

  function observeRequest(request) {
    if (!captureAll) return;
    requestInfo = { method: request.method, headers: request.getHeaders() };
    request.once('socket', socket => {
      socket.once('lookup', () => { lookupAt = Date.now(); timings.dnsMs = lookupAt - started; });
      socket.once('connect', () => {
        connectedAt = Date.now();
        timings.connectMs = lookupAt === null ? null : connectedAt - lookupAt;
      });
      socket.once('secureConnect', () => {
        timings.tlsMs = connectedAt === null ? null : Date.now() - connectedAt;
        const certificate = typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate() : null;
        tls = {
          authorized: socket.authorized === true,
          validFrom: certificate && certificate.valid_from || null,
          validTo: certificate && certificate.valid_to || null,
        };
      });
    });
  }

  function noteError(error) {
    if (captureAll) errorCode = error && (error.code || error.message) || 'unknown';
  }

  function observe(response) {
    if (current && !current.selected) { current.discarded = true; current.chunks = []; }
    const record = { response, chunks: [], bytes: 0, observedBytes: 0, ended: false, truncated: false, selected: false };
    current = record;
    if (captureAll) timings.firstByteMs = Date.now() - started;
    response.on('data', chunk => {
      if (record.discarded) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      record.observedBytes += bytes.length;
      const remaining = maxBytes - record.bytes;
      const retained = bytes.subarray(0, remaining);
      if (retained.length) record.chunks.push(retained);
      record.bytes += retained.length;
      if (retained.length !== bytes.length) {
        record.truncated = true;
        if (record.selected) response.destroy();
      }
    });
    response.once('end', () => { record.ended = true; finish(record); });
    response.once('close', () => finish(record));
    response.once('error', () => finish(record));
  }

  function finish(record) {
    if (!record.selected || record.finished) return;
    record.finished = true;
    clearTimeout(record.timer);
    resolveCapture({
      body: Buffer.concat(record.chunks),
      truncated: record.truncated,
      complete: record.ended && !record.truncated,
      statusCode: record.response.statusCode,
      contentType: record.response.headers['content-type'] || '',
      ...(captureAll ? {
        headers: record.response.headers,
        httpVersion: record.response.httpVersion || null,
        observedBytes: record.observedBytes,
        request: requestInfo,
        errorCode,
        tls,
        timings: { ...timings, totalMs: Date.now() - started },
      } : {}),
    });
  }

  function select(result) {
    if (selected) return;
    selected = true;
    if (!current || (!captureAll && !['found', 'unknown'].includes(result.status))) {
      if (current) { current.discarded = true; current.chunks = []; }
      resolveCapture(captureAll ? {
        body: Buffer.alloc(0), truncated: false, complete: false, observedBytes: 0,
        statusCode: 0, contentType: '', headers: {}, httpVersion: null,
        request: requestInfo, errorCode, tls, timings: { ...timings, totalMs: Date.now() - started },
      } : null);
      return;
    }
    current.selected = true;
    if (current.ended || current.response.destroyed) return finish(current);
    current.timer = setTimeout(() => current.response.destroy(), CAPTURE_TIMEOUT_MS);
    if (current.truncated) current.response.destroy();
  }

  return { observe, observeRequest, noteError, select, promise };
}

module.exports = { createLabBodyCapture, MAX_LAB_BODY_BYTES, CAPTURE_TIMEOUT_MS };
