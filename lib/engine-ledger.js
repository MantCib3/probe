'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROLLING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_ATTEMPT_MAX_AGE_MS = 2 * 60 * 1000;
const DEFAULT_HOST_LIMIT = 100;
const EVENT_KEYS = new Set([
  'eventType', 'attemptId', 'runId', 'instanceId', 'engineId', 'egressPath',
  'operation', 'round', 'controlSlot', 'timestamp', 'statusClass', 'statusCode', 'hostKey',
  'batchId', 'batchCap', 'batchPriorAttempts', 'batchDiagnosticReserve',
]);
const STATUS_CLASSES = new Set([
  'pending', '2xx', '3xx', '4xx', '5xx', 'blocked', 'rate_limited',
  'challenge', 'network_error', 'local_failure', 'timeout', 'found', 'not_found', 'unknown',
]);
const OPERATIONS = new Set(['robots', 'liveness', 'light', 'search', 'positive', 'negative', 'claimed',
  'edge', 'diagnostic', 'probe']);

function assertEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new TypeError('Engine ledger event must be an object');
  }
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) throw new TypeError(`Unsupported engine ledger field "${key}"`);
  }
  if (!['attempt', 'outcome'].includes(event.eventType) ||
      typeof event.instanceId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(event.instanceId) ||
      typeof event.engineId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(event.engineId) ||
      typeof event.runId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(event.runId) ||
      event.egressPath !== 'free' ||
      (event.hostKey !== undefined && !/^[a-f0-9]{64}$/.test(event.hostKey)) ||
      ((event.batchId !== undefined || event.batchCap !== undefined ||
        event.batchPriorAttempts !== undefined || event.batchDiagnosticReserve !== undefined) &&
       (typeof event.batchId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(event.batchId) ||
        !Number.isSafeInteger(event.batchCap) || event.batchCap < 1 ||
        !Number.isSafeInteger(event.batchPriorAttempts) || event.batchPriorAttempts < 0 ||
        event.batchPriorAttempts > event.batchCap ||
        (event.batchDiagnosticReserve !== undefined &&
         (!Number.isSafeInteger(event.batchDiagnosticReserve) || event.batchDiagnosticReserve < 0 ||
          event.batchDiagnosticReserve >= event.batchCap)))) ||
      !OPERATIONS.has(event.operation) ||
      !Number.isInteger(event.round) || event.round < 0 || event.round > 3 ||
      !Number.isInteger(event.controlSlot) || event.controlSlot < 0 || event.controlSlot > 34 ||
      !Number.isFinite(Date.parse(event.timestamp)) ||
      !STATUS_CLASSES.has(event.statusClass)) {
    throw new TypeError('Engine ledger event fields are invalid');
  }
  if (event.eventType === 'attempt' &&
      (event.statusClass !== 'pending' || typeof event.attemptId !== 'string')) {
    throw new TypeError('Engine attempt events need an attemptId and pending statusClass');
  }
  if (event.eventType === 'outcome' &&
      (typeof event.attemptId !== 'string' || !Number.isInteger(event.statusCode))) {
    throw new TypeError('Engine outcome events need an attemptId and statusCode');
  }
}

function readLedger(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error('Engine ledger is missing; egress is paused');
  }
  const contents = fs.readFileSync(filePath, 'utf8');
  const events = [];
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch (error) { throw new Error(`Invalid engine ledger JSON at line ${index + 1}: ${error.message}`); }
    assertEvent(event);
    events.push(event);
  }
  return events;
}

function initializeLedger(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Engine ledger path must be absolute');
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!fs.statSync(filePath).isFile()) throw new Error('Engine ledger path is not a regular file');
    return false;
  }
  try { fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  return true;
}

function appendLedgerEvent(filePath, event) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Engine ledger path must be absolute');
  }
  assertEvent(event);
  readLedger(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withLedgerLock(filePath, () => writeLedgerEvent(filePath, event));
}

