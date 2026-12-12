'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { initializeBudget, openBudget } = require('./guarded-census-budget');
const { createGuardedStagingProbe } = require('./guarded-staging-probe');

const REQUEST_LIMIT = 1500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function failure(code, status = 409) {
  return Object.assign(new Error(code), { code, status });
}

function createCampaign({ file, requestRobots, requestLimit }) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file) {
    throw new Error('An absolute guarded census budget path is required');
  }
  const instanceId = crypto.randomUUID();
  let campaignId = null;
  let state = 'not_started';
  let budget;
  let guardFor;
  let busy = false;
  let reason = null;

  const identity = () => ({ instanceId, campaignId, state, reason });
  const abort = code => {
    state = 'aborted';
    reason = code;
  };
  const assertIdentity = input => {
    if (!input || input.instanceId !== instanceId || !UUID.test(input.campaignId || '')) {
      throw failure('staging_campaign_identity_mismatch');
    }
  };
  const assertActive = input => {
    assertIdentity(input);
    if (state !== 'active' || campaignId !== input.campaignId) throw failure('staging_campaign_not_active');
  };
  const status = input => {
    assertIdentity(input);
    if (!budget || campaignId !== input.campaignId) throw failure('staging_campaign_not_active');
    try { return { ...identity(), ...budget.status() }; }
    catch (error) {
      abort('staging_guard_budget_unavailable');
      throw failure(reason, 503);
    }
  };
  const command = input => {
    if (!input || !['start', 'status', 'stop', 'finish'].includes(input.action) ||
        Object.keys(input).sort().join(',') !== 'action,campaignId,instanceId') {
      throw failure('staging_campaign_invalid_command', 400);
    }
    assertIdentity(input);
    if (input.action === 'start') {
      if (state !== 'not_started') throw failure('staging_campaign_start_already_attempted');
      state = 'starting';
      campaignId = input.campaignId;
      try {
        fs.mkdirSync(path.dirname(file), { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') {
          abort('staging_campaign_budget_init_failed');
          throw failure(reason, 503);
        }
      }
      try {
        initializeBudget(file, requestLimit);
        budget = openBudget(file);
        guardFor = createGuardedStagingProbe({
          budget: {
            reserve: host => {
              assertActive(input);
              try { return budget.reserve(host); }
              catch (error) {
                abort(error.code || 'staging_guard_budget_unavailable');
                throw error;
              }
            },
          },
          ...(requestRobots ? { requestRobots } : {}),
        });
        state = 'active';
      } catch (_) {
        abort('staging_campaign_budget_init_failed');
        throw failure(reason, 503);
      }
    }
    const snapshot = status(input);
    if (input.action === 'stop' || input.action === 'finish') {
      assertActive(input);
      if (busy) throw failure('staging_campaign_busy');
      state = input.action === 'finish' ? 'finished' : 'aborted';
      reason = input.action === 'stop' ? 'operator_or_runner_stop' : null;
      return { ...snapshot, ...identity() };
    }
    return snapshot;
  };
  const beginProbe = (site, username, input) => {
    assertActive(input);
    if (busy) throw failure('staging_campaign_busy');
    status(input);
    busy = true;
    const requestGuard = guardFor(site, username);
    return {
      requestGuard,
      finish() { busy = false; },
    };
  };
  return { identity, command, status, beginProbe };
}

function createCensusCampaign(options = {}) {
  return createCampaign({ ...options, requestLimit: REQUEST_LIMIT });
}

function createControlCampaign(options = {}) {
  return createCampaign({ ...options, requestLimit: 500 });
}

module.exports = { createCensusCampaign, createControlCampaign };
