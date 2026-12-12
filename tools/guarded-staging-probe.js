'use strict';

const { parseRobotsTxt } = require('../lib/engine-robots');
const { requestPublic, statusRules } = require('../lib/engine-robots-fetch');
const { isBlockedHost } = require('../lib/net-guard');

const POLICY_MAX_AGE_MS = 60 * 60 * 1000;

function held(code) {
  return Object.assign(new Error(code), { code });
}

function createGuardedStagingProbe({ budget, requestRobots = requestPublic, now = Date.now } = {}) {
  if (!budget || typeof budget.reserve !== 'function') throw new TypeError('A durable census budget is required');
  const policies = new Map();
  const reserve = host => {
    const reservation = budget.reserve(host.toLowerCase().replace(/\.$/, ''));
    const current = now();
    if (!reservation || !Number.isSafeInteger(reservation.reservedAt) || !Number.isSafeInteger(reservation.sendBy) ||
        current < reservation.reservedAt || current > reservation.sendBy) {
      throw held('staging_guard_reservation_expired');
    }
  };

  async function allowed(target, ua, signal) {
    let policy = policies.get(target.origin);
    if (!policy || now() < policy.checkedAt || now() - policy.checkedAt >= POLICY_MAX_AGE_MS) {
      reserve(target.hostname);
      let response;
      try {
        response = await requestRobots(new URL('/robots.txt', target.origin).href);
        statusRules(response, new Date(now()).toISOString());
      } catch (_) {
        throw held('staging_guard_robots_unavailable');
      }
      policy = { statusCode: response.statusCode, body: response.body, checkedAt: now() };
      policies.set(target.origin, policy);
    }
    if (signal?.aborted) throw held('staging_guard_cancelled');
    if (policy.statusCode !== 404 && policy.statusCode !== 410 &&
        !parseRobotsTxt(policy.body, ua).allows(`${target.pathname}${target.search}`)) {
      throw held('staging_guard_robots_disallowed');
    }
  }

  function targetFor(url) {
    let target;
    try { target = new URL(url); } catch (_) { throw held('staging_guard_invalid_url'); }
    if (target.protocol !== 'https:' || target.username || target.password || target.port ||
        isBlockedHost(target.hostname)) throw held('staging_guard_invalid_url');
    return target;
  }

  return function guardForSite(site, username) {
    let initialOrigin;
    return async ({ url, method, headers, signal }) => {
      const target = targetFor(url);
      if (method !== 'GET') throw held('staging_guard_non_get');
      if (signal?.aborted) throw held('staging_guard_cancelled');
      initialOrigin ||= target.origin;
      if (target.origin !== initialOrigin) throw held('staging_guard_cross_origin_redirect');
      const ua = Object.entries(headers).find(([name]) => name.toLowerCase() === 'user-agent')?.[1];
      if (!ua) throw held('staging_guard_missing_user_agent');
      const profile = targetFor(site.url.replace(/\{\}/g, encodeURIComponent(username)));
      await allowed(profile, ua, signal);
      await allowed(target, ua, signal);
      return () => reserve(target.hostname);
    };
  };
}

module.exports = { createGuardedStagingProbe };
