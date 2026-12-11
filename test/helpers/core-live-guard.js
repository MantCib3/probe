'use strict';

const { isBlockedHost } = require('../../lib/net-guard');
const { parseRobotsTxt } = require('../../lib/engine-robots');
const { requestPublic, statusRules } = require('../../lib/engine-robots-fetch');

const MAX_REQUESTS = 1000;
const HOST_GAP_MS = 1000;

function createGuard({ request = requestPublic, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), deadline = Infinity } = {}) {
  const policies = new Map();
  const nextRequest = new Map();
  let requests = 0;

  async function reserve(hostname) {
    if (now() >= deadline) throw new Error('Live test time limit reached');
    if (requests >= MAX_REQUESTS) throw new Error('Live test request cap reached');
    requests++;
    const delay = Math.max(0, (nextRequest.get(hostname) || 0) - now());
    if (delay) await wait(delay);
    if (now() >= deadline) throw new Error('Live test time limit reached');
    nextRequest.set(hostname, now() + HOST_GAP_MS);
  }

  async function guard(value, options) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || isBlockedHost(url.hostname) ||
        /(?:^|\/)(?:log-?in|sign-?(?:in|up)|register|oauth)(?:\/|$)/i.test(url.pathname) ||
        [...url.searchParams.keys()].some(key => /(?:token|secret|password|api.?key)/i.test(key))) {
      throw new Error('Non-public, credentialed, or login URL held');
    }
    if (options.method !== 'GET' || Object.keys(options.headers).some(key => /^(?:authorization|proxy-authorization|cookie)$/i.test(key))) {
      throw new Error('Non-GET or credentialed request held');
    }
    const userAgent = Object.entries(options.headers).find(([key]) => key.toLowerCase() === 'user-agent')?.[1];
    if (typeof userAgent !== 'string' || !userAgent) throw new Error('Missing user agent');

    if (!policies.has(url.origin)) {
      await reserve(url.hostname);
      const response = await request(new URL('/robots.txt', url.origin).href);
      statusRules(response, new Date(now()).toISOString());
      policies.set(url.origin, response.statusCode === 404 || response.statusCode === 410 ? '' : response.body);
    }
    const policy = policies.get(url.origin);
    const target = `${url.pathname}${url.search}`;
    if (!parseRobotsTxt(policy, 'PROBE').allows(target) || !parseRobotsTxt(policy, userAgent).allows(target)) {
      throw new Error('Robots policy disallows the requested path');
    }
    await reserve(url.hostname);
  }

  return { guard, requestCount: () => requests };
}

module.exports = { createGuard, MAX_REQUESTS };
