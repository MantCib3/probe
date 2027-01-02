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
const ledgerIndexes = new Map();

class EngineSpacingError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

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

function treeSum(node) {
  return node ? node.sum : 0;
}

function treeMax(node) {
  return node ? node.max : 0;
}

function updateDailyNode(node) {
  node.sum = node.value + treeSum(node.left) + treeSum(node.right);
  node.max = Math.max(node.key, treeMax(node.left), treeMax(node.right));
  return node;
}

function rotateDailyRight(node) {
  const next = node.left;
  node.left = next.right;
  next.right = updateDailyNode(node);
  return updateDailyNode(next);
}

function rotateDailyLeft(node) {
  const next = node.right;
  node.right = next.left;
  next.left = updateDailyNode(node);
  return updateDailyNode(next);
}

function addIndexedAttempt(node, key) {
  if (!node) {
    const priority = Math.random();
    return { key, value: 1, sum: 1, max: key, priority, left: null, right: null };
  }
  if (key === node.key) {
    node.value++;
  } else if (key < node.key) {
    node.left = addIndexedAttempt(node.left, key);
    if (node.left.priority < node.priority) return rotateDailyRight(updateDailyNode(node));
  } else {
    node.right = addIndexedAttempt(node.right, key);
    if (node.right.priority < node.priority) return rotateDailyLeft(updateDailyNode(node));
  }
  return updateDailyNode(node);
}

function dailyAttemptsSince(node, start) {
  if (!node) return 0;
  if (node.key >= start) {
    return node.value + treeSum(node.right) + dailyAttemptsSince(node.left, start);
  }
  return dailyAttemptsSince(node.right, start);
}

function latestAttemptSince(node, start) {
  if (!node || treeMax(node) < start) return 0;
  if (node.right && treeMax(node.right) >= start) return latestAttemptSince(node.right, start);
  if (node.key >= start) return node.key;
  return latestAttemptSince(node.right, start);
}

function pushPending(heap, event) {
  const entry = { attemptId: event.attemptId, timestamp: Date.parse(event.timestamp) };
  heap.push(entry);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (heap[parent].timestamp <= entry.timestamp) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = entry;
}

function popPending(heap) {
  const first = heap[0];
  const last = heap.pop();
  if (heap.length) {
    let index = 0;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      if (left >= heap.length) break;
      const child = right < heap.length && heap[right].timestamp < heap[left].timestamp ? right : left;
      if (heap[child].timestamp >= last.timestamp) break;
      heap[index] = heap[child];
      index = child;
    }
    heap[index] = last;
  }
  return first;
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

function addToIndex(index, event) {
  if (event.eventType === 'attempt') {
    if (index.attemptsById.has(event.attemptId)) index.duplicateAttempts++;
    else {
      index.attemptsById.set(event.attemptId, event);
      index.pending.set(event.attemptId, event);
      pushPending(index.pendingByTime, event);
      index.attemptsByInstance.set(event.instanceId,
        addIndexedAttempt(index.attemptsByInstance.get(event.instanceId) || null, Date.parse(event.timestamp)));
      const byRunKey = `${event.instanceId}:${event.runId}`;
      index.attemptsByRun.set(byRunKey,
        addIndexedAttempt(index.attemptsByRun.get(byRunKey) || null, Date.parse(event.timestamp)));
      if (event.hostKey) {
        index.attemptsByHost.set(event.hostKey,
          addIndexedAttempt(index.attemptsByHost.get(event.hostKey) || null, Date.parse(event.timestamp)));
      }
      const day = new Date(Date.parse(event.timestamp));
      const dayKey = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
      index.dailyAttempts = addIndexedAttempt(index.dailyAttempts, dayKey);
      if (event.batchId) {
        index.batchAttempts.set(event.batchId, (index.batchAttempts.get(event.batchId) || 0) + 1);
        if (event.operation === 'diagnostic') {
          index.batchDiagnostics.set(event.batchId, (index.batchDiagnostics.get(event.batchId) || 0) + 1);
        }
        const config = {
          batchCap: event.batchCap,
          batchPriorAttempts: event.batchPriorAttempts,
          batchDiagnosticReserve: event.batchDiagnosticReserve || 0,
        };
        const priorConfig = index.batchConfigs.get(event.batchId);
        if (priorConfig && (priorConfig.batchCap !== config.batchCap ||
            priorConfig.batchPriorAttempts !== config.batchPriorAttempts ||
            priorConfig.batchDiagnosticReserve !== config.batchDiagnosticReserve)) {
          index.invalidBatchConfigurations.add(event.batchId);
        } else {
          index.batchConfigs.set(event.batchId, config);
        }
      }
    }
    return;
  }

  if (index.outcomesById.has(event.attemptId)) {
    index.duplicateOutcomes++;
    return;
  }
  index.outcomesById.set(event.attemptId, event);
  const attempt = index.attemptsById.get(event.attemptId);
  if (!attempt || attempt.instanceId !== event.instanceId || attempt.runId !== event.runId ||
      attempt.engineId !== event.engineId || attempt.operation !== event.operation ||
      attempt.round !== event.round || attempt.controlSlot !== event.controlSlot ||
      attempt.hostKey !== event.hostKey || attempt.batchId !== event.batchId ||
      attempt.batchCap !== event.batchCap ||
      attempt.batchPriorAttempts !== event.batchPriorAttempts ||
      (attempt.batchDiagnosticReserve || 0) !== (event.batchDiagnosticReserve || 0)) {
    index.orphanOutcomes++;
    return;
  }
  index.pending.delete(event.attemptId);
  if (event.batchId && event.hostKey &&
      ['blocked', 'rate_limited', 'challenge'].includes(event.statusClass)) {
    const key = `${event.batchId}:${event.hostKey}`;
    index.batchHostBlocks.set(key, (index.batchHostBlocks.get(key) || 0) + 1);
  }
}

