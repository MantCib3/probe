'use strict';

const dns = require('node:dns').promises;
const { isPrivateHost } = require('../net-guard');
const { classify, redirectRetainsProfileIdentity } = require('../classifier');
const { withProfile } = require('../probe-engine');
const { MAX_BODY } = require('../config');
const { MAX_REDIRECT_HOPS, MAX_PROVIDER_REQUESTS, paidTargetTemplate, isApprovedTargetHost } = require('./config');
const { registrableDomain } = require('../registrable-domain');
const usernameRules = require('../../username-rules');
const { problem } = require('./store');
const { validateScreenshot } = require('../credit-capture');
const MAX_RESPONSE = 8 * 1024 * 1024;
const PAID_MAX_BODY = 512 * 1024;
// Safety ceiling only for paid capture decode (not a functional cap).
// Zyte itself may truncate the returned body; that limitation is
// recorded, not treated as a complete page.
const CAPTURE_READ_SAFETY_CEILING = 10 * 1024 * 1024;
const DIAGNOSTIC_CODES = new Set([
  'paid_transport_guard', 'paid_integrity_guard', 'paid_dns_guard', 'paid_host_guard', 'provider_json_invalid',
  'attempt_authorization_required', 'provider_response_too_large', 'provider_target_status_missing',
  'provider_target_headers_missing', 'provider_target_body_missing', 'provider_attempt_identity_mismatch',
]);

function failureCode(error) {
  if (DIAGNOSTIC_CODES.has(error.publicCode)) return error.publicCode;
  if (error instanceof SyntaxError) return 'provider_json_invalid';
  if (['AbortError', 'TimeoutError'].includes(error.name)) return 'provider_timeout';
  return 'provider_processing_failed';
}

