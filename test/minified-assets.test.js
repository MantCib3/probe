'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { ASSETS, minifyJavaScript, minifyCss } = require('../build-assets');

const root = path.join(__dirname, '..');

for (const { input, output, type } of ASSETS) {
  test(`${output} matches ${input}`, async () => {
    const source = await fs.readFile(path.join(root, input), 'utf8');
    const committed = await fs.readFile(path.join(root, output), 'utf8');
    const minified = await (type === 'js' ? minifyJavaScript : minifyCss)(source, input);
    assert.equal(committed, minified, `${output} is stale; run npm run build:assets`);
  });
}
