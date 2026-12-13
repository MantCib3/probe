'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

for (const filename of ['script.js', 'script.min.js']) {
  for (const available of [true, false]) {
    test(`${filename} loads ${available ? 'configured' : 'fallback'} sitekey for aux`, async () => {
      let requests = 0;
      const warnings = [];
      let rendered;
      const context = vm.createContext({
        URL, setTimeout,
        AbortSignal: { timeout: milliseconds => {
          assert.equal(milliseconds, 2500);
          return AbortSignal.timeout(milliseconds);
        } },
        console: { warn: message => warnings.push(message), error: () => {} },
        fetch: async () => {
          requests++;
          if (!available) throw new Error('offline fixture');
          return { ok: true, json: async () => ({ turnstileSitekey: 'fixture-sitekey' }) };
        },
        window: { turnstile: { render: (_container, options) => { rendered = options; return 1; } } },
        document: { getElementById: () => ({}), addEventListener: () => {} },
      });
      vm.runInContext(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), context);
      const sitekey = await vm.runInContext('loadTurnstileSitekey()', context);
      assert.equal(await vm.runInContext('loadTurnstileSitekey()', context), sitekey);
      context.fixtureSitekey = sitekey;
      vm.runInContext("mountTurnstile('aux', 'fixture', fixtureSitekey)", context);
      assert.equal(rendered.sitekey, available ? 'fixture-sitekey' : '0x4AAAAAADFTcr011fUWBkXS');
      assert.equal(rendered.action, 'aux');
      assert.equal(requests, 1);
      assert.equal(warnings.length, available ? 0 : 1);
    });
  }

  test(`${filename} falls back if timeout support is unavailable`, async () => {
    const warnings = [];
    const context = vm.createContext({
      URL, setTimeout, AbortSignal: {},
      console: { warn: message => warnings.push(message), error: () => {} },
      document: { getElementById: () => null, addEventListener: () => {} },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), context);
    assert.equal(await vm.runInContext('loadTurnstileSitekey()', context), '0x4AAAAAADFTcr011fUWBkXS');
    assert.equal(warnings.length, 1);
  });
}
