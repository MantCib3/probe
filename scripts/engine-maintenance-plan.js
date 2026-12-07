'use strict';

const path = require('node:path');
const { dueJobs } = require('../lib/engine-maintenance');
const { loadEngineCatalog } = require('../lib/engine-catalog');

const catalog = loadEngineCatalog(path.join(__dirname, '..'));
const enabled = catalog.instances.filter(instance => catalog.templates[instance.engineId].enabled);
const due = dueJobs(enabled, process.argv[2] ? new Date(process.argv[2]) : new Date());
console.log(JSON.stringify({
  generatedAt: new Date().toISOString(),
  cadence: { lightDays: 7, fullBatteryDays: 30 },
  due: { light: due.light.length, full: due.full.length },
}, null, 2));