function appendLedgerEvents(filePath, events) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !Array.isArray(events)) {
    throw new TypeError('Engine ledger append requires an absolute path and event list');
  }
  for (const event of events) assertEvent(event);
  readLedger(filePath);
  return withLedgerLock(filePath, () => {
    const current = readLedger(filePath);
    const projected = reconcileLedger([...current, ...events]);
    if (projected.duplicateAttempts || projected.duplicateOutcomes || projected.orphanOutcomes) {
      throw new Error('Engine ledger append would create inconsistent history');
    }
    const descriptor = fs.openSync(filePath, 'a', 0o600);
    try {
      fs.writeSync(descriptor, events.map(event => `${JSON.stringify(event)}\n`).join(''), null, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  });
}

function writeLedgerEvent(filePath, event) {
  assertEvent(event);
  const descriptor = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeSync(descriptor, `${JSON.stringify(event)}\n`, null, 'utf8');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function withLedgerLock(filePath, callback) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  let descriptor;
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  for (let retry = 0; retry < 20; retry++) {
    try {
      descriptor = fs.openSync(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (retry === 19) throw new Error('Engine ledger is locked; egress is paused');
      Atomics.wait(waitCell, 0, 0, 10);
    }
  }
  try {
    fs.writeSync(descriptor, `${process.pid}\n`);
    fs.fsyncSync(descriptor);
    return callback();
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lockPath);
  }
}

function recentAttemptCount(filePath, instanceId, now = Date.now(), runId = null) {
  const cutoff = now - ROLLING_WINDOW_MS;
  return readLedger(filePath).filter(event =>
    event.eventType === 'attempt' &&
    event.instanceId === instanceId &&
    Date.parse(event.timestamp) >= cutoff &&
    (!runId || event.runId === runId)).length;
}

function createLedger(filePath, options = {}) {
  if ((options.maxPerInstance !== undefined &&
       (!Number.isSafeInteger(options.maxPerInstance) || options.maxPerInstance < 1)) ||
      (options.maxPerHost !== undefined &&
       (!Number.isSafeInteger(options.maxPerHost) || options.maxPerHost < 1)) ||
      (options.minSpacingMs !== undefined &&
       (!Number.isSafeInteger(options.minSpacingMs) || options.minSpacingMs < 0)) ||
      (options.attemptCap !== undefined &&
       (!Number.isSafeInteger(options.attemptCap) || options.attemptCap < 1)) ||
      (options.maxTotalPerDay !== undefined &&
       (!Number.isSafeInteger(options.maxTotalPerDay) || options.maxTotalPerDay < 1)) ||
      (options.batch !== undefined &&
       (!options.batch || typeof options.batch !== 'object' ||
        typeof options.batch.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(options.batch.id) ||
        !Number.isSafeInteger(options.batch.cap) || options.batch.cap < 1 ||
        !Number.isSafeInteger(options.batch.priorAttempts) || options.batch.priorAttempts < 0 ||
        options.batch.priorAttempts > options.batch.cap ||
        (options.batch.diagnosticReserve !== undefined &&
         (!Number.isSafeInteger(options.batch.diagnosticReserve) || options.batch.diagnosticReserve < 0 ||
          options.batch.diagnosticReserve >= options.batch.cap))))) {
    throw new TypeError('Engine ledger limits must be positive integers');
  }
  const maxPerInstance = options.maxPerInstance || DEFAULT_HOST_LIMIT;
  const maxPerHost = options.maxPerHost || DEFAULT_HOST_LIMIT;
  const minSpacingMs = options.minSpacingMs === undefined ? 1000 : options.minSpacingMs;
  const now = options.now || (() => Date.now());
  const maxTotalPerDay = options.maxTotalPerDay === undefined ? null : options.maxTotalPerDay;
  const batch = options.batch && {
    batchId: options.batch.id,
    batchCap: options.batch.cap,
    batchPriorAttempts: options.batch.priorAttempts,
    ...(options.batch.diagnosticReserve ? { batchDiagnosticReserve: options.batch.diagnosticReserve } : {}),
  };
  return {
    read: () => readLedger(filePath),
    recentAttemptCount: (instanceId, runId = null) => recentAttemptCount(filePath, instanceId, now(), runId),
    recentHostAttemptAt(hostKey) {
      if (!/^[a-f0-9]{64}$/.test(hostKey || '')) throw new TypeError('Invalid opaque engine host key');
      const cutoff = now() - ROLLING_WINDOW_MS;
      return readLedger(filePath).filter(event => event.eventType === 'attempt' &&
        event.hostKey === hostKey && Date.parse(event.timestamp) >= cutoff)
        .reduce((latestTime, event) => Math.max(latestTime, Date.parse(event.timestamp)), 0);
    },
    startAttempt({ runId, instanceId, engineId, egressPath = 'free', operation, round, controlSlot, hostKey }) {
      return withLedgerLock(filePath, () => {
        const events = readLedger(filePath);
        const currentTime = now();
        const cutoff = currentTime - ROLLING_WINDOW_MS;
        const attempts = events.filter(event => event.eventType === 'attempt' &&
          Date.parse(event.timestamp) >= cutoff);
        if (batch) {
          const batchAttempts = events.filter(event => event.eventType === 'attempt' &&
            event.batchId === batch.batchId);
          if (batchAttempts.some(event => event.batchCap !== batch.batchCap ||
              event.batchPriorAttempts !== batch.batchPriorAttempts ||
              (event.batchDiagnosticReserve || 0) !== (batch.batchDiagnosticReserve || 0))) {
            throw new Error('Engine batch configuration changed; egress is paused');
          }
          if (batchAttempts.length + batch.batchPriorAttempts >= batch.batchCap) {
            throw new Error(`Engine total batch attempt cap (${batch.batchCap}) reached`);
          }
          if (batch.batchDiagnosticReserve && operation !== 'diagnostic' &&
              batchAttempts.filter(event => event.operation !== 'diagnostic').length +
                batch.batchPriorAttempts >= batch.batchCap - batch.batchDiagnosticReserve) {
            throw new Error('Engine batch diagnostic reserve reached; ordinary checks are paused');
          }
          if (hostKey && events.filter(event => event.eventType === 'outcome' &&
              event.batchId === batch.batchId && event.hostKey === hostKey &&
              ['blocked', 'rate_limited', 'challenge'].includes(event.statusClass)).length >= 2) {
            throw new Error('Engine host has repeated blocks in this batch; egress is paused');
          }
        }
        const integrity = reconcileLedger(events);
        if (integrity.duplicateAttempts || integrity.duplicateOutcomes || integrity.orphanOutcomes) {
          throw new Error('Engine ledger integrity check failed; egress is paused');
        }
        const attemptById = new Map(events.filter(event => event.eventType === 'attempt')
          .map(event => [event.attemptId, event]));
        const completedIds = new Set(events.filter(event => event.eventType === 'outcome')
          .map(event => event.attemptId));
        if ([...attemptById.values()].some(event => !completedIds.has(event.attemptId) &&
            currentTime - Date.parse(event.timestamp) > PENDING_ATTEMPT_MAX_AGE_MS)) {
          throw new Error('Engine ledger has a stale pending outcome; egress is paused');
        }
        if (attempts.filter(event => event.instanceId === instanceId).length >= maxPerInstance) {
          throw new Error(`Engine host request limit (${maxPerInstance}) reached for this rolling 30-day window`);
        }
        if (hostKey && attempts.filter(event => event.hostKey === hostKey).length >= maxPerHost) {
          throw new Error(`Engine hostname request limit (${maxPerHost}) reached for this rolling 30-day window`);
        }
        if (attempts.filter(event => event.instanceId === instanceId && event.runId === runId).length >= options.attemptCap) {
          throw new Error(`Engine run attempt cap (${options.attemptCap}) reached`);
        }
        if (maxTotalPerDay) {
          const date = new Date(currentTime);
          const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
          if (attempts.filter(event => Date.parse(event.timestamp) >= dayStart).length >= maxTotalPerDay) {
            throw new Error(`Engine daily attempt cap (${maxTotalPerDay}) reached`);
          }
        }
        const latest = attempts.filter(event => event.instanceId === instanceId)
          .reduce((latestTime, event) => Math.max(latestTime, Date.parse(event.timestamp)), 0);
        if (latest && currentTime - latest < minSpacingMs) {
          throw new Error(`Engine host spacing limit (${minSpacingMs} ms) not met`);
        }
        const latestForHost = hostKey
          ? attempts.filter(event => event.hostKey === hostKey)
            .reduce((latestTime, event) => Math.max(latestTime, Date.parse(event.timestamp)), 0)
          : 0;
        if (latestForHost && currentTime - latestForHost < minSpacingMs) {
          throw new Error(`Engine hostname spacing limit (${minSpacingMs} ms) not met`);
        }
        const attemptId = crypto.randomUUID();
        writeLedgerEvent(filePath, {
          eventType: 'attempt',
          attemptId,
          runId,
          instanceId,
          engineId,
          egressPath,
          operation,
          round,
          controlSlot,
          timestamp: new Date(currentTime).toISOString(),
          statusClass: 'pending',
          ...(hostKey ? { hostKey } : {}),
          ...(batch || {}),
        });
        return attemptId;
      });
    },
    finishAttempt({ attemptId, runId, instanceId, engineId, operation, round, controlSlot, statusClass, statusCode, hostKey }) {
      withLedgerLock(filePath, () => {
        const events = readLedger(filePath);
        const attempt = events.find(event => event.eventType === 'attempt' && event.attemptId === attemptId);
        if (!attempt || events.some(event => event.eventType === 'outcome' && event.attemptId === attemptId) ||
            attempt.runId !== runId || attempt.instanceId !== instanceId || attempt.engineId !== engineId ||
            attempt.operation !== operation || attempt.round !== round || attempt.controlSlot !== controlSlot ||
            attempt.hostKey !== hostKey || attempt.batchId !== (batch && batch.batchId) ||
            attempt.batchCap !== (batch && batch.batchCap) ||
            attempt.batchPriorAttempts !== (batch && batch.batchPriorAttempts) ||
            (attempt.batchDiagnosticReserve || 0) !== (batch && batch.batchDiagnosticReserve || 0)) {
          throw new Error('Engine outcome does not match a pending attempt; egress is paused');
        }
        writeLedgerEvent(filePath, {
          eventType: 'outcome',
          attemptId,
          runId,
          instanceId,
          engineId,
          egressPath: 'free',
          operation,
          round,
          controlSlot,
          timestamp: new Date(now()).toISOString(),
          statusClass,
          statusCode,
          ...(hostKey ? { hostKey } : {}),
          ...(batch || {}),
        });
      });
    },
  };
}

function classifyHttpStatus(statusCode) {
  if (statusCode === 429) return 'rate_limited';
  if ([401, 403, 999].includes(statusCode)) return 'blocked';
  if (statusCode >= 200 && statusCode < 300) return '2xx';
  if (statusCode >= 300 && statusCode < 400) return '3xx';
  if (statusCode >= 400 && statusCode < 500) return '4xx';
  if (statusCode >= 500) return '5xx';
  return 'network_error';
}

function opaqueHostKey(hostname) {
  if (typeof hostname !== 'string' || !hostname.trim()) {
    throw new TypeError('Engine host key needs a hostname');
  }
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function reconcileLedger(events) {
  const attempts = new Map();
  const outcomes = new Set();
  let duplicateAttempts = 0;
  let duplicateOutcomes = 0;
  let orphanOutcomes = 0;
  for (const event of events) {
    if (event.eventType === 'attempt') {
      if (attempts.has(event.attemptId)) duplicateAttempts++;
      else attempts.set(event.attemptId, event);
      continue;
    }
    if (outcomes.has(event.attemptId)) {
      duplicateOutcomes++;
      continue;
    }
    outcomes.add(event.attemptId);
    const attempt = attempts.get(event.attemptId);
    if (!attempt || attempt.instanceId !== event.instanceId || attempt.runId !== event.runId ||
        attempt.engineId !== event.engineId || attempt.operation !== event.operation ||
        attempt.round !== event.round || attempt.controlSlot !== event.controlSlot ||
        attempt.hostKey !== event.hostKey || attempt.batchId !== event.batchId ||
        attempt.batchCap !== event.batchCap ||
        attempt.batchPriorAttempts !== event.batchPriorAttempts ||
        (attempt.batchDiagnosticReserve || 0) !== (event.batchDiagnosticReserve || 0)) orphanOutcomes++;
  }
  const pending = [...attempts.keys()].filter(attemptId => !outcomes.has(attemptId)).length;
  return {
    attempts: attempts.size,
    outcomes: outcomes.size,
    pending,
    duplicateAttempts,
    duplicateOutcomes,
    orphanOutcomes,
    reconciled: duplicateAttempts === 0 && duplicateOutcomes === 0 &&
      orphanOutcomes === 0 && pending === 0,
  };
}

function recoverStaleAttempts(filePath, now = Date.now()) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !Number.isFinite(now)) {
    throw new TypeError('Recovery requires an absolute ledger path and valid time');
  }
  return withLedgerLock(filePath, () => {
    const events = readLedger(filePath);
    const integrity = reconcileLedger(events);
    if (integrity.duplicateAttempts || integrity.duplicateOutcomes || integrity.orphanOutcomes) {
      throw new Error('Engine ledger integrity check failed; recovery is paused');
    }
    const completed = new Set(events.filter(event => event.eventType === 'outcome').map(event => event.attemptId));
    const stale = events.filter(event => event.eventType === 'attempt' && !completed.has(event.attemptId) &&
      now - Date.parse(event.timestamp) > PENDING_ATTEMPT_MAX_AGE_MS);
    for (const attempt of stale) {
      writeLedgerEvent(filePath, {
        ...attempt, eventType: 'outcome', timestamp: new Date(now).toISOString(),
        statusClass: 'timeout', statusCode: 0,
      });
    }
    return stale.length;
  });
}

function blockRateSummary(events) {
  const grouped = new Map();
  for (const event of events) {
    if (event.eventType !== 'outcome' || event.statusClass === 'local_failure') continue;
    const key = `${event.engineId}:${event.egressPath}`;
    if (!grouped.has(key)) grouped.set(key, { engineId: event.engineId, egressPath: event.egressPath, checks: 0, blocked: 0 });
    const row = grouped.get(key);
    row.checks++;
    if (['blocked', 'rate_limited', 'challenge'].includes(event.statusClass)) row.blocked++;
  }
  return [...grouped.values()].map(row => ({
    ...row,
    blockRate: row.checks ? row.blocked / row.checks : 0,
  }));
}

module.exports = {
  DEFAULT_HOST_LIMIT,
  PENDING_ATTEMPT_MAX_AGE_MS,
  ROLLING_WINDOW_MS,
  appendLedgerEvent,
  appendLedgerEvents,
  blockRateSummary,
  classifyHttpStatus,
  createLedger,
  initializeLedger,
  opaqueHostKey,
  recoverStaleAttempts,
  reconcileLedger,
  readLedger,
  recentAttemptCount,
};
