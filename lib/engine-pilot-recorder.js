'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { classifyObservation, fieldInventory, instanceFacts } = require('./engine-pilot-observation');
const { classifyHttpStatus, readLedger } = require('./engine-ledger');

const RESPONSE_HEADER = /^(content-type|content-length|server|via|cache-control|age|etag|expires|retry-after|location|cf-ray|cf-cache-status|x-cache|x-served-by|x-sucuri-id|x-akamai-transformed|x-amzn-waf-action|x-waf-[a-z0-9-]+|x-ratelimit-[a-z0-9-]+|ratelimit-[a-z0-9-]+)$/i;

function isWithin(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function checkedLogPath(filePath, roots) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) ||
      !Array.isArray(roots) || !roots.length) {
    throw new TypeError('Observation log needs an absolute private path and worktree roots');
  }
  const directory = fs.realpathSync(path.dirname(filePath));
  if (roots.some(root => isWithin(fs.realpathSync(root), directory))) {
    throw new Error('Observation log must be outside all worktrees');
  }
  return path.join(directory, path.basename(filePath));
}

function initializeObservationLog(filePath, roots) {
  const file = checkedLogPath(filePath, roots);
  let descriptor;
  try { descriptor = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!fs.lstatSync(file).isFile()) throw new Error('Observation log is not a regular file');
    return false;
  }
  try { fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  return true;
}

function safeResponseHeaders(headers) {
  const result = {};
  for (const [rawName, value] of Object.entries(headers || {})) {
    const name = rawName.toLowerCase();
    if (name === 'set-cookie') {
      const cookies = Array.isArray(value) ? value : [value];
      result['set-cookie-names'] = cookies.map(cookie => String(cookie).split('=', 1)[0].trim())
        .filter(name => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name));
    } else if (RESPONSE_HEADER.test(name)) {
      result[name] = Array.isArray(value) ? value.map(String) : String(value);
    }
  }
  return result;
}

