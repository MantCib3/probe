'use strict';

const { invalidTurnstileSitekey } = require('../lib/turnstile-config');

const COMMON = ['NODE_ENV', 'TRUST_PROXY', 'TURNSTILE_SECRET', 'RESEND_API_KEY', 'RESEND_FROM', 'RESEND_TO'];
const REQUIRED = {
  production: [...COMMON, 'NODE_VERSION'],
  staging: [...COMMON, 'PROBE_ENVIRONMENT', 'PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD'],
  'production-paid': [...COMMON, 'NODE_VERSION', 'PROBE_ENVIRONMENT', 'PAID_ORIGIN',
    'PAID_PREPAID_ENABLED', 'PAID_ADMISSION_ENABLED', 'PAID_CHECKOUT_ENABLED',
    'PAID_CAPTURE_ENABLED', 'PAID_ZYTE_ENABLED', 'PAID_BETA_ALLOWLIST_REQUIRED',
    'PAID_BETA_INVITE_HASHES', 'PAID_BETA_MAX_PACKS_PER_GUEST', 'PAID_BETA_MAX_PACKS_TOTAL',
    'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'ZYTE_API_KEY', 'DATABASE_URL'],
};
const TYPOS = ['CF_FRONTEND', 'RESEND_KEY'];
const PRODUCTION_FORBIDDEN = [
  'PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD', 'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET', 'ZYTE_API_KEY', 'ZYTE_STATS_API_KEY', 'DATABASE_URL',
  'PROBE_CAPTURE_SECRET', 'PROBE_ENGINE_UI_ENABLED', 'PROBE_GUARDED_CENSUS',
  'PROBE_GUARDED_CONTROLS', 'PROBE_TEST_ALLOW_PRIVATE_HOSTS',
];
function checkEnvironment(profile, names) {
  if (!Object.hasOwn(REQUIRED, profile)) throw new Error('Expected production, production-paid or staging profile');
  const present = new Set(names);
  return {
    missing: REQUIRED[profile].filter(name => !present.has(name) &&
      !(name === 'TRUST_PROXY' && present.has('TRUST_X_REAL_IP'))),
    typos: TYPOS.filter(name => present.has(name)),
    forbidden: profile === 'production'
      ? [...present].filter(name => PRODUCTION_FORBIDDEN.includes(name) || name.startsWith('PAID_')).sort()
      : profile === 'production-paid'
        ? [...present].filter(name => PRODUCTION_FORBIDDEN.slice(0, 3).includes(name) ||
          name === 'PROBE_TEST_ALLOW_PRIVATE_HOSTS' || name.startsWith('PROBE_GUARDED_')).sort()
        : [],
  };
}

if (require.main === module) {
  try {
    const result = checkEnvironment(process.argv[2], Object.keys(process.env));
    for (const [category, names] of Object.entries(result)) {
      if (names.length) console.error(`${category}: ${names.join(', ')}`);
    }
    const invalidSitekey = invalidTurnstileSitekey(process.env);
    if (invalidSitekey) {
      console.error('TURNSTILE_SITEKEY looks invalid or like a secret key — sitekeys are the shorter public value; check for a swapped paste.');
    }
    if (invalidSitekey || Object.values(result).some(names => names.length)) process.exitCode = 1;
    else console.log('Environment name checklist and TURNSTILE_SITEKEY check passed; other values were not checked.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkEnvironment };
