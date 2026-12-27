'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const baseline = require('./staging-gate-baseline.json');
const tokens = new RegExp(['PROBE_' + 'STAGING', 'RENDER_SERVICE_' + 'NAME',
  'PROBE_SERVICE_' + 'NAME'].join('|'), 'g');
const files = execFileSync('git', ['ls-files', '-z', '--cached'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(file => file.endsWith('.js') && !file.startsWith('test/') &&
    !file.endsWith('.min.js') && file !== 'lib/config.js');
const counts = Object.create(null);
for (const file of files) {
  const filename = path.join(root, file);
  if (!fs.existsSync(filename)) continue;
  const count = (fs.readFileSync(filename, 'utf8').match(tokens) || []).length;
  if (count) counts[file] = count;
}

let failed = false;
for (const file of new Set([...Object.keys(baseline), ...Object.keys(counts)])) {
  const actual = counts[file] || 0;
  const expected = baseline[file] || 0;
  if (actual === expected) continue;
  failed = true;
  if (actual < expected) {
    console.error(`${file}: token count decreased from ${expected} to ${actual}; shrink the baseline.`);
  } else {
    console.error(`${file}: token count increased from ${expected} to ${actual}; use isStagingDeployment(env) from lib/config.js.`);
  }
}
if (failed) process.exitCode = 1;
