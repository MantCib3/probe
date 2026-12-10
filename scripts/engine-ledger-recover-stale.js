'use strict';

const { recoverStaleAttempts } = require('../lib/engine-ledger');

try {
  const count = recoverStaleAttempts(process.env.PROBE_ENGINE_LEDGER_PATH);
  console.log(`Closed ${count} stale pending engine attempt(s).`);
} catch (error) {
  console.error(`[engine-ledger-recover-stale] ${error.message}`);
  process.exitCode = 1;
}
