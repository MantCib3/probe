'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const usernameRules = require('../username-rules');
const sourceRequestAdapter = require('../source-request-adapter');
const engineCatalog = require('./engine-catalog');
const { runtimeCodeSha256 } = require('./runtime-fingerprint');
const { canonicalJson } = require('./evidence-envelope');
const { activeSourceCounts } = require('./source-counts');
const { isVerificationCandidate } = require('../tools/guarded-control-scope');

const ROOT_DIR = path.join(__dirname, '..');

// Disguised (stealth) browser automation is never loaded: PROBE identifies
// itself honestly. Code paths that check this value stay inert.
const chromiumStealth = null;

// Production detection fails closed: production unless the operator
// explicitly opts into dev (PROBE_DEV=1 or NODE_ENV=development). Keying
// this off a hosting platform's env vars meant a deploy anywhere else
// silently got dev behaviour: Turnstile bypass, page-tools endpoints
// live, no HSTS.
function isProductionEnv(env = process.env) {
  return !(env.PROBE_DEV === '1' || env.NODE_ENV === 'development' || env.NODE_ENV === 'test');
}

function stagingFlagEnabled(env = process.env) {
  return env.PROBE_STAGING === '1';
}

function renderServiceName(env = process.env) {
  return env.RENDER_SERVICE_NAME;
}

function hasRenderServiceName(env = process.env) {
  return Object.prototype.hasOwnProperty.call(env, 'RENDER_SERVICE_NAME');
}

function isStagingDeployment(env = process.env) {
  if (!stagingFlagEnabled(env)) return false;
  const identities = [env.RENDER_SERVICE_NAME, env.PROBE_SERVICE_NAME].filter(Boolean);
  if (identities.some(name => name !== 'probe-staging')) return false;
  return !isProductionEnv(env) || identities.length > 0;
}

// Test seam: a fixture catalog for integration tests; ignored in production.
const SITES_PATH = process.env.PROBE_SITES_PATH && !isProductionEnv()
  ? path.resolve(process.env.PROBE_SITES_PATH)
  : path.join(ROOT_DIR, 'sites.json');
const SITES_SOURCE = fs.readFileSync(SITES_PATH, 'utf8');
const ENGINE_CATALOG = engineCatalog.loadEngineCatalog(ROOT_DIR);
const CATALOG_SITES = JSON.parse(SITES_SOURCE);
// `stagingAutomatic` sources are not yet measured live: they stay manual
// everywhere except the staging deployment.
const STATIC_SITES = CATALOG_SITES.filter(s => !s.defunct).map(s => (
  s.stagingAutomatic && isStagingDeployment() ? { ...s, undetectable: false } : s));
const GUARDED_CONTROL_CANDIDATES = CATALOG_SITES.filter(s => s.defunct === true && isVerificationCandidate(s.name));
function getCataloguedCount(now = Date.now()) {
  return activeSourceCounts(STATIC_SITES, engineCatalog.countableInstances(ENGINE_CATALOG, now), now).total;
}
const PROMOTED_SITES = engineCatalog.enabledPromotedSites(STATIC_SITES);
const PROMOTED_IDS = new Set(STATIC_SITES
  .filter(site => site.engineProvenance)
  .map(site => site.engineProvenance.instanceId));
const ENGINE_SITES = engineCatalog.enabledProbeSites({
  ...ENGINE_CATALOG,
  instances: ENGINE_CATALOG.instances.filter(instance => !PROMOTED_IDS.has(instance.id)),
});
const SITES = STATIC_SITES.filter(site => !site.engineProvenance).concat(PROMOTED_SITES, ENGINE_SITES);
usernameRules.validateCatalog(SITES);
sourceRequestAdapter.validateCatalog(SITES);
function getScanSites(now = Date.now()) {
  return SITES.filter(site => engineCatalog.engineSiteIsCurrent(site, ENGINE_CATALOG, now));
}
const PORT       = process.env.PORT || process.argv[2] || 3737;
const CONCURRENCY = 20;
const TIMEOUT_MS  = 10000;
const MAX_BODY    = 32768;
// Safety ceiling only (not a probe limit): read-until-decided stops as
// soon as the classifier decides; this merely stops a runaway read.
const PROBE_READ_SAFETY_CEILING = 1024 * 1024;
const SITE_PROBE_TIMEOUT_MS = 45000;
const PROBE_DEADLINE_MS = 15000;

