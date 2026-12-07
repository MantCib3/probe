'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { URL } = require('node:url');
const { publicLookup, isBlockedHost } = require('./net-guard');
const { opaqueHostKey } = require('./engine-ledger');
const { MAX_POLICY_AGE_MS, parseRobotsTxt, validateCachedPolicy } = require('./engine-robots');

const MAX_ROBOTS_BYTES = 512 * 1024;
const MAX_ROBOTS_REDIRECTS = 5;
const REQUEST_GAP_MS = 1000;
const REQUEST_TIMEOUT_MS = 10000;
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'EAI_AGAIN', 'EAI_FAIL', 'ENOTFOUND', 'ETIMEDOUT',
]);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function inspectRobotsUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { throw new Error('Invalid robots URL'); }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      isBlockedHost(hostname) || !url.hostname) {
    throw new Error('Robots URL is not an allowed public HTTPS target');
  }
  return url;
}

function requestPublic(url, {
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = MAX_ROBOTS_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    const parsed = inspectRobotsUrl(url);
    let settled = false;
    let request;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      callback(value);
    };
    const deadline = setTimeout(() => {
      request.destroy(Object.assign(new Error('robots request deadline exceeded'), { code: 'ETIMEDOUT' }));
      finish(reject, Object.assign(new Error('robots request deadline exceeded'), { code: 'ETIMEDOUT' }));
    }, timeoutMs + 3000);
    request = https.request(parsed, {
      method: 'GET',
      headers: { 'User-Agent': 'PROBE', Accept: 'text/plain,*/*;q=0.1' },
      lookup: publicLookup,
      agent: false,
    }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          response.destroy(new Error('robots.txt exceeds the configured size limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(resolve, {
        statusCode: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('error', error => finish(reject, error));
    });
    request.setTimeout(timeoutMs, () =>
      request.destroy(Object.assign(new Error('robots request timeout'), { code: 'ETIMEDOUT' })));
    request.on('error', error => finish(reject, error));
    request.end();
  });
}

function bodyText(response) {
  const body = Buffer.isBuffer(response.body) ? response.body.toString('utf8') : response.body;
  if (typeof body !== 'string') throw new TypeError('Robots transport returned no text body');
  if (Buffer.byteLength(body, 'utf8') > MAX_ROBOTS_BYTES) {
    throw new Error('robots.txt exceeds the configured size limit');
  }
  if (body.includes('\uFFFD')) throw new Error('Robots response is not valid UTF-8');
  return body;
}

function statusRules(response, checkedAt) {
  const statusCode = response.statusCode;
  if (statusCode === 404 || statusCode === 410) {
    return { rules: [], checkedAt, expiresAt: new Date(Date.parse(checkedAt) + MAX_POLICY_AGE_MS).toISOString() };
  }
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`Robots policy unavailable (HTTP ${statusCode || 'unknown'}); egress held`);
  }
  const body = bodyText(response);
  const contentType = String(response.headers && (response.headers['content-type'] || response.headers['Content-Type']) || '');
  if (/text\/html/i.test(contentType) || /^\s*</.test(body) ||
      /cf-chl-|cloudflare ray id|verify (?:that )?you are human|captcha challenge/i.test(body)) {
    throw new Error('Robots response appears to be HTML or a challenge; egress held');
  }
  const parsed = parseRobotsTxt(body, 'PROBE');
  return { rules: parsed.rules, checkedAt, expiresAt: new Date(Date.parse(checkedAt) + MAX_POLICY_AGE_MS).toISOString() };
}

function retryableNetworkError(error) {
  return RETRYABLE_NETWORK_CODES.has(error && error.code) &&
    !/private or non-routable address blocked/i.test(error && error.message || '');
}

