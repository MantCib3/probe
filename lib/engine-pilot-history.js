'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  appendLedgerEvents, opaqueHostKey, readLedger, reconcileLedger,
} = require('./engine-ledger');

const REQUIRED_HISTORY = new Map([
  ['phase-2b-final-request-log.json', 396],
  ['phase-2b-request-log.json', 650],
  ['phase-2b-rerun-request-log.json', 650],
  ['phase-3a-request-log.json', 199],
]);
const PURPOSES = [
  [/robots/i, 'robots'], [/liveness/i, 'liveness'], [/negative|wildcard/i, 'negative'],
  [/edge/i, 'edge'], [/positive|verification/i, 'positive'],
];

function isWithin(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative));
}

function resolvePrivateFile(filePath, roots) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('History and ledger paths must be absolute');
  }
  const real = fs.realpathSync(filePath);
  if (!fs.statSync(real).isFile() || roots.some(root => isWithin(fs.realpathSync(root), real))) {
    throw new Error('History and ledger files must be outside all worktrees');
  }
  return real;
}

function statusFrom(record) {
  if (record.outcome === 'pending') return { statusClass: 'local_failure', statusCode: 0 };
  if (record.outcome === 'network_error') return { statusClass: 'network_error', statusCode: 0 };
  const match = /^http_(\d{3})$/.exec(String(record.outcome || ''));
  if (!match) throw new Error('History has an unsupported outcome');
  const statusCode = Number(match[1]);
  return {
    statusClass: statusCode === 429 ? 'rate_limited'
      : statusCode === 403 ? 'blocked'
        : statusCode >= 200 && statusCode < 300 ? '2xx'
          : statusCode >= 300 && statusCode < 400 ? '3xx'
            : statusCode >= 400 && statusCode < 500 ? '4xx' : '5xx',
    statusCode,
  };
}

function operationFrom(purpose) {
  const item = PURPOSES.find(([pattern]) => pattern.test(String(purpose || '')));
  return item ? item[1] : 'diagnostic';
}

function prepareHistory(files, roots) {
  if (!Array.isArray(files)) throw new TypeError('History inputs must be a list of private paths');
  const prepared = [];
  const seen = new Set();
  for (const input of files) {
    const file = resolvePrivateFile(input, roots);
    const name = path.basename(file);
    const expected = REQUIRED_HISTORY.get(name);
    if (!expected || seen.has(name)) throw new Error('History inputs must be the four audited Phase 2b and 3a logs');
    seen.add(name);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!document || !Array.isArray(document.requests) || document.requests.length !== expected) {
      throw new Error('A historical log does not match the audited record count');
    }
    const sourceDigest = crypto.createHash('sha256').update(`${name}:${digest}`).digest('hex');
    const sourceKey = sourceDigest.slice(0, 24);
    const requests = document.requests.map((record, index) => {
      if (!record || typeof record !== 'object' ||
          typeof record.timestamp !== 'string' || !Number.isFinite(Date.parse(record.timestamp)) ||
          typeof record.host !== 'string' || !record.host.trim() ||
          typeof record.url !== 'string' || !['GET', 'HEAD'].includes(record.method) ||
          new URL(record.url).hostname.toLowerCase().replace(/\.$/, '') !==
            record.host.trim().toLowerCase().replace(/\.$/, '') ||
          !Number.isFinite(Date.parse(record.timestampCompleted || record.timestamp))) {
        throw new Error('A historical request is missing a consistent timestamp, host, or method');
      }
      const { statusClass, statusCode } = statusFrom(record);
      const parsed = new URL(record.url);
      if (!['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username || parsed.password || parsed.port) {
        throw new Error('Historical request is not a public HTTP(S) attempt');
      }
      const instanceKey = crypto.createHash('sha256')
        .update(record.instanceId).digest('hex').slice(0, 24);
      const id = crypto.createHash('sha256').update(`${sourceKey}:${index}`).digest('hex');
      const purpose = operationFrom(record.purpose);
      const roundMatch = /round[_\s-]*(\d+)/i.exec(String(record.purpose || ''));
      return {
        attemptId: id,
        runId: `legacy-${sourceKey}-${index}`,
        instanceId: `legacy-${instanceKey}`,
        engineId: 'legacy',
        egressPath: 'free',
        operation: purpose,
        round: roundMatch ? Math.min(Number(roundMatch[1]), 3) : 0,
        controlSlot: index % 35,
        hostKey: opaqueHostKey(parsed.hostname),
        timestamp: new Date(Date.parse(record.timestamp)).toISOString(),
        outcomeAt: new Date(Date.parse(record.timestampCompleted || record.timestamp)).toISOString(),
        statusClass,
        statusCode,
      };
    });
    prepared.push({ name, sourceKey, sourceDigest, requests });
  }
  if (seen.size !== REQUIRED_HISTORY.size || [...REQUIRED_HISTORY.keys()].some(name => !seen.has(name))) {
    throw new Error('All four audited historical logs are required before live egress');
  }
  return prepared;
}

