'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { resolveClientIp } = require('../lib/request');

const headers = {
  'cf-connecting-ip': '192.0.2.1',
  'x-real-ip': '192.0.2.2',
  'x-forwarded-for': '192.0.2.3, 192.0.2.4',
};
const request = (overrides = {}, remoteAddress = '192.0.2.5') => ({
  headers: { ...headers, ...overrides },
  socket: { remoteAddress },
});

test('untrusted headers cannot override the socket', () => {
  assert.equal(resolveClientIp(request(), {}), '192.0.2.5');
  assert.equal(resolveClientIp({ headers, socket: {} }, {}), '0.0.0.0');
});

test('Cloudflare mode trusts only a valid CF-Connecting-IP', () => {
  const flags = { cfFronted: true };
  assert.equal(resolveClientIp(request(), flags), '192.0.2.1');
  for (const value of [undefined, '', '  ', 'invalid', '192.0.2.1, 192.0.2.2']) {
    assert.equal(resolveClientIp(request({ 'cf-connecting-ip': value }), flags), '192.0.2.5');
  }
});

test('Railway mode trusts only a valid single X-Real-IP', () => {
  const flags = { trustXRealIp: true };
  assert.equal(resolveClientIp(request(), flags), '192.0.2.2');
  for (const value of [undefined, '', '  ', 'invalid', '192.0.2.1, 192.0.2.2']) {
    assert.equal(resolveClientIp(request({ 'x-real-ip': value }), flags), '192.0.2.5');
  }
});

test('proxy mode trusts only the actual rightmost X-Forwarded-For entry', () => {
  const flags = { trustProxy: true };
  assert.equal(resolveClientIp(request(), flags), '192.0.2.4');
  for (const value of [undefined, '', '  ', '192.0.2.3, ', '192.0.2.3, invalid']) {
    assert.equal(resolveClientIp(request({ 'x-forwarded-for': value }), flags), '192.0.2.5');
  }
});

test('trusted headers take precedence and invalid or missing values fall through', () => {
  assert.equal(resolveClientIp(request(), { cfFronted: true, trustXRealIp: true }), '192.0.2.1');
  assert.equal(resolveClientIp(request(), { trustXRealIp: true, trustProxy: true }), '192.0.2.2');
  const all = { cfFronted: true, trustXRealIp: true, trustProxy: true };
  assert.equal(resolveClientIp(request(), all), '192.0.2.1');
  assert.equal(resolveClientIp(request({ 'cf-connecting-ip': undefined }), all), '192.0.2.2');
  assert.equal(resolveClientIp(request({ 'cf-connecting-ip': 'invalid' }), all), '192.0.2.2');
  assert.equal(resolveClientIp(request({ 'cf-connecting-ip': '', 'x-real-ip': 'invalid' }), all), '192.0.2.4');
  assert.equal(resolveClientIp(request({ 'cf-connecting-ip': 'invalid' }),
    { cfFronted: true, trustProxy: true }), '192.0.2.4');
});

test('trusted IPv6 addresses are accepted and trimmed', () => {
  for (const [header, flags] of [
    ['cf-connecting-ip', { cfFronted: true }],
    ['x-real-ip', { trustXRealIp: true }],
    ['x-forwarded-for', { trustProxy: true }],
  ]) {
    assert.equal(resolveClientIp(request({ [header]: ' 2001:db8::1  ' }), flags), '2001:db8::1');
  }
});

test('getClientIp delegates using disabled environment flags', () => {
  const env = { ...process.env };
  delete env.CF_FRONTED;
  delete env.TRUST_X_REAL_IP;
  delete env.TRUST_PROXY;
  const result = spawnSync(process.execPath, ['-e',
    `const { getClientIp } = require('./lib/request');
     process.stdout.write(getClientIp({ headers: ${JSON.stringify(headers)}, socket: { remoteAddress: '192.0.2.5' } }));`,
  ], { cwd: require('node:path').join(__dirname, '..'), env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '192.0.2.5');
});
