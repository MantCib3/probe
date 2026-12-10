'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { URL } = require('node:url');

const MAX_POLICY_AGE_MS = 24 * 60 * 60 * 1000;

function ruleRegex(rulePath) {
  const endAnchored = rulePath.endsWith('$');
  const source = rulePath.replace(/\$$/, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${source}${endAnchored ? '$' : ''}`);
}

function rulesAllow(rules, requestPath) {
  const request = String(requestPath || '/');
  const matches = rules.map(rule => ({ ...rule, regex: ruleRegex(rule.path) }))
    .filter(rule => rule.regex.test(request));
  if (!matches.length) return true;
  matches.sort((a, b) => b.path.replace(/[*$]/g, '').length - a.path.replace(/[*$]/g, '').length);
  const specificity = matches[0].path.replace(/[*$]/g, '').length;
  return matches
    .filter(rule => rule.path.replace(/[*$]/g, '').length === specificity)
    .some(rule => rule.allow);
}

function validRuleList(rules) {
  return Array.isArray(rules) && rules.every(rule => rule && typeof rule.allow === 'boolean' &&
    typeof rule.path === 'string' && rule.path.startsWith('/') && rule.path.length <= 2048);
}

function freshPolicyWindow(checkedAtValue, expiresAtValue, now) {
  if (!Number.isFinite(Date.parse(checkedAtValue)) || !Number.isFinite(Date.parse(expiresAtValue))) return false;
  const checkedAt = Date.parse(checkedAtValue);
  const expiresAt = Date.parse(expiresAtValue);
  return checkedAt <= now && expiresAt > now && expiresAt - checkedAt <= MAX_POLICY_AGE_MS;
}

function parseRobotsTxt(text, userAgent = 'PROBE') {
  if (typeof text !== 'string') throw new TypeError('robots.txt content must be text');
  const groups = [];
  let group = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#', 1)[0].trim();
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === 'user-agent') {
      if (!group || group.rules.length) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && (key === 'allow' || key === 'disallow') && value) {
      group.rules.push({ allow: key === 'allow', path: value, regex: ruleRegex(value) });
    }
  }
  const agent = userAgent.toLowerCase();
  const specificMatches = groups.flatMap(item => item.agents
    .filter(value => value !== '*' && value && agent.includes(value))
    .map(value => ({ item, specificity: value.length })));
  const maximumSpecificity = specificMatches.reduce((maximum, match) =>
    Math.max(maximum, match.specificity), 0);
  const selected = maximumSpecificity
    ? [...new Set(specificMatches
      .filter(match => match.specificity === maximumSpecificity)
      .map(match => match.item))]
    : groups.filter(item => item.agents.includes('*'));
  const rules = selected.flatMap(item => item.rules);
  return {
    rules: rules.map(({ allow, path: rulePathValue }) => ({ allow, path: rulePathValue })),
    allows: requestPath => rulesAllow(rules.map(({ allow, path: rulePathValue }) =>
      ({ allow, path: rulePathValue })), requestPath),
  };
}

function validateCachedPolicy(policy, instanceId, origin, now = Date.now()) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      policy.instanceId !== instanceId || policy.origin !== origin ||
      typeof policy.redirected !== 'boolean' || !validRuleList(policy.rules) ||
      !freshPolicyWindow(policy.checkedAt, policy.expiresAt, now)) return false;
  const chain = policy.redirectChain || [];
  if (!Array.isArray(chain) || chain.length > 5 || (!policy.redirected && chain.length) ||
      (policy.redirected && !chain.length)) return false;
  return chain.every(hop => {
    if (!hop || typeof hop.url !== 'string' || !validRuleList(hop.destinationRules) ||
        hop.destinationRobotsRedirected !== false ||
        !freshPolicyWindow(hop.destinationCheckedAt, hop.destinationExpiresAt, now)) return false;
    let destination;
    try { destination = new URL(hop.url); } catch (_) { return false; }
    const hostname = destination.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (destination.protocol !== 'https:' || destination.username || destination.password ||
        net.isIP(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.home.arpa') ||
        !rulesAllow(hop.destinationRules, `${destination.pathname}${destination.search}`)) return false;
    return true;
  });
}

function loadRobotsCache(filePath, instances, now = Date.now()) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Engine robots cache path must be absolute');
  }
  let contents;
  try { contents = fs.readFileSync(filePath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const document = JSON.parse(contents);
  if (!document || document.schemaVersion !== 1 || !Array.isArray(document.policies)) {
    throw new TypeError('Engine robots cache has an unsupported schema');
  }
  if (new Set(document.policies.map(policy => policy && policy.instanceId)).size !== document.policies.length) {
    throw new TypeError('Engine robots cache contains duplicate instance policies');
  }
  const byId = new Map(document.policies.map(policy => [policy && policy.instanceId, policy]));
  const policies = new Map();
  for (const instance of instances) {
    const origin = new URL(instance.baseUrl).origin;
    const policy = byId.get(instance.id);
    if (validateCachedPolicy(policy, instance.id, origin, now)) policies.set(instance.id, { ...policy });
  }
  return policies;
}

function robotsAllows(policy, url, now = Date.now()) {
  if (!policy || !validateCachedPolicy(policy, policy.instanceId, policy.origin, now)) return false;
  let parsed;
  try { parsed = new URL(url); } catch (_) { return false; }
  if (parsed.origin !== policy.origin) return false;
  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
  return rulesAllow(policy.rules, pathAndQuery);
}

module.exports = {
  MAX_POLICY_AGE_MS,
  loadRobotsCache,
  parseRobotsTxt,
  robotsAllows,
  validateCachedPolicy,
};
