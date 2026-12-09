'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function offlineEnv(t, manifest, step) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-offline-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = (name, value) => {
    const target = path.join(directory, name);
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return target;
  };
  const events = [];
  const attemptIds = [];
  for (let index = 0; index < 1906; index++) {
    const attemptId = `history-${index}`;
    attemptIds.push(attemptId);
    const common = { attemptId, runId: 'history', instanceId: 'history', engineId: 'discourse-json',
      egressPath: 'free', operation: 'probe', round: 0, controlSlot: 0, timestamp: '2020-01-01T00:00:00.000Z' };
    events.push({ ...common, eventType: 'attempt', statusClass: 'pending' },
      { ...common, eventType: 'outcome', statusClass: '2xx', statusCode: 200 });
  }
  const captures = path.join(directory, 'captures');
  fs.mkdirSync(captures, { mode: 0o700 });
  return {
    PROBE_ENGINE_EGRESS_ENABLED: '0',
    PROBE_ENGINE_NETWORK_PATH: 'github-actions',
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '11000',
    PROBE_ENGINE_LEDGER_PATH: file('ledger', events.map(event => JSON.stringify(event)).join('\n') + '\n'),
    PROBE_ENGINE_ROBOTS_CACHE_PATH: file('robots', { schemaVersion: 1, policies: [] }),
    PROBE_ENGINE_HISTORY_ATTESTATION_PATH: file('history', {
      schemaVersion: 1, priorB1Attempts: 11, attemptIds,
      sourceDigests: [
        { name: 'phase-2b-final-request-log.json', records: 396 },
        { name: 'phase-2b-request-log.json', records: 650 },
        { name: 'phase-2b-rerun-request-log.json', records: 650 },
        { name: 'phase-3a-request-log.json', records: 199 },
      ],
    }),
    PROBE_ENGINE_OBSERVATIONS_PATH: path.join(directory, 'observations'),
    [`PROBE_ENGINE_${step}_RESULTS_PATH`]: path.join(directory, 'results'),
    [`PROBE_ENGINE_${step}_LOCK_PATH`]: path.join(directory, 'lock'),
    PROBE_ENGINE_PAUSE_FILE: path.join(directory, 'pause'),
    PROBE_ENGINE_CAPTURE_DIR: captures,
    PROBE_ENGINE_CAPTURE_KEY_BASE64: crypto.randomBytes(32).toString('base64'),
    [`ENGINE_${step}_MANIFEST`]: file('manifest', manifest),
    ENGINE_PREFLIGHT_MANIFEST: path.join(directory, 'preflight'),
  };
}

module.exports = { offlineEnv };