function importHistory({ files, pilotLedgerPath, ledgerPath, attestationPath, roots }) {
  const ledger = resolvePrivateFile(ledgerPath, roots);
  const sources = prepareHistory(files, roots);
  const pilotLedger = readLedger(resolvePrivateFile(pilotLedgerPath, roots));
  const pilotIntegrity = reconcileLedger(pilotLedger);
  if (!pilotIntegrity.reconciled || pilotIntegrity.attempts !== 11 ||
      pilotLedger.some(event => event.batchId !== undefined)) {
    throw new Error('Prior B1 ledger must contain exactly 11 reconciled, unbatched attempts');
  }
  if (typeof attestationPath !== 'string' || !path.isAbsolute(attestationPath)) {
    throw new TypeError('History attestation path must be absolute');
  }
  const attestationDirectory = fs.realpathSync(path.dirname(attestationPath));
  if (roots.some(root => isWithin(fs.realpathSync(root), attestationDirectory))) {
    throw new Error('History attestation must be outside all worktrees');
  }
  const attestation = path.join(attestationDirectory, path.basename(attestationPath));
  const existing = readLedger(ledger);
  const integrity = reconcileLedger(existing);
  if (!integrity.reconciled) {
    throw new Error('Existing ledger has pending or inconsistent history');
  }
  const attempts = new Map(existing.filter(event => event.eventType === 'attempt')
    .map(event => [event.attemptId, event]));
  const outcomes = new Map(existing.filter(event => event.eventType === 'outcome')
    .map(event => [event.attemptId, event]));
  const append = [];
  let imported = 0;
  for (const event of pilotLedger) {
    const ledgerEvents = event.eventType === 'attempt' ? attempts : outcomes;
    const previous = ledgerEvents.get(event.attemptId);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(event)) {
        throw new Error('Existing B1 ledger entry conflicts with the source');
      }
    } else {
      append.push(event);
      ledgerEvents.set(event.attemptId, event);
      if (event.eventType === 'attempt') imported++;
    }
  }
  for (const source of sources) {
    for (const item of source.requests) {
      const previous = attempts.get(item.attemptId);
      const matches = event => event && event.runId === item.runId &&
        event.instanceId === item.instanceId && event.engineId === item.engineId &&
        event.operation === item.operation && event.round === item.round &&
        event.controlSlot === item.controlSlot && event.hostKey === item.hostKey &&
        event.timestamp === item.timestamp;
      if (previous && !matches(previous)) throw new Error('Existing history import does not match the source log');
      if (!previous) {
        append.push({
          eventType: 'attempt', attemptId: item.attemptId, runId: item.runId,
          instanceId: item.instanceId, engineId: item.engineId, egressPath: item.egressPath,
          operation: item.operation, round: item.round, controlSlot: item.controlSlot,
          timestamp: item.timestamp, statusClass: 'pending', hostKey: item.hostKey,
        });
        attempts.set(item.attemptId, { eventType: 'attempt', ...item });
        imported++;
      }
      const previousOutcome = outcomes.get(item.attemptId);
      if (previousOutcome) {
        if (previousOutcome.statusClass !== item.statusClass ||
            previousOutcome.statusCode !== item.statusCode ||
            previousOutcome.timestamp !== item.outcomeAt) {
          throw new Error('Existing history outcome does not match the source log');
        }
        continue;
      }
      append.push({
        eventType: 'outcome', attemptId: item.attemptId, runId: item.runId,
        instanceId: item.instanceId, engineId: item.engineId, egressPath: item.egressPath,
        operation: item.operation, round: item.round, controlSlot: item.controlSlot,
        timestamp: item.outcomeAt, statusClass: item.statusClass, statusCode: item.statusCode,
        hostKey: item.hostKey,
      });
      outcomes.set(item.attemptId, { eventType: 'outcome', ...item, timestamp: item.outcomeAt });
    }
  }
  const attemptIds = sources.flatMap(source => source.requests.map(request => request.attemptId))
    .concat(pilotLedger.filter(event => event.eventType === 'attempt').map(event => event.attemptId));
  const record = {
    schemaVersion: 1,
    sourceDigests: sources.map(source => ({ name: source.name, digest: source.sourceDigest, records: source.requests.length })),
    priorB1Attempts: pilotIntegrity.attempts,
    attemptIds,
  };
  if (fs.existsSync(attestation)) {
    const previous = JSON.parse(fs.readFileSync(attestation, 'utf8'));
    if (JSON.stringify(previous) !== JSON.stringify(record)) {
      throw new Error('History attestation already exists and does not match these sources');
    }
  }
  appendLedgerEvents(ledger, append);
  const after = readLedger(ledger);
  if (!reconcileLedger(after).reconciled) throw new Error('History import did not reconcile');
  try {
    fs.writeFileSync(attestation, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return { sources: sources.length + 1, records: attemptIds.length, imported };
}

module.exports = { importHistory, prepareHistory, REQUIRED_HISTORY };