function newLedgerIndex(filePath) {
  const events = readLedger(filePath);
  const stat = fs.statSync(filePath);
  const index = {
    events,
    attemptsById: new Map(),
    outcomesById: new Map(),
    pending: new Map(),
    pendingByTime: [],
    attemptsByInstance: new Map(),
    attemptsByRun: new Map(),
    attemptsByHost: new Map(),
    dailyAttempts: null,
    batchAttempts: new Map(),
    batchDiagnostics: new Map(),
    batchConfigs: new Map(),
    batchHostBlocks: new Map(),
    duplicateAttempts: 0,
    duplicateOutcomes: 0,
    orphanOutcomes: 0,
    invalidBatchConfigurations: new Set(),
    offset: stat.size,
    partialLine: '',
    dev: stat.dev,
    ino: stat.ino,
  };
  for (const event of events) addToIndex(index, event);
  return index;
}

function syncLedgerIndex(filePath) {
  let index = ledgerIndexes.get(filePath);
  if (!index) {
    index = newLedgerIndex(filePath);
    ledgerIndexes.set(filePath, index);
    return index;
  }
  if (!fs.existsSync(filePath)) throw new Error('Engine ledger is missing; egress is paused');
  const stat = fs.statSync(filePath);
  if (stat.dev !== index.dev || stat.ino !== index.ino || stat.size < index.offset) {
    index = newLedgerIndex(filePath);
    ledgerIndexes.set(filePath, index);
    return index;
  }
  if (stat.size === index.offset) return index;

  const descriptor = fs.openSync(filePath, 'r');
  let contents;
  try {
    const bytes = Buffer.alloc(stat.size - index.offset);
    fs.readSync(descriptor, bytes, 0, bytes.length, index.offset);
    contents = index.partialLine + bytes.toString('utf8');
  } finally {
    fs.closeSync(descriptor);
  }
  const lines = contents.split(/\r?\n/);
  index.partialLine = lines.pop();
  index.offset = stat.size - Buffer.byteLength(index.partialLine);
  for (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch (error) {
      throw new Error(`Invalid engine ledger JSON after line ${index.events.length}: ${error.message}`);
    }
    assertEvent(event);
    index.events.push(event);
    addToIndex(index, event);
  }
  return index;
}

function indexIntegrityFailure(index) {
  return index.duplicateAttempts || index.duplicateOutcomes || index.orphanOutcomes;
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withLedgerLock(filePath, () => {
    syncLedgerIndex(filePath);
    return writeLedgerEvent(filePath, event);
  });
}

