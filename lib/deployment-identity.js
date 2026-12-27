'use strict';

const { isStagingDeployment, stagingFlagEnabled, renderServiceName, hasRenderServiceName } = require('./config');

function deploymentIdentity(env = process.env) {
  return {
    commit: env.RENDER_GIT_COMMIT || env.RAILWAY_GIT_COMMIT_SHA || null,
    provider: env.RENDER ? 'render'
      : (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_SERVICE_NAME) ? 'railway' : 'local',
  };
}

function resolvePaidIdentity(env = process.env) {
  const environment = env.PROBE_ENVIRONMENT;
  if (!['staging', 'production'].includes(environment)) return null;

  const provider = env.RENDER ? 'render' : 'local';
  if (['RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_SERVICE_NAME']
    .some(name => Object.prototype.hasOwnProperty.call(env, name))) return null;
  if (!env.RENDER && hasRenderServiceName(env)) return null;
  const serviceName = renderServiceName(env) || (provider === 'local' ? 'probe-staging' : null);
  const expectedOrigin = environment === 'staging'
    ? 'https://probe-staging.onrender.com' : 'https://usernameprobe.com';
  if (environment === 'staging') {
    if (!isStagingDeployment(env) || (env.RENDER && serviceName !== 'probe-staging')) return null;
  } else {
    if (!env.RENDER || provider !== 'render' || serviceName !== 'probe' ||
        stagingFlagEnabled(env) || Object.prototype.hasOwnProperty.call(env, 'STAGING_PROBE_KEY') ||
        Object.prototype.hasOwnProperty.call(env, 'LAB_VIEW_PASSWORD')) return null;
  }
  const sandbox = environment === 'staging';
  return Object.freeze({ environment, serviceName, origin: expectedOrigin,
    stripeMode: sandbox ? 'test' : 'live', expectedLivemode: !sandbox, sandbox });
}

function samePaidIdentity(left, right) {
  return Boolean(left && right && left.environment === right.environment &&
    left.serviceName === right.serviceName &&
    left.origin === right.origin &&
    left.stripeMode === right.stripeMode && left.expectedLivemode === right.expectedLivemode &&
    left.sandbox === right.sandbox);
}

module.exports = { deploymentIdentity, resolvePaidIdentity, samePaidIdentity };