async function fetchRobotsPolicy(instance, {
  ledger,
  runId,
  requestImpl = requestPublic,
  now = () => Date.now(),
  wait = sleep,
  spacing = new Map(),
} = {}) {
  if (!instance || typeof instance.id !== 'string' || typeof instance.baseUrl !== 'string' ||
      !ledger || typeof ledger.startAttempt !== 'function' || typeof ledger.finishAttempt !== 'function' ||
      typeof runId !== 'string' || !runId) {
    throw new TypeError('Robots refresh requires an instance, request ledger, and run id');
  }
  let requestSlot = 0;
  let redirects = 0;

  async function recordLocalFailure(hostname = null) {
    if (requestSlot > 34) throw new Error('Robots request limit reached');
    const instanceSpacingKey = `instance:${instance.id}`;
    const hostKey = hostname ? opaqueHostKey(hostname) : null;
    const ledgerPrevious = hostKey && typeof ledger.recentHostAttemptAt === 'function'
      ? ledger.recentHostAttemptAt(hostKey)
      : 0;
    const previous = Math.max(
      spacing.get(instanceSpacingKey) || 0,
      hostname ? spacing.get(hostname) || 0 : 0,
      ledgerPrevious
    );
    if (previous > 0) {
      const delay = REQUEST_GAP_MS - (now() - previous);
      if (delay > 0) await wait(delay);
    }
    const slot = requestSlot++;
    const attemptId = ledger.startAttempt({
      runId,
      instanceId: instance.id,
      engineId: instance.engineId,
      egressPath: 'free',
      operation: 'robots',
      round: 0,
      controlSlot: slot,
      ...(hostname ? { hostKey: opaqueHostKey(hostname) } : {}),
    });
    ledger.finishAttempt({
      attemptId, runId, instanceId: instance.id, engineId: instance.engineId,
      operation: 'robots', round: 0, controlSlot: slot,
      statusClass: 'network_error', statusCode: 0,
      ...(hostname ? { hostKey: opaqueHostKey(hostname) } : {}),
    });
    spacing.set(instanceSpacingKey, now());
    if (hostname) spacing.set(hostname, now());
  }

  let base;
  try { base = inspectRobotsUrl(instance.baseUrl); }
  catch (error) {
    await recordLocalFailure();
    throw error;
  }
  const origin = base.origin;
  const chain = [];
  let current = new URL('/robots.txt', origin);
  let responseRules;

  async function send(url, operation = 'robots') {
    let parsed;
    try { parsed = inspectRobotsUrl(url); }
    catch (error) {
      let hostname = null;
      try { hostname = new URL(url).hostname; } catch (_) {}
      await recordLocalFailure(hostname);
      throw error;
    }
    if (requestSlot > 34) throw new Error('Robots request limit reached');
    const instanceSpacingKey = `instance:${instance.id}`;
    let response;
    let networkRetries = 0;
    while (true) {
      const hostKey = opaqueHostKey(parsed.hostname);
      const ledgerPrevious = typeof ledger.recentHostAttemptAt === 'function'
        ? ledger.recentHostAttemptAt(hostKey)
        : 0;
      const previous = Math.max(spacing.get(parsed.hostname) || 0, spacing.get(instanceSpacingKey) || 0, ledgerPrevious);
      if (previous > 0) {
        const delay = REQUEST_GAP_MS - (now() - previous);
        if (delay > 0) await wait(delay);
      }
      const slot = requestSlot++;
      const attemptId = ledger.startAttempt({
        runId,
        instanceId: instance.id,
        engineId: instance.engineId,
        egressPath: 'free',
        operation,
        round: 0,
        controlSlot: slot,
        hostKey,
      });
      spacing.set(parsed.hostname, now());
      spacing.set(instanceSpacingKey, now());
      try {
        response = await requestImpl(parsed.href, {
          timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: MAX_ROBOTS_BYTES,
          headers: { 'User-Agent': 'PROBE' },
        });
      } catch (error) {
        ledger.finishAttempt({
          attemptId, runId, instanceId: instance.id, engineId: instance.engineId,
          operation, round: 0, controlSlot: slot, statusClass: 'network_error', statusCode: 0,
          hostKey,
        });
        if (networkRetries === 0 && retryableNetworkError(error)) {
          networkRetries++;
          continue;
        }
        throw error;
      }
      if (!response || !Number.isInteger(response.statusCode)) {
        ledger.finishAttempt({
          attemptId, runId, instanceId: instance.id, engineId: instance.engineId,
          operation, round: 0, controlSlot: slot, statusClass: 'network_error', statusCode: 0,
          hostKey,
        });
        throw new TypeError('Robots transport returned an invalid response');
      }
      const statusClass = response.statusCode === 429 ? 'rate_limited'
        : [401, 403].includes(response.statusCode) ? 'blocked'
          : response.statusCode >= 200 && response.statusCode < 300 ? '2xx'
            : response.statusCode >= 300 && response.statusCode < 400 ? '3xx'
              : response.statusCode >= 400 && response.statusCode < 500 ? '4xx' : '5xx';
      ledger.finishAttempt({
        attemptId, runId, instanceId: instance.id, engineId: instance.engineId,
        operation, round: 0, controlSlot: slot, statusClass, statusCode: response.statusCode,
        hostKey,
      });
      bodyText(response);
      return response;
    }
  }

  while (true) {
    const response = await send(current.href);
    const checkedAt = new Date(now()).toISOString();
    if (response.statusCode < 300 || response.statusCode >= 400) {
      responseRules = statusRules(response, checkedAt);
      break;
    }
    if (redirects >= MAX_ROBOTS_REDIRECTS) {
      await recordLocalFailure();
      throw new Error('Robots redirect limit reached; egress held');
    }
    const location = response.headers && (response.headers.location || response.headers.Location);
    if (typeof location !== 'string' || !location) {
      await recordLocalFailure();
      throw new Error('Robots redirect has no Location; egress held');
    }
    let destination;
    try { destination = inspectRobotsUrl(new URL(location, current).href); }
    catch (error) {
      await recordLocalFailure();
      throw error;
    }
    const destinationRobotsUrl = new URL('/robots.txt', destination.origin);
    const destinationResponse = await send(destinationRobotsUrl.href);
    if (destinationResponse.statusCode >= 300 && destinationResponse.statusCode < 400) {
      throw new Error('Destination robots policy redirects; egress held');
    }
    const destinationCheckedAt = new Date(now()).toISOString();
    const destinationPolicy = statusRules(destinationResponse, destinationCheckedAt);
    const destinationParsed = new URL(destination.href);
    const destinationAllows = [404, 410].includes(destinationResponse.statusCode) ||
      parseRobotsTxt(bodyText(destinationResponse), 'PROBE')
        .allows(`${destinationParsed.pathname}${destinationParsed.search}`);
    if (!destinationAllows) {
      await recordLocalFailure(destination.hostname);
      throw new Error('Robots redirect target is disallowed by its destination policy');
    }
    chain.push({
      url: destination.href,
      destinationRules: destinationPolicy.rules,
      destinationCheckedAt: destinationPolicy.checkedAt,
      destinationExpiresAt: destinationPolicy.expiresAt,
      destinationRobotsRedirected: false,
    });
    current = destination;
    redirects++;
  }

  const policy = {
    instanceId: instance.id,
    origin,
    checkedAt: responseRules.checkedAt,
    expiresAt: responseRules.expiresAt,
    redirected: chain.length > 0,
    ...(chain.length ? { redirectChain: chain } : {}),
    rules: responseRules.rules,
  };
  if (!validateCachedPolicy(policy, instance.id, origin, now())) {
    throw new Error('Fetched robots policy failed cache validation; egress held');
  }
  return policy;
}

