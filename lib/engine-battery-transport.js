'use strict';

const { probeEngineBattery } = require('./probe-engine');
const DIAGNOSTIC_REASONS = new Set([
  'rate_limit_retry', 'documented_alternate_endpoint', 'egress_comparison',
  'normalization_variant', 'public_stats_endpoint',
]);

function createBatteryTransport(site, probe = probeEngineBattery, onCapture = null) {
  return (control, options) => {
    if (!options || options.allowRedirects !== false || options.retryLimit !== 0 ||
        options.credentials !== false || options.egressPath !== 'free') {
      throw new TypeError('Unsafe battery transport options');
    }
    if ((options.reservation && options.reservation.operation === 'diagnostic')
      ? !DIAGNOSTIC_REASONS.has(options.diagnosticReason)
      : options.diagnosticReason !== undefined) {
      throw new TypeError('Unsupported diagnostic request');
    }
    if (onCapture) {
      try {
        const request = probe(site, control, options.reservation, undefined, {
          onCapture: (result, capture) => onCapture({ result, capture, control, options }),
        });
        return Promise.resolve(request).catch(error => {
          if (error && error.code === 'PILOT_CAPTURE_FAILED') throw error;
          throw Object.assign(new Error('Engine request ended without a confirmed capture', { cause: error }), {
            code: 'PILOT_CAPTURE_FAILED',
          });
        });
      } catch (error) {
        return Promise.resolve().then(() => onCapture({
          result: { status: 'error', statusCode: 0, reasonCodes: ['battery_local_failure'] },
          capture: {
            body: Buffer.alloc(0), observedBytes: 0, complete: false, truncated: false,
            statusCode: 0, headers: {}, contentType: '', httpVersion: null, request: null,
            timings: { totalMs: 0 }, errorCode: 'local_failure',
          },
          control, options,
        })).then(() => {
          throw Object.assign(new Error('Engine battery local failure', { cause: error }), { code: 'PILOT_LOCAL_FAILURE' });
        }, captureError => {
          throw Object.assign(new Error('Engine capture persistence failed', { cause: captureError }), { code: 'PILOT_CAPTURE_FAILED' });
        });
      }
    }
    return probe(site, control, options.reservation);
  };
}

module.exports = { createBatteryTransport };
