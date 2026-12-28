'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('staging gate ratchet scans tracked working-tree files and enforces the baseline', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-staging-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, contents) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const check = () => spawnSync(process.execPath, ['tools/check-staging-gate.js'], { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  write('tools/check-staging-gate.js', fs.readFileSync(path.join(__dirname, '../tools/check-staging-gate.js')));
  write('tools/staging-gate-baseline.json', JSON.stringify({ 'existing.js': 1 }));
  write('existing.js', 'process.env.PROBE_STAGING;\n');
  write('lib/config.js', 'process.env.PROBE_STAGING;\n');
  write('test/ignored.js', 'process.env.PROBE_STAGING;\n');
  write('ignored.min.js', 'process.env.PROBE_STAGING;\n');
  git('add', '.');
  assert.equal(check().status, 0);

  write('new.js', 'process.env.RENDER_SERVICE_NAME;\n');
  assert.equal(check().status, 0);
  git('add', 'new.js');
  let result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /new\.js:.*use isStagingDeployment\(env\) from lib\/config\.js/);

  write('new.js', '');
  write('existing.js', 'process.env.PROBE_STAGING; process.env.PROBE_SERVICE_NAME;\n');
  result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /existing\.js: token count increased from 1 to 2/);

  write('existing.js', '');
  result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /existing\.js:.*shrink the baseline/);
  fs.unlinkSync(path.join(root, 'existing.js'));
  result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /existing\.js:.*shrink the baseline/);
  write('tools/staging-gate-baseline.json', '{}');
  assert.equal(check().status, 0);
});
