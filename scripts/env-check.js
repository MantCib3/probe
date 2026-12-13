'use strict';

const COMMON = ['NODE_ENV', 'TRUST_PROXY', 'TURNSTILE_SECRET', 'RESEND_API_KEY', 'RESEND_FROM', 'RESEND_TO'];
const REQUIRED = {
  production: [...COMMON, 'NODE_VERSION'],
  staging: [...COMMON, 'PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD'],
};
const TYPOS = ['CF_FRONTEND', 'RESEND_KEY'];
const PRODUCTION_FORBIDDEN = [
  'PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD', 'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET', 'ZYTE_API_KEY', 'ZYTE_STATS_API_KEY', 'DATABASE_URL',
  'PROBE_CAPTURE_SECRET', 'PROBE_ENGINE_UI_ENABLED', 'PROBE_GUARDED_CENSUS',
  'PROBE_GUARDED_CONTROLS', 'PROBE_TEST_ALLOW_PRIVATE_HOSTS',
];

function checkEnvironment(profile, names) {
  if (!Object.hasOwn(REQUIRED, profile)) throw new Error('Expected production or staging profile');
  const present = new Set(names);
  return {
    missing: REQUIRED[profile].filter(name => !present.has(name)),
    typos: TYPOS.filter(name => present.has(name)),
    forbidden: profile === 'production'
      ? [...present].filter(name => PRODUCTION_FORBIDDEN.includes(name) || name.startsWith('PAID_')).sort()
      : [],
  };
}

if (require.main === module) {
  try {
    const result = checkEnvironment(process.argv[2], Object.keys(process.env));
    for (const [category, names] of Object.entries(result)) {
      if (names.length) console.error(`${category}: ${names.join(', ')}`);
    }
    if (Object.values(result).some(names => names.length)) process.exitCode = 1;
    else console.log('Environment name checklist passed; values were not checked.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkEnvironment };
