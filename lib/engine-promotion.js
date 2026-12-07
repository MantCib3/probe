'use strict';

const { validateAdmission, toProbeSite } = require('./engine-catalog');

function promoteEngineInstance(instanceId, staticSites, instances, catalog, now = Date.now()) {
  const instance = instances.find(item => item.id === instanceId);
  if (!instance) throw new Error(`Unknown engine instance "${instanceId}"`);
  const template = catalog.templates[instance.engineId];
  if (!template || !template.enabled || !validateAdmission(instance, template, now)) {
    throw new Error(`Engine instance "${instanceId}" is not eligible for promotion`);
  }
  if (staticSites.some(site => site.engineProvenance && site.engineProvenance.instanceId === instanceId)) {
    throw new Error(`Engine instance "${instanceId}" is already promoted`);
  }
  const resolved = toProbeSite(instance, template);
  const promoted = {
    ...resolved,
    engineProvenance: {
      engineId: instance.engineId,
      instanceId: instance.id,
      status: instance.admission.status,
      mode: template.mode,
      batteryVersion: instance.admission.batteryVersion,
      batterySpecSha256: instance.admission.batterySpecSha256,
      batteryScriptSha256: instance.admission.batteryScriptSha256,
      knownPositiveCount: instance.admission.knownPositiveCount,
      independentlyVerifiedPositiveCount: instance.admission.independentlyVerifiedPositiveCount,
      negativeCount: instance.admission.negativeCount,
      finalPositiveRechecks: instance.admission.finalPositiveRechecks,
      roundsAt: [...instance.admission.roundsAt],
      lastFullPassedAt: instance.admission.lastFullPassedAt,
      lastLightPassedAt: instance.admission.lastLightPassedAt,
      fixtureEvidence: structuredClone(instance.admission.fixtureEvidence),
    },
  };
  delete promoted.engineRobotsPolicy;
  delete promoted.engineLedgerPath;
  delete promoted.engineAttemptCap;
  return {
    sites: [...staticSites, promoted],
    instances: instances.filter(item => item.id !== instanceId),
    promoted,
  };
}

module.exports = { promoteEngineInstance };