function writeRobotsCache(filePath, policies) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !Array.isArray(policies)) {
    throw new TypeError('Robots cache requires an absolute path and policy list');
  }
  const instanceIds = policies.map(policy => policy && policy.instanceId);
  if (instanceIds.some(id => typeof id !== 'string' || !id) ||
      new Set(instanceIds).size !== instanceIds.length) {
    throw new TypeError('Robots cache policies need unique instance ids');
  }
  const document = { schemaVersion: 1, policies };
  const contents = `${JSON.stringify(document, null, 2)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const descriptor = fs.openSync(tempPath, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw error;
  }
}

async function withCacheLock(filePath, callback) {
  const lockPath = `${filePath}.refresh.lock`;
  const descriptor = fs.openSync(lockPath, 'wx', 0o600);
  try {
    fs.writeSync(descriptor, `${process.pid}\n`);
    fs.fsyncSync(descriptor);
    return await callback();
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lockPath);
  }
}

async function refreshRobotsCache(instances, filePath, options = {}) {
  if (!Array.isArray(instances) || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Robots refresh needs an instance list and absolute cache path');
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withCacheLock(filePath, async () => {
    const existing = fs.existsSync(filePath)
      ? JSON.parse(fs.readFileSync(filePath, 'utf8'))
      : { schemaVersion: 1, policies: [] };
    if (!existing || existing.schemaVersion !== 1 || !Array.isArray(existing.policies) ||
        new Set(existing.policies.map(policy => policy && policy.instanceId)).size !== existing.policies.length) {
      throw new TypeError('Existing engine robots cache has an unsupported schema');
    }
    const byId = new Map(existing.policies.map(policy => [policy && policy.instanceId, policy]));
    const spacing = new Map();
    for (const instance of instances) {
      const policy = await fetchRobotsPolicy(instance, { ...options, spacing });
      byId.set(instance.id, policy);
    }
    const policies = [...byId.values()].filter(Boolean);
    writeRobotsCache(filePath, policies);
    return { refreshed: instances.length, policies: policies.length };
  });
}

module.exports = {
  MAX_ROBOTS_BYTES,
  MAX_ROBOTS_REDIRECTS,
  fetchRobotsPolicy,
  refreshRobotsCache,
  writeRobotsCache,
};
