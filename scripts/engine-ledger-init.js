'use strict';

const path = require('node:path');
const { initializeLedger } = require('../lib/engine-ledger');

const ledgerPath = process.env.PROBE_ENGINE_LEDGER_PATH;
if (typeof ledgerPath !== 'string' || !path.isAbsolute(ledgerPath)) {
  throw new TypeError('Set PROBE_ENGINE_LEDGER_PATH to an absolute persistent file path');
}

const created = initializeLedger(ledgerPath);
console.log(created ? 'Engine ledger initialized.' : 'Engine ledger already exists; it was not changed.');
