'use strict';

const crypto = require('node:crypto');
const { URL } = require('node:url');

const LIGHT_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const FULL_BATTERY_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIGHT_CHECK_REQUESTS = 2;
const FULL_BATTERY_REQUESTS = 18;
const FULL_BATTERY_ROBOTS_ALLOWANCE = 2;

function shard(instanceId, period) {
  const digest = crypto.createHash('sha256').update(instanceId).digest();
  return digest.readUInt32BE(0) % period;
}

function intervalDue(instance, field, now, intervalMs, onShardDay) {
  const last = Date.parse(instance.admission && instance.admission[field]);
  if (!Number.isFinite(last)) return onShardDay;
  const elapsed = now - last;
  return elapsed >= intervalMs || (onShardDay && elapsed >= intervalMs - DAY_MS);
}

function dueJobs(instances, date = new Date()) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError('Maintenance date must be valid');
  }
  const now = date.getTime();
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const dayOfWeek = new Date(day).getUTCDay();
  const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  const dayOfMonth = date.getUTCDate() - 1;
  const light = [];
  const full = [];
  for (const instance of instances) {
    if (instance.state !== 'admitted' || instance.approved !== true || instance.automatic !== true) continue;
    if (intervalDue(instance, 'lastLightPassedAt', now, LIGHT_CHECK_INTERVAL_MS,
      shard(instance.id, 7) === dayOfWeek)) {
      light.push(instance.id);
    }
    if (instance.admission?.admissionKind !== 'bulk' &&
      intervalDue(instance, 'lastFullPassedAt', now, FULL_BATTERY_INTERVAL_MS,
      shard(instance.id, daysInMonth) === dayOfMonth)) {
      full.push(instance.id);
    }
  }
  return { light, full };
}

function estimateNightlyRequests(instanceCount) {
  if (!Number.isSafeInteger(instanceCount) || instanceCount < 0) {
    throw new TypeError('instanceCount must be a nonnegative integer');
  }
  const lightAverage = instanceCount * LIGHT_CHECK_REQUESTS / 7;
  const fullMinimum = instanceCount * FULL_BATTERY_REQUESTS / 30;
  const fullMaximum = instanceCount * (FULL_BATTERY_REQUESTS + FULL_BATTERY_ROBOTS_ALLOWANCE) / 30;
  return {
    lightAverage,
    fullBatteryAverageMinimum: fullMinimum,
    fullBatteryAverageMaximum: fullMaximum,
    totalAverageMinimum: lightAverage + fullMinimum,
    totalAverageMaximum: lightAverage + fullMaximum,
    dailyLightSlice: {
      minimum: Math.floor(instanceCount / 7),
      maximum: Math.ceil(instanceCount / 7),
    },
    dailyFullSlice: {
      minimum: Math.floor(instanceCount / 30),
      maximum: Math.ceil(instanceCount / 30),
    },
  };
}

function hostForSite(site) {
  try { return new URL(site.urlMain || site.url.replace(/\{\}/g, 'x')).hostname.toLowerCase(); }
  catch (_) { return null; }
}

module.exports = {
  FULL_BATTERY_INTERVAL_MS,
  FULL_BATTERY_REQUESTS,
  LIGHT_CHECK_INTERVAL_MS,
  LIGHT_CHECK_REQUESTS,
  dueJobs,
  estimateNightlyRequests,
  hostForSite,
  shard,
};