const ENABLE_USERNAME_BROWSER_FALLBACK = false;
const catalogSha256 = crypto.createHash('sha256').update(SITES_SOURCE).digest('hex');
const engineCatalogSha256 = crypto.createHash('sha256')
  .update(ENGINE_CATALOG.templatesSource).update('\0').update(ENGINE_CATALOG.sitesSource).digest('hex');
const LAB_RUNTIME_FINGERPRINT = Object.freeze({
  // sha256 over the bytes of server.js and every lib/**/*.js file, concatenated
  // in sorted POSIX relative-path order (lib/runtime-fingerprint.js). The
  // accuracy lab computes the same value for its runtime parity check.
  classifierSha256: runtimeCodeSha256(ROOT_DIR),
  sourceRequestAdapterSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'source-request-adapter.js'))).digest('hex'),
  catalogSha256,
  engineCatalogSha256,
  catalogueHash: crypto.createHash('sha256').update(canonicalJson({ engineCatalog: engineCatalogSha256, sites: catalogSha256 })).digest('hex'),
  metadataHintsSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'metadata-hints.json'))).digest('hex'),
  usernameRulesSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'username-rules.js'))).digest('hex'),
  nodeVersion: process.version,
  probeDeadlineMs: PROBE_DEADLINE_MS,
  browserFallbackAvailable: Boolean(chromiumStealth),
  browserFallbackEnabled: ENABLE_USERNAME_BROWSER_FALLBACK,
});

/* ── Environment / trust configuration ────────────────────────────────
 * IS_PRODUCTION — true unless PROBE_DEV=1 or NODE_ENV=development/test.
 *                 Used to decide whether a missing Turnstile secret
 *                 should fail OPEN (dev) or fail CLOSED (prod).
 * TRUST_PROXY   — set to '1' once you've confirmed exactly one trusted
 *                 reverse proxy sits in front of this process (Render's
 *                 own edge always does this). When true, the right-most
 *                 entry in X-Forwarded-For is trusted as the client IP —
 *                 that's the hop the trusted proxy itself appended;
 *                 anything to its left can be forged by the client.
 * CF_FRONTED    — set to '1' only when requests cannot bypass Cloudflare
 *                 and Cloudflare overwrites CF-Connecting-IP at its edge.
 * TRUST_X_REAL_IP — set to '1' only where the platform edge is known to
 *                 overwrite X-Real-IP with the real client IP (Railway).
 *                 Never set it if clients can reach the process directly
 *                 or through a proxy that forwards client-supplied values.
 *                 Never combine it with CF_FRONTED on a directly reachable
 *                 origin: CF-Connecting-IP is spoofable there. */
const IS_PRODUCTION = isProductionEnv();
const TRUST_PROXY   = process.env.TRUST_PROXY === '1';
const CF_FRONTED     = process.env.CF_FRONTED === '1';
const TRUST_X_REAL_IP = process.env.TRUST_X_REAL_IP === '1';

module.exports = { chromiumStealth, ROOT_DIR, SITES, GUARDED_CONTROL_CANDIDATES, PORT, CONCURRENCY, TIMEOUT_MS,
  MAX_BODY, PROBE_READ_SAFETY_CEILING, PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT, IS_PRODUCTION, TRUST_PROXY, CF_FRONTED, TRUST_X_REAL_IP,
  ENGINE_CATALOG, getCataloguedCount, getScanSites, isProductionEnv, isStagingDeployment,
  stagingFlagEnabled, renderServiceName, hasRenderServiceName };
