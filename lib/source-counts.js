'use strict';

const { promotedSourceIsCurrent } = require('./engine-catalog');

function activeSourceCounts(staticSites, engineSites, now = Date.now()) {
  if (!Array.isArray(staticSites) || !Array.isArray(engineSites)) {
    throw new TypeError('Source counts require static and engine source arrays');
  }
  const promotedIds = new Set(staticSites
    .map(site => site.engineProvenance && site.engineProvenance.instanceId)
    .filter(Boolean));
  const uniqueEngineSites = engineSites.filter(site => !promotedIds.has(site.engineInstanceId));
  const active = staticSites.filter(site => !site.defunct &&
    (!site.engineProvenance || promotedSourceIsCurrent(site, now))).concat(uniqueEngineSites);
  const manual = active.filter(site => site.undetectable).length;
  return { total: active.length, automatic: active.length - manual, manual };
}

module.exports = { activeSourceCounts, promotedSourceIsCurrent };
