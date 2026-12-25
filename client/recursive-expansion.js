'use strict';

// Standalone scheduler: scanBudget limits adapter invocations, not network requests.
// Seeds are { value, confirmed: true, label?, provenance? }; provenance is JSON-like data.
// Only confirmed handles matching scan validation are scheduled. "confirmed" is
// caller-supplied lead vetting, not an identity claim. The adapter must validate
// again before network access. Adapter responses must contain JSON-like data.
// The external root scan is depth 0; seed paths start at depth 1, excluding the root.
// scan(node, { signal }) returns { seeds?: [], stop?: boolean, partial?: boolean }.
// Paths and parents use the first discovery; edges retain later discovery details.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root) root.RecursiveExpansion = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  const DEFAULT_DEPTH = 2;
  const MAX_DEPTH = 3;
  const DEFAULT_BREADTH = 10;
  const MAX_BREADTH = 100;
  const DEFAULT_NODES = 100;
  const MAX_NODES = 1000;

  function copyData(value, seen = new Map()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))) return value;
    if (!value || typeof value !== 'object') throw new TypeError('provenance must be JSON-like data');
    if (seen.has(value)) throw new TypeError('provenance must not contain cycles');
    if (!Array.isArray(value) && Object.prototype.toString.call(value) !== '[object Object]') {
      throw new TypeError('provenance must be JSON-like data');
    }
    const copy = Array.isArray(value) ? [] : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: copyData(value[key], seen), writable: true, enumerable: true, configurable: true,
      });
    }
    seen.delete(value);
    return copy;
  }

  function limit(value, fallback, max, name) {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < 0 || value > max) {
      throw new RangeError(`${name} must be an integer between 0 and ${max}`);
    }
    return value;
  }

  function validHandle(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,50}$/.test(value);
  }

  function seedOf(item) {
    if (!item || typeof item !== 'object' || item.confirmed !== true || !validHandle(item.value)) return null;
    const value = item.value;
    return {
      id: value.toLowerCase(), value,
      label: typeof item.label === 'string' ? item.label : null,
      provenance: item.provenance === undefined ? null : item.provenance,
    };
  }

  // Resolves on abort even if the adapter ignores its signal; late results are ignored.
  function invoke(scan, node, signal) {
    if (!signal) return Promise.resolve().then(() => scan(node, { signal }));
    return new Promise((resolve, reject) => {
      let settled = false;
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        fn(value);
      }
      function onAbort() { finish(resolve, { aborted: true }); }
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) return onAbort();
      try {
        Promise.resolve(scan(node, { signal }))
          .then(value => finish(resolve, { value }), error => finish(reject, error));
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  async function expandGraph(options) {
    if (!options || typeof options !== 'object' || typeof options.scan !== 'function') {
      throw new TypeError('options.scan must be a function');
    }
    if (!Array.isArray(options.seeds)) throw new TypeError('options.seeds must be an array');
    if (!Number.isSafeInteger(options.scanBudget) || options.scanBudget < 0) {
      throw new RangeError('scanBudget must be a non-negative safe integer');
    }
    if (options.scanned !== undefined && !Array.isArray(options.scanned)) {
      throw new TypeError('scanned must be an array');
    }
    const limits = {
      maxDepth: limit(options.maxDepth, DEFAULT_DEPTH, MAX_DEPTH, 'maxDepth'),
      maxBreadth: limit(options.maxBreadth, DEFAULT_BREADTH, MAX_BREADTH, 'maxBreadth'),
      maxNodes: limit(options.maxNodes, DEFAULT_NODES, MAX_NODES, 'maxNodes'),
      scanBudget: options.scanBudget,
    };
    const signal = options.signal;
    if (signal && (typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function' || typeof signal.aborted !== 'boolean')) {
      throw new TypeError('signal must be an AbortSignal');
    }
    const known = new Map();
    const scanned = new Set((options.scanned || [])
      .map(item => typeof item === 'string' ? item : item && item.value)
      .filter(validHandle).map(value => value.toLowerCase()));
    const nodes = [];
    const edges = [];
    const reasons = [];
    let scans = 0;
    let stopReason = null;
    function partial(reason) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
    function addSeeds(seeds, parent) {
      const local = new Set();
      let accepted = 0;
      for (const raw of seeds) {
        const seed = seedOf(raw);
        if (!seed || local.has(seed.id)) continue;
        local.add(seed.id);
        // Existing links still count toward breadth; they do not create new scans.
        if (accepted >= limits.maxBreadth) {
          partial('max_breadth');
          continue;
        }
        accepted++;
        let node = known.get(seed.id);
        if (!node && (parent ? parent.depth >= limits.maxDepth : limits.maxDepth === 0)) {
          partial('max_depth');
          continue;
        }
        if (!node) {
          if (nodes.length >= limits.maxNodes) {
            partial('max_nodes');
            continue;
          }
          node = {
            id: seed.id, value: seed.value, label: seed.label, provenance: copyData(seed.provenance),
            vetting: 'confirmed', parent: parent ? parent.id : null,
            depth: parent ? parent.depth + 1 : 1,
            path: parent ? parent.path.concat(seed.value) : [seed.value],
            status: scanned.has(seed.id) ? 'scanned' : 'queued', scanResult: null,
          };
          known.set(seed.id, node);
          nodes.push(node);
        }
        if (parent) edges.push({
          from: parent.id, to: node.id, label: seed.label,
          vetting: 'confirmed', provenance: copyData(seed.provenance),
        });
      }
    }

    addSeeds(options.seeds, null);
    if (signal && signal.aborted) stopReason = 'aborted';
    for (let i = 0; !stopReason && i < nodes.length; i++) {
      const node = nodes[i];
      if (signal && signal.aborted) { stopReason = 'aborted'; break; }
      if (node.status === 'scanned') continue;
      if (scans >= limits.scanBudget) { stopReason = 'scan_budget'; break; }
      node.status = 'scanning';
      scans++;
      let response;
      try {
        // The adapter gets its own node/path, not the scheduler's mutable records.
        const result = await invoke(options.scan, {
          ...node, path: node.path.slice(), provenance: copyData(node.provenance),
        }, signal);
        if (signal && result.aborted) {
          node.status = 'cancelled';
          stopReason = 'aborted';
          break;
        }
        response = signal ? result.value : result;
        if (!response || typeof response !== 'object' ||
            (response.seeds !== undefined && !Array.isArray(response.seeds))) {
          throw new TypeError('invalid scan response');
        }
        node.scanResult = copyData(response);
      } catch (error) {
        node.status = signal && signal.aborted ? 'cancelled' : 'error';
        stopReason = node.status === 'cancelled' ? 'aborted' : 'scan_error';
        break;
      }
      if (signal && signal.aborted) {
        node.status = 'cancelled';
        stopReason = 'aborted';
        break;
      }
      node.status = 'scanned';
      try {
        addSeeds(node.scanResult.seeds || [], node);
      } catch (error) {
        node.status = 'error';
        stopReason = 'scan_error';
        break;
      }
      if (response.stop || response.partial) {
        stopReason = response.stop ? 'adapter_stop' : 'adapter_partial';
        break;
      }
    }
    if (stopReason) partial(stopReason);
    return { nodes, edges, scans, limits, partial: reasons.length > 0, reasons, stopReason };
  }

  return Object.freeze({ expandGraph, DEFAULT_DEPTH, MAX_DEPTH, DEFAULT_BREADTH, MAX_BREADTH, DEFAULT_NODES, MAX_NODES });
});