function appendObservation(file, record) {
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
    throw new Error('Observation log is missing or not a regular file');
  }
  const lock = `${file}.lock`;
  const descriptor = fs.openSync(lock, 'wx', 0o600);
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const previous = JSON.parse(line);
      if (previous.attemptId === record.attemptId) throw new Error('Duplicate observation attempt');
    }
    const output = fs.openSync(file, 'a', 0o600);
    try {
      fs.writeSync(output, `${JSON.stringify(record)}\n`, null, 'utf8');
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function redirectInfo(requestUrl, statusCode, location) {
  if (statusCode < 300 || statusCode >= 400 || !location) return [];
  let source;
  let target;
  try { source = new URL(requestUrl); target = new URL(location, source); }
  catch (error) { return [{ statusCode, valid: false }]; }
  return [{
    statusCode,
    valid: true,
    sameOrigin: source.origin === target.origin,
    wwwChanged: source.hostname.replace(/^www\./, '') === target.hostname.replace(/^www\./, '') &&
      source.hostname !== target.hostname,
    trailingSlashChanged: source.pathname.replace(/\/$/, '') === target.pathname.replace(/\/$/, '') &&
      source.pathname !== target.pathname,
    pathCaseChanged: source.pathname.toLowerCase() === target.pathname.toLowerCase() &&
      source.pathname !== target.pathname,
    schemeChanged: source.protocol !== target.protocol,
  }];
}

function createRecorder({ logPath, ledgerPath, roots, store, site, step, networkPath }) {
  const file = checkedLogPath(logPath, roots);
  if (!store || typeof store.save !== 'function' || !site || !site.engineId ||
      !['full', 'found-only'].includes(site.engineMode) ||
      !['B1', 'B2', 'C', 'HTML-PROBE', 'BULK', 'PIVOT', 'PIVOT-FULL'].includes(step) ||
      !['local', 'production', 'github-actions', 'unknown'].includes(networkPath)) {
    throw new TypeError('Invalid pilot capture configuration');
  }
  return ({ result, capture, reservation, requestUrl, pathTemplate, pageKind, diagnosticReason }) => {
    if (!reservation || !['primary', 'alternate', 'other'].includes(pageKind) ||
        typeof requestUrl !== 'string' || typeof pathTemplate !== 'string') {
      throw new TypeError('Invalid pilot capture request');
    }
    const events = readLedger(ledgerPath);
    const attempt = events.find(event =>
      event.eventType === 'attempt' && event.attemptId === (reservation && reservation.attemptId));
    if (!attempt || attempt.instanceId !== site.engineInstanceId || attempt.engineId !== site.engineId ||
        events.some(event => event.eventType === 'outcome' && event.attemptId === attempt.attemptId) ||
        attempt.runId !== reservation.runId || attempt.operation !== reservation.operation ||
        attempt.round !== reservation.round || attempt.controlSlot !== reservation.controlSlot ||
        !capture || !Buffer.isBuffer(capture.body)) {
      throw new Error('Capture does not match a pending engine attempt');
    }
    const bodyInfo = store.save(attempt.attemptId, capture.body, {
      complete: capture.complete, observedBytes: capture.observedBytes,
    });
    const headers = safeResponseHeaders(capture.headers);
    const classification = classifyObservation({
      statusCode: Number(capture.statusCode) || 0, headers, body: capture.body,
      verdict: result.status, reasonCodes: result.reasonCodes || [],
      truncated: bodyInfo.truncated || capture.truncated, requestUrl, errorCode: capture.errorCode,
    });
    const record = {
      schemaVersion: 1,
      attemptId: attempt.attemptId,
      runId: attempt.runId,
      instanceId: attempt.instanceId,
      engineId: attempt.engineId,
      mode: site.engineMode,
      egressPath: 'free',
      step,
      round: attempt.round,
      operation: attempt.operation,
      timestamp: attempt.timestamp,
      networkPath,
      pageKind,
      request: { ...capture.request, pathTemplate },
      response: {
        statusCode: Number(capture.statusCode) || 0,
        statusClass: capture.errorCode === 'local_failure' ? 'local_failure'
          : ['challenge', 'captcha'].includes(classification.type) ? 'challenge'
            : classifyHttpStatus(Number(capture.statusCode) || 0),
        headers,
        httpVersion: capture.httpVersion,
        body: bodyInfo,
      },
      redirectChain: redirectInfo(requestUrl, Number(capture.statusCode) || 0, headers.location),
      timing: capture.timings,
      tls: capture.tls || null,
      totalMs: capture.timings.totalMs,
      errorCode: capture.errorCode,
      verdict: result.status,
      reasonCodes: result.reasonCodes || [],
      ...((attempt.operation === 'positive' && (result.reasonCodes || []).some(reason =>
        ['engine_json_identity_missing', 'engine_identity_unproven', 'username_format_incompatible'].includes(reason)))
        ? { positiveReason: result.reasonCodes.find(reason =>
          ['engine_json_identity_missing', 'engine_identity_unproven', 'username_format_incompatible'].includes(reason)) }
        : {}),
      classification,
      bodyComplete: bodyInfo.complete,
      inventory: fieldInventory({ body: capture.body, contentType: capture.contentType }),
      facts: { ...instanceFacts({ body: capture.body, headers }), httpVersion: capture.httpVersion || 'unknown',
        certificateValid: capture.tls ? capture.tls.authorized : null },
      ...(diagnosticReason ? { diagnosticReason } : {}),
    };
    appendObservation(file, record);
  };
}

function createPilotRecorder({ site, pageKind, ...configuration }) {
  const record = createRecorder({ ...configuration, site });
  const template = site.apiUrl || site.checkUrl || site.url;
  if (typeof template !== 'string' || template.split('{}').length !== 2 ||
      !['primary', 'alternate', 'other'].includes(pageKind)) {
    throw new Error('Engine capture needs one username token in its request template');
  }
  const templateUrl = new URL(template);
  const pathTemplate = `${templateUrl.pathname}${templateUrl.search}`.replace(/%7B%7D/ig, '{username}');
  return ({ result, capture, control, options }) => record({
    result, capture, reservation: options.reservation,
    requestUrl: template.replace('{}', encodeURIComponent(control.handle)), pathTemplate, pageKind,
    diagnosticReason: options.diagnosticReason,
  });
}

function createRobotsRecorder(configuration) {
  const record = createRecorder(configuration);
  return ({ result, capture, reservation, requestUrl, diagnosticReason }) => {
    let pathTemplate = '/robots.txt';
    try {
      const url = new URL(requestUrl);
      pathTemplate = `${url.pathname}${url.search}`;
    } catch (error) {
      if (capture.errorCode !== 'local_failure') throw error;
    }
    return record({ result, capture, reservation, requestUrl,
      pathTemplate, pageKind: 'other', diagnosticReason });
  };
}

module.exports = { createPilotRecorder, createRobotsRecorder, initializeObservationLog, safeResponseHeaders };
