'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { URL } = require('node:url');
const { loadRobotsCache } = require('./engine-robots');

const BATTERY_VERSION = 'v1.0';
const LIGHT_CHECK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FULL_BATTERY_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
const MIN_ROUND_GAP_MS = 60 * 60 * 1000;
const USERNAME_TOKEN = '{username}';
function committedTextHash(filePath) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')).digest('hex');
}
const BATTERY_SPEC_SHA256 = committedTextHash(path.join(__dirname, '..', 'docs', 'testing', 'battery-v1.md'));
const BATTERY_SCRIPT_SHA256 = committedTextHash(path.join(__dirname, 'engine-battery.js'));
const VALID_OVERRIDE_FIELDS = new Set([
  'checkPath', 'profilePath', 'positiveMarkers', 'absenceMarkers',
  'loginWallMarkers', 'errorMarkers',
]);

function fail(message) {
  throw new TypeError(`Invalid engine catalog: ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function validatePathTemplate(value, label) {
  if (typeof value !== 'string' || !value.startsWith('/') ||
      value.split(USERNAME_TOKEN).length !== 2 ||
      /[\u0000-\u0020\\]/.test(value) || /(^|\/)\.\.?($|\/)/.test(value)) {
    fail(`${label} must be a safe absolute path with one {username}`);
  }
}

function validateMarkerList(value, label) {
  if (!Array.isArray(value) || value.some(marker =>
    typeof marker !== 'string' || !marker.trim() || marker.length > 512)) {
    fail(`${label} must be an array of nonempty strings`);
  }
}

function hasOnlyKeys(value, allowedKeys) {
  return Object.keys(value).every(key => allowedKeys.includes(key));
}

function validFixtureEvidence(evidence, now = Date.now()) {
  if (!isPlainObject(evidence) || !hasOnlyKeys(evidence, [
    'sourceDerivedSoft404', 'sourceDerivedHard404', 'blockedResponses', 'redirect',
    'identityMarkerByteOffset', 'readLimitBytes',
  ])) return false;

  const hasSoft404 = Object.hasOwn(evidence, 'sourceDerivedSoft404');
  const hasHard404 = Object.hasOwn(evidence, 'sourceDerivedHard404');
  const validAbsence = (record, hard) => {
    if (!isPlainObject(record) || !hasOnlyKeys(record, [
      'sourceDerived', 'sanitized', 'sha256', 'statusCode', 'status', 'capturedAt',
      ...(hard ? ['positiveStatusCode', 'positiveStatus'] : []),
    ]) || record.sourceDerived !== true || record.sanitized !== true ||
        typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256) ||
        (hard
          ? record.statusCode !== 404 || !['unknown', 'not_found'].includes(record.status) ||
            record.positiveStatusCode !== 200 || record.positiveStatus !== 'found'
          : record.statusCode !== 200 ||
            !['unknown', 'not_found', 'blocked', 'error', 'timeout'].includes(record.status))) return false;
    const capturedAt = Date.parse(record.capturedAt);
    return Number.isFinite(capturedAt) && capturedAt <= now &&
      now - capturedAt <= FULL_BATTERY_MAX_AGE_MS;
  };
  if ((!hasSoft404 && !hasHard404) ||
      (hasSoft404 && !validAbsence(evidence.sourceDerivedSoft404, false)) ||
      (hasHard404 && !validAbsence(evidence.sourceDerivedHard404, true))) return false;

  if ((Object.hasOwn(evidence, 'blockedResponses') &&
      (!Array.isArray(evidence.blockedResponses) || evidence.blockedResponses.length !== 4 ||
      evidence.blockedResponses.some(item => !isPlainObject(item) ||
        !hasOnlyKeys(item, ['kind', 'statusCode', 'status']) ||
        !['http', 'challenge'].includes(item.kind) ||
        !Number.isInteger(item.statusCode) ||
        (item.kind === 'challenge' && item.statusCode !== 200) ||
        (item.kind === 'http' && ![403, 429, 500].includes(item.statusCode)) ||
        !['blocked', 'unknown'].includes(item.status)) ||
      [403, 429, 500].some(statusCode =>
        !evidence.blockedResponses.some(item => item.kind === 'http' && item.statusCode === statusCode)) ||
      evidence.blockedResponses.filter(item => item.kind === 'challenge').length !== 1)) ||
      (Object.hasOwn(evidence, 'redirect') &&
      (!isPlainObject(evidence.redirect) ||
      !hasOnlyKeys(evidence.redirect, ['statusCode', 'status', 'identityLost']) ||
      ![301, 302, 303, 307, 308].includes(evidence.redirect.statusCode) ||
      evidence.redirect.status !== 'unknown' ||
      evidence.redirect.identityLost !== true)) ||
      !Number.isSafeInteger(evidence.identityMarkerByteOffset) ||
      evidence.identityMarkerByteOffset < 0 ||
      evidence.readLimitBytes !== 32768 ||
      evidence.identityMarkerByteOffset >= evidence.readLimitBytes) return false;
  return true;
}

function validateTemplates(templates) {
  if (!isPlainObject(templates)) fail('templates must be an object');
  for (const [engineId, template] of Object.entries(templates)) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(engineId) || !isPlainObject(template)) {
      fail('template identifiers and values are invalid');
    }
    if (typeof template.name !== 'string' || typeof template.enabled !== 'boolean' ||
        !['full', 'found-only'].includes(template.mode)) {
      fail(`${engineId} needs a name, enabled flag, and supported mode`);
    }
    const templateKeys = new Set([
      'name', 'enabled', 'mode', 'profilePath', 'checkPath', 'identity', 'positiveJsonPointer',
      'ambiguousAbsenceStatuses', 'positiveMarkers', 'absenceMarkers', 'loginWallMarkers',
      'errorMarkers', 'allowedOverrides',
    ]);
    for (const key of Object.keys(template)) {
      if (!templateKeys.has(key)) fail(`${engineId} contains unsupported template field "${key}"`);
    }
    validatePathTemplate(template.profilePath, `${engineId}.profilePath`);
    validatePathTemplate(template.checkPath, `${engineId}.checkPath`);
    if (!['discourse-json-username', 'xenforo-member-link'].includes(template.identity)) {
      fail(`${engineId}.identity is unsupported`);
    }
    if (!Array.isArray(template.allowedOverrides) ||
        template.allowedOverrides.some(key => !VALID_OVERRIDE_FIELDS.has(key))) {
      fail(`${engineId}.allowedOverrides contains an unsupported field`);
    }
    for (const field of ['positiveMarkers', 'absenceMarkers', 'loginWallMarkers', 'errorMarkers']) {
      if (template[field] !== undefined) validateMarkerList(template[field], `${engineId}.${field}`);
    }
    if (template.identity === 'discourse-json-username') {
      if (template.mode !== 'found-only' || typeof template.positiveJsonPointer !== 'string' ||
          !template.positiveJsonPointer.startsWith('/') ||
          template.positiveJsonPointer.slice(1).split('/').some(part =>
            /~(?![01])/.test(part) || ['__proto__', 'prototype', 'constructor'].includes(
              part.replace(/~1/g, '/').replace(/~0/g, '~'))) ||
          !Array.isArray(template.ambiguousAbsenceStatuses) ||
          template.ambiguousAbsenceStatuses.some(status => ![404, 410].includes(status))) {
        fail(`${engineId} has invalid found-only JSON semantics`);
      }
    }
    if (template.identity === 'xenforo-member-link' &&
        (template.mode !== 'full' || !template.positiveMarkers || !template.absenceMarkers ||
         !template.loginWallMarkers)) {
      fail(`${engineId} has incomplete full-mode marker rules`);
    }
  }
}

function parseBaseUrl(value, label) {
  let url;
  try { url = new URL(value); } catch (_) { fail(`${label} is not a valid URL`); }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') ||
      hostname.endsWith('.internal') || hostname.endsWith('.home.arpa') ||
      net.isIP(hostname) || url.port) {
    fail(`${label} must be a public HTTPS origin without credentials, query, fragment, or port`);
  }
  return url;
}

function validateOverrides(overrides, template, engineId) {
  if (!isPlainObject(overrides)) fail(`${engineId}.overrides must be an object`);
  const allowed = new Set(template.allowedOverrides);
  const unsupported = [];
  for (const [field, value] of Object.entries(overrides)) {
    if (!allowed.has(field)) {
      unsupported.push(field);
      continue;
    }
    if (field === 'profilePath' || field === 'checkPath') {
      validatePathTemplate(value, `${engineId}.overrides.${field}`);
    } else {
      validateMarkerList(value, `${engineId}.overrides.${field}`);
    }
  }
  return unsupported;
}

function validateAdmission(instance, template, now = Date.now()) {
  const admission = instance.admission;
  if (instance.state !== 'admitted' || instance.approved !== true || instance.automatic !== true ||
      instance.egressPath !== 'free' || (instance.unsupportedOverrideKeys || []).length ||
      !isPlainObject(admission)) return false;
  if (![admission.knownPositiveCount, admission.independentlyVerifiedPositiveCount,
    admission.negativeCount, admission.finalPositiveRechecks].every(Number.isSafeInteger)) return false;
  if (admission.status !== 'passed' || admission.batteryVersion !== BATTERY_VERSION ||
      admission.batterySpecSha256 !== BATTERY_SPEC_SHA256 ||
      admission.batteryScriptSha256 !== BATTERY_SCRIPT_SHA256 ||
      !validFixtureEvidence(admission.fixtureEvidence, now) ||
      admission.mode !== template.mode || admission.knownPositiveCount < 5 ||
      admission.independentlyVerifiedPositiveCount < 2 || admission.negativeCount !== 3 ||
      admission.finalPositiveRechecks !== 3 || !Array.isArray(admission.roundsAt) ||
      admission.roundsAt.length !== 3) return false;

  const rounds = admission.roundsAt.map(Date.parse);
  if (rounds.some(value => !Number.isFinite(value)) ||
      rounds.some((value, index) => index > 0 && value - rounds[index - 1] < MIN_ROUND_GAP_MS)) return false;

  const fullAt = Date.parse(admission.lastFullPassedAt);
  const lightAt = Date.parse(admission.lastLightPassedAt);
  return Number.isFinite(fullAt) && Number.isFinite(lightAt) &&
    Math.abs(fullAt - rounds[2]) < 1000 &&
    fullAt <= now && now - fullAt <= FULL_BATTERY_MAX_AGE_MS &&
    lightAt <= now && now - lightAt <= LIGHT_CHECK_MAX_AGE_MS;
}

function validateBulkAdmission(instance, template, now = Date.now()) {
  const admission = instance.admission;
  if (instance.state !== 'admitted' || instance.approved !== true || instance.automatic !== true ||
      instance.egressPath !== 'free' || (instance.unsupportedOverrideKeys || []).length ||
      !isPlainObject(admission)) return false;
  // These hashes establish evidence shape only; the registry builder verifies the source files.
  return admission.admissionKind === 'bulk' && admission.status === 'passed' &&
    admission.batch === 'phase4-bulk-discourse' &&
    typeof admission.bulkResultsSha256 === 'string' && /^[a-f0-9]{64}$/.test(admission.bulkResultsSha256) &&
    typeof admission.manifestSha256 === 'string' && /^[a-f0-9]{64}$/.test(admission.manifestSha256) &&
    typeof admission.passedAt === 'string' && Number.isFinite(Date.parse(admission.passedAt)) &&
    typeof admission.lastLightPassedAt === 'string' &&
    Number.isFinite(Date.parse(admission.lastLightPassedAt)) &&
    admission.lastLightPassedAt === admission.passedAt &&
    ['expected-absence', 'non-404'].includes(admission.reason) &&
    ['discourse-json', 'discourse-html'].includes(admission.engine);
}

function promotedSourceIsCurrent(site, now = Date.now(), template = null) {
  const admission = site && site.engineProvenance;
  return Boolean(admission && validateAdmission({
    state: 'admitted',
    approved: true,
    automatic: true,
    egressPath: 'free',
    admission,
  }, template || { mode: admission.mode }, now));
}

function engineSiteIsCurrent(site, catalog, now = Date.now()) {
  if (!site || !site.engineId) return true;
  const template = catalog.templates[site.engineId];
  if (!template || !template.enabled) return false;
  if (site.engineProvenance) {
    return site.engineProvenance.engineId === site.engineId &&
      promotedSourceIsCurrent(site, now, template);
  }
  const instance = catalog.instances.find(item => item.id === site.engineInstanceId);
  return Boolean(instance && (validateAdmission(instance, template, now) ||
    validateBulkAdmission(instance, template, now)));
}

function validateRegistry(templates, instances) {
  if (!Array.isArray(instances)) fail('instances must be an array');
  const ids = new Set();
  const hosts = new Set();
  const unsupportedOverrides = new Map();
  for (const instance of instances) {
    if (!isPlainObject(instance) || typeof instance.id !== 'string' ||
        !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(instance.id) ||
        typeof instance.engineId !== 'string' || !templates[instance.engineId]) {
      fail('each instance needs a valid id and known engineId');
    }
    const instanceKeys = new Set([
      'id', 'engineId', 'baseUrl', 'urlSubpath', 'state', 'approved',
      'automatic', 'egressPath', 'admission', 'overrides',
    ]);
    for (const key of Object.keys(instance)) {
      if (!instanceKeys.has(key)) fail(`${instance.id} contains unsupported field "${key}"`);
    }
    if (!['candidate', 'admitted', 'held', 'parked', 'retired'].includes(instance.state) ||
        typeof instance.approved !== 'boolean' || typeof instance.automatic !== 'boolean' ||
        !['free', 'paid'].includes(instance.egressPath)) {
      fail(`${instance.id} needs valid state, approval, automation, and egress fields`);
    }
    if (ids.has(instance.id)) fail(`duplicate instance id "${instance.id}"`);
    ids.add(instance.id);
    const base = parseBaseUrl(instance.baseUrl, `${instance.id}.baseUrl`);
    const host = base.hostname.toLowerCase();
    if (hosts.has(host)) fail('duplicate host across engine instances');
    hosts.add(host);
    if (instance.urlSubpath !== undefined &&
        (typeof instance.urlSubpath !== 'string' ||
         (instance.urlSubpath && (!instance.urlSubpath.startsWith('/') ||
           /[\u0000-\u0020\\?#]/.test(instance.urlSubpath) ||
           /(^|\/)\.\.?($|\/)/.test(instance.urlSubpath))))) {
      fail(`${instance.id}.urlSubpath must be a safe absolute path`);
    }
    const overrides = instance.overrides === undefined ? {} : instance.overrides;
    const unsupported = validateOverrides(overrides, templates[instance.engineId], instance.engineId);
    if (unsupported.length) unsupportedOverrides.set(instance.id, unsupported);
    if (instance.admission !== undefined && !isPlainObject(instance.admission)) {
      fail(`${instance.id}.admission must be an object`);
    }
  }
  return unsupportedOverrides;
}

function loadEngineCatalog(root = path.join(__dirname, '..')) {
  const templatesPath = path.join(root, 'engine-templates.json');
  const sitesPath = path.join(root, 'engine-sites.json');
  const templatesSource = fs.readFileSync(templatesPath, 'utf8');
  const sitesSource = fs.readFileSync(sitesPath, 'utf8');
  const templateDoc = JSON.parse(templatesSource);
  const sitesDoc = JSON.parse(sitesSource);
  if (templateDoc.schemaVersion !== 1 || sitesDoc.schemaVersion !== 1) {
    fail('unsupported schema version');
  }
  validateTemplates(templateDoc.templates);
  const unsupportedOverrides = validateRegistry(templateDoc.templates, sitesDoc.instances);
  return {
    templates: templateDoc.templates,
    instances: sitesDoc.instances.map(instance => ({
      ...instance,
      unsupportedOverrideKeys: unsupportedOverrides.get(instance.id) || [],
    })),
    templatesSource,
    sitesSource,
  };
}

function mergeTemplate(template, overrides) {
  const policy = { ...template };
  for (const [field, value] of Object.entries(overrides || {})) {
    policy[field] = Array.isArray(value) ? [...value] : value;
  }
  return policy;
}

function pathFor(instance, pathTemplate) {
  const base = parseBaseUrl(instance.baseUrl, `${instance.id}.baseUrl`);
  const prefix = `${base.pathname.replace(/\/+$/, '')}${instance.urlSubpath || ''}`.replace(/\/+/g, '/');
  return `${base.origin}${prefix}${pathTemplate.replace(USERNAME_TOKEN, '{}')}`;
}

function toProbeSite(instance, template) {
  const policy = mergeTemplate(template, instance.overrides);
  const profileUrl = pathFor(instance, policy.profilePath);
  const checkUrl = pathFor(instance, policy.checkPath);
  return {
    name: `${template.name} — ${new URL(instance.baseUrl).hostname}`,
    category: 'forum',
    url: profileUrl,
    ...(template.identity === 'discourse-json-username' ? { apiUrl: checkUrl } : { checkUrl }),
    urlMain: instance.baseUrl,
    engineId: instance.engineId,
    engineInstanceId: instance.id,
    engineMode: template.mode,
    enginePolicy: policy,
  };
}

function countableInstances(catalog, now = Date.now()) {
  return catalog.instances.filter(instance => {
    const template = catalog.templates[instance.engineId];
    return template.enabled && (validateAdmission(instance, template, now) ||
      validateBulkAdmission(instance, template, now));
  }).map(instance => toProbeSite(instance, catalog.templates[instance.engineId]));
}

function enabledProbeSites(catalog, now = Date.now(), env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') return [];
  const sites = countableInstances(catalog, now);
  if (!sites.length) return [];
  const instances = sites.map(site => catalog.instances.find(instance => instance.id === site.engineInstanceId));
  return attachRuntimeSafety(sites, instances, now, env);
}

function enabledPromotedSites(staticSites, now = Date.now(), env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') return [];
  const sites = staticSites.filter(site => site.engineProvenance &&
    site.enginePolicy && site.enginePolicy.enabled &&
    promotedSourceIsCurrent(site, now, site.enginePolicy));
  if (!sites.length) return [];
  const instances = sites.map(site => ({ id: site.engineInstanceId, baseUrl: site.urlMain }));
  return attachRuntimeSafety(sites, instances, now, env);
}

function attachRuntimeSafety(sites, instances, now, env) {
  const ledgerPath = env.PROBE_ENGINE_LEDGER_PATH;
  const robotsPath = env.PROBE_ENGINE_ROBOTS_CACHE_PATH;
  const attemptCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (typeof ledgerPath !== 'string' || !path.isAbsolute(ledgerPath) ||
      typeof robotsPath !== 'string' || !path.isAbsolute(robotsPath) ||
      !Number.isSafeInteger(attemptCap) || attemptCap < 1) {
    fail('enabled egress requires absolute persistent ledger and robots-cache paths plus a positive daily attempt cap');
  }
  const policies = loadRobotsCache(robotsPath, instances, now);
  return sites.map((site, index) => ({
    ...site,
    engineRobotsPolicy: policies[index],
    engineLedgerPath: ledgerPath,
    engineAttemptCap: attemptCap,
  }));
}

module.exports = {
  BATTERY_VERSION,
  BATTERY_SCRIPT_SHA256,
  BATTERY_SPEC_SHA256,
  FULL_BATTERY_MAX_AGE_MS,
  LIGHT_CHECK_MAX_AGE_MS,
  MIN_ROUND_GAP_MS,
  countableInstances,
  enabledProbeSites,
  enabledPromotedSites,
  engineSiteIsCurrent,
  loadEngineCatalog,
  promotedSourceIsCurrent,
  toProbeSite,
  validFixtureEvidence,
  validateAdmission,
  validateBulkAdmission,
  validateRegistry,
  validateTemplates,
};
