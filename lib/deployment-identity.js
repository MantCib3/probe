'use strict';

function deploymentIdentity(env = process.env) {
  return {
    commit: env.RENDER_GIT_COMMIT || env.RAILWAY_GIT_COMMIT_SHA || null,
    provider: env.RENDER ? 'render'
      : (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_SERVICE_NAME) ? 'railway' : 'local',
  };
}

module.exports = { deploymentIdentity };
