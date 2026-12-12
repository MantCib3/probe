'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createLedger, initializeLedger } = require('../lib/engine-ledger');
const { loadRobotsCache, robotsAllows } = require('../lib/engine-robots');

const ROOT = path.resolve(__dirname, '..');
const MOCK_TESTS = [
  'test/engine-battery.test.js',
  'test/engine-catalog.test.js',
  'test/engine-ledger.test.js',
  'test/engine-ledger-host-cap.test.js',
  'test/engine-maintenance-runner.test.js',
  'test/engine-pilot-capture-store.test.js',
  'test/engine-pilot-observation.test.js',
  'test/engine-pilot-observation-report.test.js',
  'test/engine-pilot-history.test.js',
  'test/engine-pilot-admission.test.js',
  'test/engine-pilot-preflight.test.js',
  'test/engine-pilot-recorder.test.js',
  'test/engine-pilot-run.test.js',
  'test/engine-pilot-replay.test.js',
  'test/engine-pilot-round.test.js',
  'test/engine-pilot-report.test.js',
  'test/engine-robots-fetch.test.js',
];

function main(env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED === '1') {
    throw new Error('Dry run requires PROBE_ENGINE_EGRESS_ENABLED to be unset or 0');
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-dry-run-'));
  try {
    const ledgerPath = path.join(directory, 'ledger.jsonl');
    const cachePath = path.join(directory, 'robots-cache.json');
    const instance = {
      id: 'dry-run-instance',
      engineId: 'discourse-json',
      baseUrl: 'https://dry-run.invalid',
    };
    const checkedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    initializeLedger(ledgerPath);
    fs.writeFileSync(cachePath, `${JSON.stringify({
      schemaVersion: 1,
      policies: [{
        instanceId: instance.id,
        origin: 'https://dry-run.invalid',
        redirected: false,
        rules: [{ allow: true, path: '/' }],
        checkedAt,
        expiresAt,
      }],
    })}\n`, { flag: 'wx', mode: 0o600 });
    const policies = loadRobotsCache(cachePath, [instance]);
    if (!robotsAllows(policies.get(instance.id), 'https://dry-run.invalid/u/synthetic.json')) {
      throw new Error('Synthetic robots cache policy did not allow the mock request path');
    }

    const ledger = createLedger(ledgerPath, {
      attemptCap: 5,
      maxPerInstance: 100,
      maxPerHost: 100,
      maxTotalPerDay: 5,
    });
    const attemptId = ledger.startAttempt({
      runId: 'dry-run',
      instanceId: instance.id,
      engineId: instance.engineId,
      operation: 'search',
      round: 0,
      controlSlot: 0,
    });
    ledger.finishAttempt({
      attemptId,
      runId: 'dry-run',
      instanceId: instance.id,
      engineId: instance.engineId,
      operation: 'search',
      round: 0,
      controlSlot: 0,
      statusClass: '2xx',
      statusCode: 200,
    });

    const tests = spawnSync(process.execPath, ['--test', '--test-concurrency=2', ...MOCK_TESTS], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...env, PROBE_ENGINE_EGRESS_ENABLED: '0' },
      timeout: 1200000,
    });
    if (tests.stdout) process.stdout.write(tests.stdout);
    if (tests.stderr) process.stderr.write(tests.stderr);
    if (tests.error) throw tests.error;
    if (tests.status !== 0) throw new Error(`Mocked engine tests failed with exit code ${tests.status}`);

    console.log(JSON.stringify({
      status: 'passed',
      networkRequests: 0,
      engineEgressEnabled: false,
      temporaryLedgerInitialized: fs.statSync(ledgerPath).isFile(),
      temporaryRobotsPoliciesLoaded: policies.size,
      mockTestsPassed: true,
      mockTestFiles: MOCK_TESTS.length,
    }, null, 2));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    console.error(`[engine-pilot-dry-run] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main };
