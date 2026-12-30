'use strict';

const fs = require('node:fs');

const TOOLS = ['probe', 'maigret-default', 'maigret-full', 'sherlock-default',
  'sherlock-full', 'user-scanner-default', 'user-scanner-full'];
const STATUSES = ['Found', 'Not found', 'Unknown', 'Blocked', 'Abstained'];
const MAX_CONTROLS = 500;
const MAX_BYTES = 1024 * 1024;

function aggregate(input, sourceNames) {
  if (!input || Object.keys(input).sort().join(',') !== 'controls,tools' ||
      !Array.isArray(input.tools) || !input.tools.includes('probe') ||
      new Set(input.tools).size !== input.tools.length ||
      input.tools.some(tool => !TOOLS.includes(tool)) ||
      !Array.isArray(input.controls) || input.controls.length < 1 || input.controls.length > MAX_CONTROLS) {
    throw new Error('Invalid comparison input.');
  }
  const knownSources = new Set(sourceNames);
  const ids = new Set();
  const empty = () => ({ trueFound: 0, falseFound: 0, trueNotFound: 0,
    falseNotFound: 0, unknown: 0, blocked: 0, abstained: 0, reviewed: 0,
    undecidedByTruth: { present: { unknown: 0, blocked: 0, abstained: 0 },
      absent: { unknown: 0, blocked: 0, abstained: 0 } } });
  const tools = Object.fromEntries(input.tools.map(tool => [tool, empty()]));
  const sources = Object.create(null);
  for (const row of input.controls) {
    if (!row || Object.keys(row).sort().join(',') !== 'id,outcomes,reviewed,source,truth' ||
        typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(row.id) || ids.has(row.id) ||
        !knownSources.has(row.source) || !['present', 'absent'].includes(row.truth) ||
        row.reviewed !== true || !row.outcomes || typeof row.outcomes !== 'object' ||
        Array.isArray(row.outcomes) || Object.keys(row.outcomes).sort().join(',') !== [...input.tools].sort().join(',')) {
      throw new Error('Invalid reviewed control.');
    }
    ids.add(row.id);
    if (!Object.hasOwn(sources, row.source)) sources[row.source] = empty();
    for (const tool of input.tools) {
      const status = row.outcomes[tool];
      if (!STATUSES.includes(status)) throw new Error('Invalid outcome.');
      const key = status === 'Found' ? (row.truth === 'present' ? 'trueFound' : 'falseFound')
        : status === 'Not found' ? (row.truth === 'present' ? 'falseNotFound' : 'trueNotFound')
          : status.toLowerCase();
      tools[tool][key]++;
      tools[tool].reviewed++;
      if (['unknown', 'blocked', 'abstained'].includes(key)) tools[tool].undecidedByTruth[row.truth][key]++;
      if (tool === 'probe') {
        sources[row.source][key]++;
        sources[row.source].reviewed++;
        if (['unknown', 'blocked', 'abstained'].includes(key)) sources[row.source].undecidedByTruth[row.truth][key]++;
      }
    }
  }
  return { tools, probeBySource: sources };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--aggregate') {
      throw new Error('Usage: node tools/compare-accuracy.js --aggregate PRIVATE_INPUT.json');
    }
    const fd = fs.openSync(process.argv[3], 'r');
    let data;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Input exceeds size limit or is not a regular file.');
      data = Buffer.alloc(MAX_BYTES + 1);
      const size = fs.readSync(fd, data, 0, data.length, 0);
      if (size > MAX_BYTES) throw new Error('Input exceeds size limit.');
      data = data.subarray(0, size);
    } finally {
      fs.closeSync(fd);
    }
    const { getScanSites } = require('../lib/config');
    let input;
    try { input = JSON.parse(data); } catch { throw new Error('Invalid JSON input.'); }
    console.log(JSON.stringify(aggregate(input, getScanSites().map(site => site.name)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { aggregate, MAX_CONTROLS, MAX_BYTES };