function targetFor(site, username, rate) {
  if (!site || typeof username !== 'string' || !/^[A-Za-z0-9_.-]{1,50}$/.test(username) ||
      usernameRules.incompatibleReason(site, username)) throw problem('invalid_source_username', 400);
  if (rate.sourceId && site.sourceId !== rate.sourceId) throw problem('paid_integrity_guard');
  const template = paidTargetTemplate(site);
  if (!template || !template.includes('{}')) {
    throw problem('unsupported_paid_source', 400);
  }
  const url = new URL(template.replaceAll('{}', encodeURIComponent(username)));
  assertUrl(url, site, rate);
  return url.href;
}
function assertUrl(url, site, rate) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      isPrivateHost(url.hostname) || !isApprovedTargetHost(site, url.hostname, rate.hosts)) {
    throw problem('paid_host_guard', 400);
  }
}
function safeRedirectTarget(location, currentTarget, rootHost, rate) {
  let target;
  try { target = new URL(location, currentTarget); } catch (_) { return { reason: 'redirect_invalid' }; }
  if (target.protocol !== 'https:' || target.username || target.password || target.port ||
      isPrivateHost(target.hostname)) return { reason: 'redirect_unsafe_target' };
  if (registrableDomain(target.hostname) !== registrableDomain(rootHost)) {
    return { reason: 'redirect_cross_site' };
  }
  if (!Number.isInteger(rate.maxRequests) || rate.maxRequests < 2) {
    return { reason: 'redirect_not_enabled' };
  }
  return { target: target.href };
}
async function assertPublic(url) {
  // The remote browser resolves separately. Fixed operator-approved catalog hosts,
  // no client URL/headers, plus local DNS vetting; redirect bodies remain untrusted.
  const addresses = await dns.lookup(url.hostname, { all: true });
  if (!addresses.length) throw problem('paid_dns_guard', 400);
  for (const address of addresses) if (isPrivateHost(address.address)) throw problem('paid_dns_guard', 400);
}
// Provider envelope cap truncates rather than throws: the caller
// decides whether the truncated envelope is still usable (a JSON
// envelope cut mid-value will fail parsing and refund, not leak).
async function responseBytes(response, limit) {
  const parts = [];
  let length = 0;
  let truncated = false;
  for await (const part of response.body) {
    if (length >= limit) { truncated = true; break; }
    const room = limit - length;
    parts.push(Buffer.from(part.length > room ? part.subarray(0, room) : part));
    length += Math.min(part.length, room);
    if (part.length > room) { truncated = true; break; }
  }
  if (truncated) {
    try { await response.body?.cancel?.(); } catch (_) { /* already closed */ }
  }
  const bytes = Buffer.concat(parts);
  bytes.truncated = truncated;
  return bytes;
}
function captureSignal(options = {}, deadlineMs = 65000) {
  const timeout = AbortSignal.timeout(Math.max(1, deadlineMs));
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}
function screenshotBody(browserHtml, limitBytes) {
  const limit = limitBytes || CAPTURE_READ_SAFETY_CEILING;
  if (typeof browserHtml !== 'string') return { body: '', truncated: false };
  const bytes = Buffer.from(browserHtml, 'utf8');
  return { body: bytes.subarray(0, limit).toString('utf8'),
    truncated: bytes.length > limit };
}
async function readHttpProviderData(response, bodyLimit) {
  if (!response.body) throw problem('provider_target_body_missing', 502);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const data = {};
  const keys = new Set();
  const encodedLimit = Math.ceil(bodyLimit / 3) * 4;
  const maxFieldChars = 256 * 1024;
  let state = 'start';
  let key = '';
  let token = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let body = '';
  let bodyLength = 0;
  let bodyPadding = false;
  let paddingCount = 0;
  let bodyTruncated = false;
  let totalBytes = 0;
  function finishValue() {
    if (!key || Object.hasOwn(data, key)) throw problem('provider_json_invalid', 502);
    try { data[key] = JSON.parse(token); } catch (_) { throw problem('provider_json_invalid', 502); }
    key = '';
    token = '';
    state = 'after_value';
  }
  function consume(text) {
    for (const char of text) {
      if (state === 'start') {
        if (/\s/.test(char)) continue;
        if (char !== '{') throw problem('provider_json_invalid', 502);
        state = 'key_or_end';
      } else if (state === 'key_or_end') {
        if (/\s/.test(char)) continue;
        if (char === '}') { state = 'end'; continue; }
        if (char !== '"') throw problem('provider_json_invalid', 502);
        token = '"';
        escaped = false;
        state = 'key';
      } else if (state === 'key') {
        token += char;
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') {
          try { key = JSON.parse(token); } catch (_) { throw problem('provider_json_invalid', 502); }
          if (keys.has(key)) throw problem('provider_json_invalid', 502);
          keys.add(key);
          token = '';
          state = 'colon';
        }
        if (token.length > 256) throw problem('provider_json_invalid', 502);
      } else if (state === 'colon') {
        if (/\s/.test(char)) continue;
        if (char !== ':') throw problem('provider_json_invalid', 502);
        state = 'value_start';
      } else if (state === 'value_start') {
        if (/\s/.test(char)) continue;
        if (key === 'httpResponseBody' && char === '"') {
          body = '';
          bodyLength = 0;
          bodyPadding = false;
          paddingCount = 0;
          state = 'body';
        } else if (char === '"') {
          token = '"';
          escaped = false;
          state = 'string_value';
        } else {
          token = char;
          depth = char === '{' || char === '[' ? 1 : 0;
          inString = false;
          escaped = false;
          state = 'raw_value';
        }
      } else if (state === 'body') {
        if (char === '"') {
          if (bodyLength % 4 !== 0) throw problem('provider_target_body_missing', 502);
          data.httpResponseBody = body;
          data.httpResponseBodyTruncated = bodyTruncated;
          key = '';
          state = 'after_value';
        } else {
          if (!/[A-Za-z0-9+/=]/.test(char)) throw problem('provider_target_body_missing', 502);
          if (char === '=') {
            bodyPadding = true;
            paddingCount++;
            if (paddingCount > 2) throw problem('provider_target_body_missing', 502);
          } else if (bodyPadding) {
            throw problem('provider_target_body_missing', 502);
          }
          bodyLength++;
          if (bodyLength <= encodedLimit) body += char;
          else bodyTruncated = true;
        }
      } else if (state === 'string_value') {
        token += char;
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') finishValue();
        if (token.length > maxFieldChars) throw problem('provider_response_too_large', 502);
      } else if (state === 'raw_value') {
        if (depth === 0 && !inString && (char === ',' || char === '}' || /\s/.test(char))) {
          finishValue();
          if (char === ',') state = 'key_or_end';
          else if (char === '}') state = 'end';
        } else {
          token += char;
          if (inString) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
          } else if (char === '"') inString = true;
          else if (char === '{' || char === '[') depth++;
          else if (char === '}' || char === ']') {
            depth--;
            if (depth < 0) throw problem('provider_json_invalid', 502);
            if (depth === 0) finishValue();
          }
          if (token.length > maxFieldChars) throw problem('provider_response_too_large', 502);
        }
      } else if (state === 'after_value') {
        if (/\s/.test(char)) continue;
        if (char === ',') state = 'key_or_end';
        else if (char === '}') state = 'end';
        else throw problem('provider_json_invalid', 502);
      } else if (state === 'end' && !/\s/.test(char)) {
        throw problem('provider_json_invalid', 502);
      }
    }
  }
  try {
    for await (const chunk of response.body) {
      totalBytes += chunk.length;
      // Envelope cap truncates the body field (already bounded in
      // memory) instead of throwing away an otherwise usable
      // response; trailing identity fields are still parsed. The
      // wall-clock signal bounds how long this can stream.
      if (totalBytes > MAX_RESPONSE) bodyTruncated = true;
      consume(decoder.decode(chunk, { stream: true }));
    }
    consume(decoder.decode());
  } catch (error) {
    // An oversized envelope that is not a usable body-bearing
    // response keeps the too-large diagnostic.
    if (totalBytes > MAX_RESPONSE && error.publicCode === 'provider_json_invalid') {
      throw problem('provider_response_too_large', 502);
    }
    if (error.publicCode || ['AbortError', 'TimeoutError'].includes(error.name)) throw error;
    throw problem('provider_json_invalid', 502);
  }
  if (state !== 'end') throw problem('provider_json_invalid', 502);
  data.httpResponseBodyTruncated = bodyTruncated;
  return data;
}
function decodeHttpBodyPrefix(value, limit) {
  if (typeof value !== 'string' || value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw problem('provider_target_body_missing', 502);
  const encodedLimit = Math.ceil(limit / 3) * 4;
  const prefix = value.slice(0, encodedLimit);
  return {
    bytes: Buffer.from(prefix, 'base64').subarray(0, limit),
    incomplete: value.length > prefix.length,
  };
}
function classifyResponse(site, username, target, rate, data) {
  const fetched = new URL(data.url);
  const original = new URL(target);
  const sameSite = registrableDomain(fetched.hostname) === registrableDomain(original.hostname);
  if (fetched.protocol !== 'https:' || fetched.username || fetched.password || fetched.port ||
      isPrivateHost(fetched.hostname) ||
      (!isApprovedTargetHost(site, fetched.hostname, rate.hosts) && !(rate.maxRequests > 1 && sameSite))) {
    throw problem('paid_host_guard', 400);
  }
  const status = data.statusCode;
  if (!Number.isInteger(status) || status < 100 || status > 599) throw problem('provider_target_status_missing', 502);
  if (fetched.href !== target && !redirectRetainsProfileIdentity(target, fetched.href, username)) {
    return { status: 'unknown', reasonCodes: ['redirect_profile_identity_lost'], source: site.name, url: target };
  }
  const headers = {};
  if (!Array.isArray(data.httpResponseHeaders)) throw problem('provider_target_headers_missing', 502);
  for (const header of data.httpResponseHeaders) {
    if (typeof header.name === 'string' && typeof header.value === 'string' &&
        ['content-type','location'].includes(header.name.toLowerCase())) headers[header.name.toLowerCase()] = header.value.slice(0, 2048);
  }
  let bytes;
  const bodyLimit = rate.maxRequests > 1 ? PAID_MAX_BODY : MAX_BODY;
  let incomplete;
  if (rate.mode === 'browser') {
    if (typeof data.browserHtml !== 'string') throw problem('provider_target_body_missing', 502);
    const fullBody = Buffer.from(data.browserHtml);
    bytes = fullBody.subarray(0, bodyLimit);
    incomplete = fullBody.length >= bodyLimit;
  } else {
    const decoded = decodeHttpBodyPrefix(data.httpResponseBody, bodyLimit);
    bytes = decoded.bytes;
    incomplete = decoded.incomplete || data.httpResponseBodyTruncated === true || bytes.length >= bodyLimit;
  }
  const body = bytes.toString('utf8');
  const result = classify(site, username, target, status, headers, body,
    rate.mode === 'browser' ? 'browser' : 'http', incomplete, site.expectedStatus);
  return withProfile(result, site, username, body, headers['content-type'] || '', fetched.href);
}
function responseHeaders(data) {
  if (!Array.isArray(data.httpResponseHeaders)) throw problem('provider_target_headers_missing', 502);
  const headers = {};
  for (const header of data.httpResponseHeaders) {
    if (typeof header.name === 'string' && typeof header.value === 'string' &&
        ['content-type', 'location'].includes(header.name.toLowerCase())) {
      headers[header.name.toLowerCase()] = header.value.slice(0, 2048);
    }
  }
  return headers;
}
function unknownResult(site, reason) {
  return { status: 'unknown', reasonCodes: [reason], source: site.name };
}
function labBodyFor(data, rate, result) {
  if (!['found', 'unknown'].includes(result.status)) return null;
  let bytes;
  let truncated = false;
  if (rate.mode === 'browser') {
    if (typeof data.browserHtml !== 'string') throw problem('provider_target_body_missing', 502);
    bytes = Buffer.from(data.browserHtml, 'utf8');
  } else {
    if (typeof data.httpResponseBody !== 'string') throw problem('provider_target_body_missing', 502);
    bytes = Buffer.from(data.httpResponseBody, 'base64');
    truncated = data.httpResponseBodyTruncated === true;
  }
  truncated ||= bytes.length > PAID_MAX_BODY;
  return {
    body: bytes.subarray(0, PAID_MAX_BODY),
    truncated,
    complete: !truncated,
    statusCode: data.statusCode,
    contentType: responseHeaders(data)['content-type'] || '',
  };
}
async function execute(job, site, key, fetchImpl = fetch, publicCheck = assertPublic, authorizeAttempt, recordAttemptResponse, options = {}) {
  const rate = job.rate;
  let called = false;
  let providerRef = null;
  let providerStatus = null;
  let targetStatus = null;
  let stage = 'pre_dispatch';
  let currentHop = null;
  let currentHopRecorded = false;
  async function recordResponse(evidence) {
    if (!recordAttemptResponse) return;
    await recordAttemptResponse(evidence);
    if (evidence.hop === currentHop) currentHopRecorded = true;
  }
  try {
    if (!['http', 'browser'].includes(rate.mode) ||
        (rate.ipType !== undefined && !['datacenter', 'residential'].includes(rate.ipType)) ||
        (rate.maxRequests !== undefined &&
          (!Number.isInteger(rate.maxRequests) || rate.maxRequests < 1 || rate.maxRequests > MAX_PROVIDER_REQUESTS))) {
      throw problem('paid_transport_guard', 400);
    }
    const target = targetFor(site, job.username, rate);
    if (target !== job.target_url || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(job.attempt_id || '')) {
      throw problem('paid_integrity_guard');
    }
    const attempt = job.attempt_id;
    if (typeof authorizeAttempt !== 'function') throw problem('attempt_authorization_required', 403);
    const maxRequests = rate.maxRequests || 1;
    const rootHost = new URL(target).hostname;
    const visited = new Set();
    let requestTarget = target;
    for (let hop = 0; hop < maxRequests; hop++) {
      if (visited.has(requestTarget)) return { state: 'response', providerStatus, targetStatus, providerRef,
        result: unknownResult(site, 'redirect_loop') };
      visited.add(requestTarget);
      await publicCheck(new URL(requestTarget));
      const request = rate.mode === 'browser'
        ? { url: requestTarget, browserHtml: true, httpResponseHeaders: true, followRedirect: false,
          requestHeaders: { referer: 'https://usernameprobe.com/' } }
        : { url: requestTarget, httpResponseBody: true, httpResponseHeaders: true, followRedirect: false,
          customHttpRequestHeaders: Object.entries(site.requestAdapter?.headers || {
            'User-Agent': 'PROBE/1.0 (+https://usernameprobe.com/; username research)',
          }).map(([name, value]) => ({ name, value })) };
      if (rate.ipType !== undefined) request.ipType = rate.ipType;
      request.echoData = { probeAttempt: attempt, ...(maxRequests > 1 ? { probeHop: hop } : {}) };
      const requestBody = JSON.stringify(request);
      await authorizeAttempt({
        hop,
        domain: new URL(requestTarget).hostname,
        pricing: {
          mode: rate.mode,
          ipType: request.ipType || 'automatic',
          features: rate.mode === 'http'
            ? ['httpResponseBody', 'httpResponseHeaders', 'customHttpRequestHeaders']
            : ['browserHtml', 'httpResponseHeaders', 'requestHeaders'],
        },
        requestBytes: Buffer.byteLength(requestBody),
      });
      called = true;
      currentHop = hop;
      currentHopRecorded = false;
      providerRef = null;
      providerStatus = null;
      targetStatus = null;
      stage = 'transport';
      const response = await fetchImpl('https://api.zyte.com/v1/extract', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(65000),
        headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`, 'Content-Type': 'application/json' },
        body: requestBody,
      });
      providerRef = (response.headers.get('request-id') || response.headers.get('x-request-id'))?.slice(0, 256) || null;
      providerStatus = response.status;
      if (response.status !== 200) {
        await response.body?.cancel();
        await recordResponse({ hop, state: 'provider_error', providerRef, providerStatus, targetStatus: null });
        return { state: 'provider_error', providerStatus, providerRef,
          diagnostic: { stage: 'provider', code: response.status === 451 ? 'provider_policy_restriction' : 'provider_http_failure' },
          result: { status: 'unknown', reasonCodes: ['provider_http_failure'], source: site.name } };
      }
      stage = 'decode';
      const data = rate.mode === 'http'
        ? await readHttpProviderData(response, options.captureLabBody === true || rate.maxRequests > 1 ? PAID_MAX_BODY : MAX_BODY)
        : JSON.parse((await responseBytes(response, MAX_RESPONSE)).toString('utf8'));
      if (Number.isInteger(data.statusCode) && data.statusCode >= 100 && data.statusCode <= 599) targetStatus = data.statusCode;
      const echoMatches = data.echoData?.probeAttempt === attempt &&
        (maxRequests === 1 || data.echoData?.probeHop === hop);
      let responseUrl;
      try { responseUrl = new URL(data.url).href; } catch (_) { responseUrl = null; }
      if (!echoMatches || responseUrl !== new URL(requestTarget).href ||
          !Number.isInteger(targetStatus)) {
        await recordResponse({ hop, state: 'uncertain', providerRef, providerStatus, targetStatus });
        throw problem('provider_attempt_identity_mismatch', 502);
      }
      stage = 'classify';
      const headers = responseHeaders(data);
      const isRedirect = [301, 302, 303, 307, 308].includes(targetStatus);
      if (isRedirect) {
        await recordResponse({ hop, state: 'response', providerRef, providerStatus, targetStatus });
        const redirectOutcome = reason => {
          const result = unknownResult(site, reason);
          const outcome = { state: 'response', providerStatus, targetStatus, providerRef, result };
          if (options.captureLabBody === true) {
            if ((rate.mode === 'http' && typeof data.httpResponseBody !== 'string') ||
                (rate.mode === 'browser' && typeof data.browserHtml !== 'string')) {
              outcome.labBodyError = 'provider_target_body_missing';
            } else {
              outcome.labBody = labBodyFor(data, rate, result);
            }
          }
          return outcome;
        };
        const location = headers.location;
        if (!location) return redirectOutcome('redirect_location_missing');
        if (hop >= Math.min(MAX_REDIRECT_HOPS, maxRequests - 1)) {
          return redirectOutcome('redirect_limit');
        }
        const redirected = safeRedirectTarget(location, requestTarget, rootHost, rate);
        if (!redirected.target) return redirectOutcome(redirected.reason);
        if (visited.has(redirected.target)) return redirectOutcome('redirect_loop');
        requestTarget = redirected.target;
        continue;
      }
      const result = classifyResponse(site, job.username, target, rate, data);
      await recordResponse({ hop, state: 'response', providerRef, providerStatus, targetStatus });
      return { state: 'response', providerStatus: 200, targetStatus, providerRef, result,
        ...(options.captureLabBody === true ? { labBody: labBodyFor(data, rate, result) } : {}) };
    }
    return { state: 'response', providerStatus, targetStatus, providerRef,
      result: unknownResult(site, 'redirect_limit') };
  } catch (error) {
    if (called && typeof recordAttemptResponse === 'function' &&
        Number.isInteger(currentHop) && !currentHopRecorded) {
      try {
        await recordResponse({ hop: currentHop, state: 'uncertain', providerRef, providerStatus, targetStatus });
      } catch (_) {
        console.error('[billing:zyte] per-request outcome could not be recorded; reconciliation remains required.');
      }
    }
    const code = failureCode(error);
    console.error(`[billing:zyte] ${stage}: ${code}; details withheld, no automatic retry.`);
    return { state: called ? 'uncertain' : 'probe_error',
      providerRef, providerStatus, targetStatus, diagnostic: { stage, code },
      result: { status: 'unknown', source: site?.name || job.source,
        reasonCodes: [called ? 'provider_outcome_uncertain' : 'paid_integrity_guard', code] } };
  }
}
// HTML-returning Zyte fetch for prepaid metadata capture (Part B).
// Reuses the same guards as execute(): catalogue-bound target, DNS and
// host checks, bounded same-site redirects. Body decoded to the
// editable paid read limit with a 512 KiB metadata floor (head tags),
// backstopped by the 10 MiB safety ceiling; provider envelope read
// stays at the ceiling so identity checks never fail on size. It creates
// no job or attempt record, so usage-allocation cannot allocate these
// requests to postpaid customers (customer allocation requires a job);
// the operator manifest must classify them probe_absorbed.
const CAPTURE_METADATA_FLOOR_BYTES = 512 * 1024;
async function fetchCaptureHtml(site, username, rate, key, fetchImpl = fetch, publicCheck = assertPublic, limitBytes = null, options = {}) {
  const bodyLimit = Math.max(limitBytes || CAPTURE_READ_SAFETY_CEILING, CAPTURE_METADATA_FLOOR_BYTES);
  if (rate.mode !== 'http') throw problem('capture_zyte_mode_unsupported', 400);
  const target = targetFor(site, username, rate);
  const rootHost = new URL(target).hostname;
  const visited = new Set();
  let requestTarget = target;
  // Honour the rate's authorised request count, capped at 2 billable
  // Zyte requests by tiered pricing (2 credits).
  const maxRequests = Math.min(
    Number.isInteger(rate.maxRequests) && rate.maxRequests >= 1 ? rate.maxRequests : 2, 2);
  const deadline = Date.now() + (options.deadlineMs || 75000);
  for (let hop = 0; hop < maxRequests; hop++) {
    if (options.signal?.aborted) throw problem('capture_client_disconnected', 499);
    if (Date.now() >= deadline) throw problem('capture_timeout', 504);
    if (visited.has(requestTarget)) throw problem('capture_redirect_loop', 502);
    visited.add(requestTarget);
    await publicCheck(new URL(requestTarget));
    const attempt = require('node:crypto').randomUUID();
    const request = { url: requestTarget, httpResponseBody: true, httpResponseHeaders: true,
      followRedirect: false,
      customHttpRequestHeaders: Object.entries(site.requestAdapter?.headers || {
        'User-Agent': 'PROBE/1.0 (+https://usernameprobe.com/; username research)',
      }).map(([name, value]) => ({ name, value })),
      echoData: { probeCapture: attempt } };
    if (rate.ipType !== undefined) request.ipType = rate.ipType;
    const response = await fetchImpl('https://api.zyte.com/v1/extract', {
      method: 'POST', redirect: 'error',
      signal: captureSignal(options, Math.min(65000, deadline - Date.now())),
      headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
        'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw problem('capture_provider_failed', 502);
    }
    const data = await readHttpProviderData(response, CAPTURE_READ_SAFETY_CEILING);
    if (data.echoData?.probeCapture !== attempt || data.url !== requestTarget ||
        !Number.isInteger(data.statusCode)) {
      throw problem('capture_provider_identity_mismatch', 502);
    }
    const headers = responseHeaders(data);
    if ([301, 302, 303, 307, 308].includes(data.statusCode)) {
      if (hop + 1 >= maxRequests) throw problem('capture_redirect_limit', 502);
      const redirected = safeRedirectTarget(headers.location, requestTarget, rootHost,
        { ...rate, maxRequests });
      if (!redirected.target) throw problem('capture_redirect_unsafe', 502);
      requestTarget = redirected.target;
      continue;
    }
    const decoded = decodeHttpBodyPrefix(data.httpResponseBody, bodyLimit);
    return { status: data.statusCode, headers, body: decoded.bytes.toString('utf8'),
      url: requestTarget,
      truncated: decoded.incomplete || data.httpResponseBodyTruncated === true };
  }
  throw problem('capture_redirect_limit', 502);
}
// Screenshot via Zyte browser request (Part C). No local browser;
// chromiumStealth stays null. Cost basis (verified 11 Dec 2026,
// zyte.com/pricing via published rate tables): browser request
// $1.01-$16.08 per 1,000 by site tier plus screenshot $1.34 per
// 1,000, i.e. about $0.0024-$0.0174 per screenshot. Charged as a
// hard capture (2 credits, approved by operator 12 Dec 2026).
async function fetchCaptureScreenshot(site, username, rate, key, fetchImpl = fetch, publicCheck = assertPublic, limitBytes = null, options = {}) {
  const target = targetFor(site, username, rate);
  await publicCheck(new URL(target));
  const attempt = require('node:crypto').randomUUID();
  const request = { url: target, browserHtml: true, screenshot: true,
    screenshotOptions: { format: 'jpeg', fullPage: false },
    viewport: { width: 1280, height: 900 },
    httpResponseHeaders: true, followRedirect: false,
    echoData: { probeCapture: attempt } };
  if (rate.ipType !== undefined) request.ipType = rate.ipType;
  const response = await fetchImpl('https://api.zyte.com/v1/extract', {
    method: 'POST', redirect: 'error', signal: captureSignal(options, options.deadlineMs || 65000),
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
      'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw problem('capture_provider_failed', 502);
  }
  const data = JSON.parse((await responseBytes(response, MAX_RESPONSE)).toString('utf8'));
  if (data.echoData?.probeCapture !== attempt || data.url !== target ||
      !Number.isInteger(data.statusCode)) {
    throw problem('capture_provider_identity_mismatch', 502);
  }
  if (typeof data.screenshot !== 'string' || !data.screenshot) {
    throw problem('capture_screenshot_missing', 502);
  }
  validateScreenshot(data.screenshot);
  const page = screenshotBody(data.browserHtml, limitBytes);
  return { status: data.statusCode, headers: responseHeaders(data),
    body: page.body, truncated: page.truncated,
    screenshot: data.screenshot, mimeType: 'image/jpeg', url: target };
}
// URL-pin screenshot: target validated server-side before anything is
// sent to Zyte (private/loopback/link-local/metadata refused), since
// the local DNS hook does not guard Zyte's own fetching.
async function fetchUrlScreenshot(rawUrl, key, fetchImpl = fetch, publicCheck = assertPublic, limitBytes = null, options = {}) {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.port || isPrivateHost(url.hostname)) {
    throw problem('capture_forbidden_url', 400);
  }
  await publicCheck(url);
  const attempt = require('node:crypto').randomUUID();
  const request = { url: url.href, browserHtml: true, screenshot: true,
    screenshotOptions: { format: 'jpeg', fullPage: false },
    viewport: { width: 1280, height: 900 },
    httpResponseHeaders: true, followRedirect: false,
    echoData: { probeCapture: attempt } };
  const response = await fetchImpl('https://api.zyte.com/v1/extract', {
    method: 'POST', redirect: 'error', signal: captureSignal(options, options.deadlineMs || 65000),
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
      'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw problem('capture_provider_failed', 502);
  }
  const data = JSON.parse((await responseBytes(response, MAX_RESPONSE)).toString('utf8'));
  if (data.echoData?.probeCapture !== attempt || !Number.isInteger(data.statusCode) ||
      typeof data.screenshot !== 'string' || !data.screenshot) {
    throw problem('capture_screenshot_missing', 502);
  }
  const finalUrl = new URL(data.url || url.href);
  if (isPrivateHost(finalUrl.hostname)) throw problem('capture_forbidden_url', 400);
  validateScreenshot(data.screenshot);
  const page = screenshotBody(data.browserHtml, limitBytes);
  return { status: data.statusCode, headers: responseHeaders(data),
    body: page.body, truncated: page.truncated,
    screenshot: data.screenshot, mimeType: 'image/jpeg', url: finalUrl.href };
}
module.exports = { execute, fetchCaptureHtml, fetchCaptureScreenshot, fetchUrlScreenshot, targetFor, classifyResponse, assertPublic, responseBytes,
  readHttpProviderData, decodeHttpBodyPrefix, MAX_RESPONSE, PAID_MAX_BODY, CAPTURE_METADATA_FLOOR_BYTES };
