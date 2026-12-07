'use strict';

const { probeEngineBattery } = require('./probe-engine');

function createBatteryTransport(site, probe = probeEngineBattery) {
  return (control, options) => {
    if (!options || options.allowRedirects !== false || options.retryLimit !== 0 ||
        options.credentials !== false || options.egressPath !== 'free') {
      throw new TypeError('Unsafe battery transport options');
    }
    return probe(site, control, options.reservation);
  };
}

module.exports = { createBatteryTransport };
