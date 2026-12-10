'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { dueJobs, estimateNightlyRequests, shard } = require('../lib/engine-maintenance');

test('maintenance planner partitions weekly light checks and monthly batteries deterministically', () => {
  const instances = Array.from({ length: 250 }, (_, index) => ({
    id: `instance-${index}`,
    state: 'admitted',
    approved: true,
    automatic: true,
  }));
  const day = new Date('2026-12-06T00:00:00.000Z');
  const due = dueJobs(instances, day);
  assert.ok(due.light.length > 0);
  assert.ok(due.full.length > 0);
  assert.equal(new Set(due.light).size, due.light.length);
  assert.equal(new Set(due.full).size, due.full.length);
  assert.equal(shard('stable-id', 7), shard('stable-id', 7));
});

test('nightly load estimate accounts for two weekly checks and 18-20 monthly battery requests', () => {
  const at250 = estimateNightlyRequests(250);
  const at950 = estimateNightlyRequests(950);
  assert.ok(Math.abs(at250.totalAverageMinimum - 221.428571429) < 0.001);
  assert.ok(Math.abs(at250.totalAverageMaximum - 238.095238095) < 0.001);
  assert.ok(Math.abs(at950.totalAverageMinimum - 841.428571429) < 0.001);
  assert.ok(Math.abs(at950.totalAverageMaximum - 904.761904762) < 0.001);
});

test('maintenance catches up missed shard dates and schedules checks before freshness expires', () => {
  const instanceId = 'weekly-noon';
  const targetDay = shard(instanceId, 7);
  const scheduledDate = new Date(Date.UTC(2026, 11, 6 + targetDay));
  const previousCheck = new Date(scheduledDate.getTime() - 7 * 24 * 60 * 60 * 1000 + 12 * 60 * 60 * 1000);
  const instance = {
    id: instanceId,
    state: 'admitted',
    approved: true,
    automatic: true,
    admission: {
      lastLightPassedAt: previousCheck.toISOString(),
      lastFullPassedAt: new Date(scheduledDate.getTime()).toISOString(),
    },
  };
  assert.ok(dueJobs([instance], scheduledDate).light.includes(instanceId));

  const missedShardDate = new Date(scheduledDate.getTime() + 24 * 60 * 60 * 1000);
  assert.ok(dueJobs([instance], missedShardDate).light.includes(instanceId));
});

test('bulk instances schedule light checks but never full batteries on their shard day', () => {
  const instance = {
    id: 'bulk-discourse-0001', state: 'admitted', approved: true, automatic: true,
    admission: { admissionKind: 'bulk', lastLightPassedAt: '2026-11-01T00:00:00.000Z' },
  };
  const shardDay = shard(instance.id, 31) + 1;
  const due = dueJobs([instance], new Date(Date.UTC(2026, 11, shardDay)));
  assert.deepEqual(due.light, [instance.id]);
  assert.deepEqual(due.full, []);
});
