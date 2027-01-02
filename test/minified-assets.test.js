'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { ASSETS, buildAsset } = require('../build-assets');

const root = path.join(__dirname, '..');

function assertFresh(committed, minified, output) {
  assert.deepEqual(committed, Buffer.from(minified), `${output} is stale; run npm run build:assets`);
}

for (const asset of ASSETS) {
  test(`${asset.output} matches its sources`, async () => {
    const committed = await fs.readFile(path.join(root, asset.output));
    const minified = await buildAsset(asset);
    assertFresh(committed, minified, asset.output);
  });
}

test('stale guard rejects a tampered minified asset', async () => {
  const asset = ASSETS.find(({ output }) => output === 'script.min.js');
  const minified = await buildAsset(asset);
  const committed = await fs.readFile(path.join(root, asset.output));
  assert.throws(() => assertFresh(Buffer.concat([committed, Buffer.from(' ')]), minified, asset.output), /script\.min\.js is stale/);
});

test('script bundle loads helpers before the application', async () => {
  const asset = ASSETS.find(({ output }) => output === 'script.min.js');
  assert.deepEqual(asset.inputs, ['node_modules/libphonenumber-js/bundle/libphonenumber-max.js',
    'client/util.js', 'client/profile-fields.js', 'client/profile-model.js',
    'client/evidence-grade.js', 'lib/capture-honesty.js', 'lib/trace-presentation.js', 'client/analyst-core.js',
    'client/recursive-expansion.js', 'client/recursive-expansion-ui.js', 'script.js']);
  const util = await Promise.all(asset.inputs.slice(1, 4).map(file => fs.readFile(path.join(root, file), 'utf8')));
  const context = vm.createContext({ URL });
  vm.runInContext(util.join('\n;\n') + '\nglobalThis.result = [encodePlainText("<test>"), mdUrl("https://example.test/"), validateUsername("alice")];', context);
  assert.deepEqual(Array.from(context.result), ['&lt;test&gt;', 'https://example.test/', null]);
});

test('multiple inputs are concatenated in order before minification', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-assets-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'first.js'), 'globalThis.order = [1] // boundary');
  await fs.writeFile(path.join(directory, 'second.js'), '[2].forEach(value => globalThis.order.push(value))');
  const result = await buildAsset({ inputs: ['first.js', 'second.js'], type: 'js' }, directory);
  const context = {};
  vm.runInNewContext(result, context);
  assert.deepEqual(Array.from(context.order), [1, 2]);
});
