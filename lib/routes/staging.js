'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStagingHandler } = require('../../staging-probe');
const { ROOT_DIR, SITES, GUARDED_CONTROL_CANDIDATES, PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT, IS_PRODUCTION } = require('../config');
const { normalizeResult } = require('../classifier');
const { isValidUsername } = require('../validation');
const { probeWithDeadline } = require('../probe-engine');
const { readBody, getClientIp } = require('../request');
const { deploymentIdentity, resolvePaidIdentity } = require('../deployment-identity');
const { createLabViewHandler, createPgStore } = require('./lab-view');
const { createPgReviewStore } = require('./lab-review-store');
const { accountingCheckAllowed } = require('../../scripts/billing-accounting-check');
const { acceptanceAllowed, runSetupAcceptance } = require('../billing/acceptance');
const { trialAllowed, runSupplierTrial } = require('../billing/supplier-trial');
const { runSupplierAcceptance } = require('../billing/supplier-acceptance');
const { createSourceBenchmark } = require('../source-benchmark');
const { createCensusCampaign, createControlCampaign } = require('../../tools/guarded-census-campaign');
const usernameRules = require('../../username-rules');
const sourceRequestAdapter = require('../../source-request-adapter');

const runtimeFingerprint = {
  ...LAB_RUNTIME_FINGERPRINT,
  profileMetadataSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'profile-metadata.js'))).digest('hex'),
  metadataHintsSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'metadata-hints.json'))).digest('hex'),
  stagingHandlerSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'staging-probe.js'))).digest('hex'),
  guardedCensusSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'tools/guarded-staging-probe.js'))).digest('hex'),
  guardedCensusBudgetSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'tools/guarded-census-budget.js'))).digest('hex'),
  guardedCensusCampaignSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'tools/guarded-census-campaign.js'))).digest('hex'),
  guardedControlsScopeSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT_DIR, 'tools/guarded-control-scope.js'))).digest('hex'),
};
let sourceBenchmark;
// Lab surfaces require an explicit staging-service
// identity in production, on any host — not merely the absence of
// Render's env vars.
const isStagingService = !IS_PRODUCTION
  || process.env.RENDER_SERVICE_NAME === 'probe-staging'
  || process.env.PROBE_SERVICE_NAME === 'probe-staging';
const benchmarkEnabled = trialAllowed(process.env);
const controlsEnabled = process.env.PROBE_STAGING === '1' &&
  process.env.PROBE_GUARDED_CONTROLS === '1' && isStagingService;
if (controlsEnabled) {
  usernameRules.validateCatalog(GUARDED_CONTROL_CANDIDATES);
  sourceRequestAdapter.validateCatalog(GUARDED_CONTROL_CANDIDATES);
}
if (controlsEnabled && (process.env.PROBE_GUARDED_CENSUS === '1' ||
    (process.env.PROBE_GUARDED_CENSUS_BUDGET_PATH &&
     process.env.PROBE_GUARDED_CONTROLS_BUDGET_PATH &&
     path.resolve(process.env.PROBE_GUARDED_CENSUS_BUDGET_PATH) ===
       path.resolve(process.env.PROBE_GUARDED_CONTROLS_BUDGET_PATH)))) {
  throw new Error('Guarded controls require a separate budget and the census guard disabled.');
}

