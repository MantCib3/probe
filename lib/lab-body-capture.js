'use strict';

const MAX_LAB_BODY_BYTES = 1024 * 1024;
const CAPTURE_TIMEOUT_MS = 10000;

function createLabBodyCapture() {
  let current = null;
  let selected = false;
  let resolveCapture;
  const promise = new Promise(resolve => { resolveCapture = resolve; });

  function observe(response) {
    if (current && !current.selected) { current.discarded = true; current.chunks = []; }
    const record = { response, chunks: [], bytes: 0, ended: false, truncated: false, selected: false };
    current = record;
    response.on('data', chunk => {
      if (record.discarded) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const remaining = MAX_LAB_BODY_BYTES - record.bytes;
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
    });
  }

  function select(result) {
    if (selected) return;
    selected = true;
    if (!current || !['found', 'unknown'].includes(result.status)) {
      if (current) { current.discarded = true; current.chunks = []; }
      resolveCapture(null);
      return;
    }
    current.selected = true;
    if (current.ended || current.response.destroyed) return finish(current);
    current.timer = setTimeout(() => current.response.destroy(), CAPTURE_TIMEOUT_MS);
    if (current.truncated) current.response.destroy();
  }

  return { observe, select, promise };
}

module.exports = { createLabBodyCapture, MAX_LAB_BODY_BYTES, CAPTURE_TIMEOUT_MS };