function appendLedgerEvents(filePath, events) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !Array.isArray(events)) {
    throw new TypeError('Engine ledger append requires an absolute path and event list');
  }
  for (const event of events) assertEvent(event);
  return withLedgerLock(filePath, () => {
    const current = syncLedgerIndex(filePath);
    const projected = reconcileLedger([...current.events, ...events]);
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
  const index = syncLedgerIndex(filePath);
  const attempts = runId
    ? index.attemptsByRun.get(`${instanceId}:${runId}`)
    : index.attemptsByInstance.get(instanceId);
  return dailyAttemptsSince(attempts, cutoff);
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
      return latestAttemptSince(syncLedgerIndex(filePath).attemptsByHost.get(hostKey), cutoff);
    },
    startAttempt({ runId, instanceId, engineId, egressPath = 'free', operation, round, controlSlot, hostKey }) {
      return withLedgerLock(filePath, () => {
        const index = syncLedgerIndex(filePath);
        const currentTime = now();
        const cutoff = currentTime - ROLLING_WINDOW_MS;
        if (indexIntegrityFailure(index)) {
          throw new Error('Engine ledger integrity check failed; egress is paused');
        }
        if (batch) {
          if (index.invalidBatchConfigurations.has(batch.batchId)) {
            throw new Error('Engine batch configuration changed; egress is paused');
          }
          const batchAttempts = index.batchAttempts.get(batch.batchId) || 0;
          if (batchAttempts + batch.batchPriorAttempts >= batch.batchCap) {
            throw new Error(`Engine total batch attempt cap (${batch.batchCap}) reached`);
          }
          const batchConfig = index.batchConfigs.get(batch.batchId);
          if (batchAttempts && (!batchConfig || batchConfig.batchCap !== batch.batchCap ||
              batchConfig.batchPriorAttempts !== batch.batchPriorAttempts ||
              batchConfig.batchDiagnosticReserve !== (batch.batchDiagnosticReserve || 0))) {
            throw new Error('Engine batch configuration changed; egress is paused');
          }
          if (batch.batchDiagnosticReserve && operation !== 'diagnostic' &&
              batchAttempts - (index.batchDiagnostics.get(batch.batchId) || 0) +
                batch.batchPriorAttempts >= batch.batchCap - batch.batchDiagnosticReserve) {
            throw new Error('Engine batch diagnostic reserve reached; ordinary checks are paused');
          }
          if (hostKey && (index.batchHostBlocks.get(`${batch.batchId}:${hostKey}`) || 0) >= 2) {
            throw new Error('Engine host has repeated blocks in this batch; egress is paused');
          }
        }
        while (index.pendingByTime.length &&
            !index.pending.has(index.pendingByTime[0].attemptId)) popPending(index.pendingByTime);
        if (index.pendingByTime.length &&
            currentTime - index.pendingByTime[0].timestamp > PENDING_ATTEMPT_MAX_AGE_MS) {
          throw new Error('Engine ledger has a stale pending outcome; egress is paused');
        }
        const instanceAttempts = index.attemptsByInstance.get(instanceId);
        const hostAttempts = hostKey ? index.attemptsByHost.get(hostKey) : null;
        if (dailyAttemptsSince(instanceAttempts, cutoff) >= maxPerInstance) {
          throw new Error(`Engine host request limit (${maxPerInstance}) reached for this rolling 30-day window`);
        }
        if (hostKey && dailyAttemptsSince(hostAttempts, cutoff) >= maxPerHost) {
          throw new Error(`Engine hostname request limit (${maxPerHost}) reached for this rolling 30-day window`);
        }
        const runAttempts = index.attemptsByRun.get(`${instanceId}:${runId}`);
        if (dailyAttemptsSince(runAttempts, cutoff) >= options.attemptCap) {
          throw new Error(`Engine run attempt cap (${options.attemptCap}) reached`);
        }
        if (maxTotalPerDay) {
          const date = new Date(currentTime);
          const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
          const dailyAttempts = dailyAttemptsSince(index.dailyAttempts, Math.max(dayStart, cutoff));
          if (dailyAttempts >= maxTotalPerDay) {
            throw new Error(`Engine daily attempt cap (${maxTotalPerDay}) reached`);
          }
        }
        const latest = latestAttemptSince(instanceAttempts, cutoff);
        const latestForHost = hostKey
          ? latestAttemptSince(hostAttempts, cutoff) : 0;
        const retryAfterMs = Math.max(latest, latestForHost) + minSpacingMs - currentTime;
        if (latest && currentTime - latest < minSpacingMs) {
          throw new EngineSpacingError(`Engine host spacing limit (${minSpacingMs} ms) not met`, retryAfterMs);
        }
        if (latestForHost && currentTime - latestForHost < minSpacingMs) {
          throw new EngineSpacingError(`Engine hostname spacing limit (${minSpacingMs} ms) not met`, retryAfterMs);
        }
        const attemptId = crypto.randomUUID();
        const event = {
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
        };
        writeLedgerEvent(filePath, event);
        return attemptId;
      });
    },
    finishAttempt({ attemptId, runId, instanceId, engineId, operation, round, controlSlot, statusClass, statusCode, hostKey }) {
      withLedgerLock(filePath, () => {
        const index = syncLedgerIndex(filePath);
        if (indexIntegrityFailure(index)) throw new Error('Engine ledger integrity check failed; egress is paused');
        const attempt = index.attemptsById.get(attemptId);
        if (!attempt || index.outcomesById.has(attemptId) ||
            attempt.runId !== runId || attempt.instanceId !== instanceId || attempt.engineId !== engineId ||
            attempt.operation !== operation || attempt.round !== round || attempt.controlSlot !== controlSlot ||
            attempt.hostKey !== hostKey || attempt.batchId !== (batch && batch.batchId) ||
            attempt.batchCap !== (batch && batch.batchCap) ||
            attempt.batchPriorAttempts !== (batch && batch.batchPriorAttempts) ||
            (attempt.batchDiagnosticReserve || 0) !== (batch && batch.batchDiagnosticReserve || 0)) {
          throw new Error('Engine outcome does not match a pending attempt; egress is paused');
        }
        const event = {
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
        };
        writeLedgerEvent(filePath, event);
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
  EngineSpacingError,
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