/* ── Staging probe handler (inert unless PROBE_STAGING=1) ────────────── */
const handleStaging = createStagingHandler({
  enabled: process.env.PROBE_STAGING === '1',
  secret: process.env.STAGING_PROBE_KEY,
  sites: SITES,
  controlSites: controlsEnabled ? SITES.concat(GUARDED_CONTROL_CANDIDATES) : SITES,
  isValidUsername,
  readBody,
  probeWithDeadline,
  deadlineMs: PROBE_DEADLINE_MS,
  normalizeResult,
  censusCampaign: process.env.PROBE_STAGING === '1' && process.env.PROBE_GUARDED_CENSUS === '1' && isStagingService
    ? createCensusCampaign({ file: process.env.PROBE_GUARDED_CENSUS_BUDGET_PATH }) : undefined,
  controlCampaign: controlsEnabled
    ? createControlCampaign({ file: process.env.PROBE_GUARDED_CONTROLS_BUDGET_PATH }) : undefined,
  hourlyLimit: 600,
  sourceBenchmark: benchmarkEnabled ? async input => {
    if (!trialAllowed(process.env)) throw new Error('Benchmark requires disabled spending.');
    sourceBenchmark ||= createSourceBenchmark({
      pool: process.env.DATABASE_URL ? require('../billing/db').createPool() : undefined,
      sites: SITES, runtimeFingerprint, commit: deploymentIdentity().commit,
      hourlyLimit: Number(process.env.STAGING_PROBE_HOURLY_LIMIT) || 120,
    });
    return sourceBenchmark(input);
  } : undefined,
  billingHealth: resolvePaidIdentity(process.env)?.environment === 'staging' ? async () => {
      if (resolvePaidIdentity(process.env)?.environment !== 'staging') throw new Error('Billing health requires staging identity.');
      const { createPool } = require('../billing/db');
      const { checkDatabase } = require('../../scripts/billing-check');
      const pool = createPool();
      try {
        const result = await checkDatabase(pool);
        return { ...result, writes: 0, providerRequests: 0, paymentRequests: 0 };
      } finally {
        await pool.end();
      }
    } : undefined,
  billingAccounting: accountingCheckAllowed() ? async () => {
    if (!accountingCheckAllowed()) throw new Error('Accounting acceptance requires disabled spending.');
    const { createPool } = require('../billing/db');
    const { checkAccounting } = require('../../scripts/billing-accounting-check');
    const pool = createPool();
    try {
      return await checkAccounting(pool);
    } finally {
      await pool.end();
    }
  } : undefined,
  billingRecovery: accountingCheckAllowed() ? async () => {
    if (!accountingCheckAllowed()) throw new Error('Recovery verification requires disabled spending.');
    const { createPool } = require('../billing/db');
    const { checkRecovery } = require('../../scripts/billing-recovery-check');
    const pool = createPool();
    try { return await checkRecovery(pool); }
    finally { await pool.end(); }
  } : undefined,
  stripeHealth: accountingCheckAllowed() ? async () => {
    if (!accountingCheckAllowed()) throw new Error('Stripe readiness requires disabled spending.');
    const { createStripe, checkSandboxConfiguration } = require('../billing/stripe');
    return checkSandboxConfiguration(createStripe(process.env, resolvePaidIdentity(process.env)));
  } : undefined,
  stripeSetup: acceptanceAllowed(process.env) ? async input => {
    if (!acceptanceAllowed(process.env)) throw new Error('Sandbox setup acceptance is locked.');
    const { createPool } = require('../billing/db');
    const { createStripe } = require('../billing/stripe');
    const pool = createPool();
    try {
      return await runSetupAcceptance(pool, createStripe(process.env, resolvePaidIdentity(process.env)), input, process.env);
    } finally {
      await pool.end();
    }
  } : undefined,
  supplierAcceptance: trialAllowed(process.env) ? async input => {
    const { createPool } = require('../billing/db');
    const pool = createPool();
    try { return await runSupplierAcceptance(pool, SITES, process.env, input); }
    finally { await pool.end(); }
  } : undefined,
  supplierTrial: trialAllowed(process.env) ? async input => {
    if (!trialAllowed(process.env)) throw new Error('Supplier trial requires disabled spending.');
    const { createPool } = require('../billing/db');
    const pool = createPool();
    try {
      return await runSupplierTrial(pool, SITES, process.env.ZYTE_API_KEY, input);
    } finally {
      await pool.end();
    }
  } : undefined,
  credentialsConfigured: Object.fromEntries([...new Set(SITES.filter(site => site.credential).map(site => site.credential.env))]
    .map(name => [name, Boolean((process.env[name] || '').trim())])),
  runtimeFingerprint,
  labBenchmarkBodyCaptureEnabled: process.env.PROBE_LAB_BODY_RETENTION_CONFIGURED === '1',
  bodyRetention: process.env.PROBE_STAGING === '1' && process.env.DATABASE_URL ? async () => {
    const pool = require('../billing/db').createPool();
    try {
      const exists = (await pool.query("SELECT to_regclass('probe_lab.benchmark_bodies') AS name")).rows[0].name;
      if (!exists) return { deleted: 0 };
      const result = await pool.query('DELETE FROM probe_lab.benchmark_bodies WHERE expires_at<=now()');
      return { deleted: result.rowCount };
    } finally { await pool.end(); }
  } : undefined,
  deployment: {
    ...deploymentIdentity(),
    region: process.env.RENDER_REGION || null,
  },
});

/* ── Password-protected nightly lab report (inert unless staging + LAB_VIEW_PASSWORD) ── */
const labViewEnabled = process.env.PROBE_STAGING === '1' && isStagingService;
const handleLabView = createLabViewHandler({
  enabled: labViewEnabled,
  password: process.env.LAB_VIEW_PASSWORD,
  uploadSecret: process.env.STAGING_PROBE_KEY,
  readBody,
  getClientIp,
  store: labViewEnabled && process.env.DATABASE_URL
    ? createPgStore(() => require('../billing/db').createPool())
    : undefined,
  reviewStore: labViewEnabled && process.env.DATABASE_URL
    ? createPgReviewStore(() => require('../billing/db').createPool())
    : undefined,
});

module.exports = { handleStaging, handleLabView };
