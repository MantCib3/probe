'use strict';

const { isBlockedHost } = require('./net-guard');

const MAX_REQUESTS = 2400;
const MAX_REQUESTS_PER_HOST = 20;

function createRecursiveBudget({ requests, perHost }) {
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > MAX_REQUESTS ||
      !Number.isSafeInteger(perHost) || perHost < 1 || perHost > MAX_REQUESTS_PER_HOST) {
    throw new RangeError('Invalid recursive request budget');
  }
  let used = 0;
  const hosts = new Map();
  function reserve(url, signal) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'cancelled' });
    let target;
    try { target = new URL(url); } catch (_) { throw new TypeError('Invalid request URL'); }
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
        isBlockedHost(target.hostname)) throw new TypeError('Invalid request URL');
    const host = target.hostname.toLowerCase().replace(/\.$/, '');
    if (used >= requests) throw Object.assign(new Error('Request budget exhausted'), { code: 'budget_exhausted' });
    const count = hosts.get(host) || 0;
    if (count >= perHost) throw Object.assign(new Error('Host budget exhausted'), { code: 'host_budget_exhausted' });
    used++;
    hosts.set(host, count + 1);
  }
  return {
    reserve,
    guard: ({ url, signal }) => () => reserve(url, signal),
    snapshot: () => ({ used, requests, perHost, hosts: Object.fromEntries(hosts) }),
  };
}

module.exports = { createRecursiveBudget, MAX_REQUESTS, MAX_REQUESTS_PER_HOST };
