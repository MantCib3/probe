'use strict';

const fs = require('node:fs');
const { blockRateSummary, readLedger, reconcileLedger } = require('../lib/engine-ledger');

const ledgerPath = process.env.PROBE_ENGINE_LEDGER_PATH;
if (!ledgerPath) throw new Error('Set PROBE_ENGINE_LEDGER_PATH to the private persistent engine ledger');
if (!fs.existsSync(ledgerPath)) throw new Error('Private engine ledger does not exist');
const events = readLedger(ledgerPath);
const reconciliation = reconcileLedger(events);
if (!reconciliation.reconciled) throw new Error('Engine ledger contains pending, duplicate, or orphaned records');
console.log(JSON.stringify({
  generatedAt: new Date().toISOString(),
  reconciliation,
  blockRates: blockRateSummary(events),
}, null, 2));
