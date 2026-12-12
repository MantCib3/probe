'use strict';

const {
  getScanSites, CONCURRENCY, PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT, IS_PRODUCTION,
} = require('../config');
const { normalizeResult } = require('../classifier');
const { isValidUsername } = require('../validation');
const { probe, probeWithDeadline } = require('../probe-engine');
const {
  engineWaveRequested, filterNormalSources, foundOnlyDisclosure, planScanWaves, resolveEngineSites, runScanWaves,
} = require('../scan-waves');
const {
  RATE_LIMIT_MAX, TURNSTILE_ACTIONS, reserveScanSlot, refundScanSlot, acquireScanCapacity,
  releaseScanCapacity, sourceCooldownResult, recordSourceHealth, verifyTurnstile,
} = require('../scan-scheduler');
const { getClientIp } = require('../request');

const QUICK_SITE_NAMES = [
  'github', 'instagram', 'tiktok', 'x', 'twitter', 'reddit', 'youtube', 'twitch'
];

function getQuickSites() {
  const sites = filterNormalSources(getScanSites());
  const selected = [];
  const used = new Set();

  for (const key of QUICK_SITE_NAMES) {
    const hit = sites.find(s => !used.has(s.name) && s.name.toLowerCase() === key);
    if (hit) {
      selected.push(hit);
      used.add(hit.name);
    }
  }

  if (selected.length < 8) {
    for (const s of sites) {
      if (used.has(s.name)) continue;
      selected.push(s);
      used.add(s.name);
      if (selected.length >= 8) break;
    }
  }

  return selected;
}

function toQuickStatus(status) {
  if (status === 'skipped') return 'skipped';
  if (status === 'found' || status === 'deleted') return 'taken';
  if (status === 'not_found') return 'available';
  return 'unknown';
}

/* ── Local accuracy-lab probe ───────────────────────────────────────
 * Executes one source through the exact production probe function.
 * It is deliberately unavailable on Render/production and the server
 * binds to loopback in development, so this cannot become a public
 * arbitrary-probe or SSRF surface. */
function handleLabProbe(req, res, urlObj) {
  const remote = req.socket.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (IS_PRODUCTION || !isLoopback) {
    res.writeHead(404);
    return res.end('Not found');
  }
  const siteName = (urlObj.searchParams.get('site') || '').trim();
  const username = (urlObj.searchParams.get('username') || '').trim();
  const site = filterNormalSources(getScanSites()).find(candidate => candidate.name === siteName);
  if (!site || !isValidUsername(username)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid site or username.' }));
  }
  const activeProbe = probeWithDeadline(site, username, PROBE_DEADLINE_MS);
  res.on('close', () => {
    if (!res.writableEnded) activeProbe.cancel();
  });
  activeProbe.promise
    .then(result => {
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, runtimeFingerprint: LAB_RUNTIME_FINGERPRINT, result: normalizeResult(result) }));
    })
    .catch(error => {
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: error.message }));
    });
  return;
}

/* ── SSE endpoint ───────────────────────────────────────────────────── */
function handleScan(req, res, urlObj) {
  const username = (urlObj.searchParams.get('username') || '').trim();
  if (!isValidUsername(username)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid username. Use letters, numbers, dots, hyphens, underscores (1-50 chars).' }));
  }

  const ip      = getClientIp(req);
  const cfToken = (urlObj.searchParams.get('cf-token') || '').trim();

  res.writeHead(200, {
    'Content-Type' : 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection'   : 'keep-alive',
  });

  let cancelled = false;
  const activeProbes = new Set();
  req.on('close', () => {
    cancelled = true;
    for (const activeProbe of activeProbes) activeProbe.cancel();
    activeProbes.clear();
  });

  const send = (obj) => {
    if (!cancelled && !res.writableEnded) {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    }
  };

  if (!reserveScanSlot(ip)) {
    send({ type: 'error', error: `Scan limit reached — ${RATE_LIMIT_MAX} free scans per hour. Try again later.`, code: 429 });
    return res.end();
  }

  let capacity = null;
  let holdsCapacity = false;
  const releaseCapacity = () => {
    if (holdsCapacity) { holdsCapacity = false; releaseScanCapacity(); }
  };
  req.on('close', () => {
    if (capacity) capacity.cancel();
    releaseCapacity();
  });

  verifyTurnstile(cfToken, ip, TURNSTILE_ACTIONS.scan).then(async tsOk => {
    if (cancelled) { refundScanSlot(ip); return; }
    if (!tsOk) {
      refundScanSlot(ip);
      send({ type: 'error', error: 'Security check failed. Please refresh and try again.', code: 403 });
      return res.end();
    }

    capacity = acquireScanCapacity(position => send({ type: 'queued', position }));
    if (!capacity) {
      refundScanSlot(ip);
      send({ type: 'error', error: 'PROBE is busy right now. Please try again in a minute.', code: 503 });
      return res.end();
    }
    const granted = await capacity.ready;
    if (!granted || cancelled) {
      if (granted) releaseScanCapacity();
      return;
    }
    holdsCapacity = true;

    const includeEngines = engineWaveRequested(urlObj.searchParams);
    const plans = planScanWaves(getScanSites(), username, includeEngines);
    const waves = [{ phase: 'normal', plan: plans.normal }];
    if (includeEngines && plans.engine.total) waves.push({ phase: 'engine', plan: plans.engine });

    send({
      type: 'start',
      total: plans.total,
      username,
      skipped: plans.skipped,
      scheduled: plans.scheduled,
    });

    runScanWaves(waves, {
      concurrency: CONCURRENCY,
      isCancelled: () => cancelled,
      resolveWave(wave) {
        if (wave.phase !== 'engine') return wave;
        const engineSites = resolveEngineSites(getScanSites().filter(site => site.engineId), username);
        const engine = planScanWaves(engineSites, username, true).engine;
        plans.total += engine.total - plans.engine.total;
        plans.engine = engine;
        return { ...wave, plan: engine };
      },
      onWaveStart(phase, waveIndex) {
        if (waveIndex > 0) send({ type: 'phase', phase, done: waveIndex === 1 ? plans.normal.total : 0, total: plans.total });
      },
      async probe(site) {
        const cooled = sourceCooldownResult(site, username);
        if (cooled) return normalizeResult(cooled);

        const activeProbe = probeWithDeadline(site, username, PROBE_DEADLINE_MS);
        activeProbes.add(activeProbe);
        try {
          const result = await activeProbe.promise;
          recordSourceHealth(site, result);
          return normalizeResult(result);
        } catch (_) {
          return normalizeResult({
            name: site.name,
            category: site.category,
            url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
            status: 'unknown',
            statusCode: 0,
            reasonCodes: ['probe_rejected'],
            detectionMethod: 'http',
            bodyHash: null,
          });
        } finally {
          activeProbes.delete(activeProbe);
        }
      },
      onResult(result, site, done) {
        const normalized = normalizeResult(result);
        const extra = {};
        if (site) {
          if (site.cors)         extra.cors     = true;
          if (site.cfProxy)      extra.cfProxy  = true;
          if (site.requiresAuth) extra.auth     = true;
          if (site.checkMethod)  extra.checkMethod = site.checkMethod;
          if (site.errorMsg)     extra.errorMsg    = site.errorMsg;
          if (site.positiveMsg)  extra.positiveMsg = site.positiveMsg;
          extra.engineMode = site.engineMode || null;
          extra.verificationLabel = foundOnlyDisclosure(site, normalized);
          const checkUrl = (site.apiUrl || site.checkUrl || site.url).replace(/\{\}/g, encodeURIComponent(username));
          extra.checkUrl = checkUrl;
        }
        send({ type: 'result', ...normalized, done, total: plans.total, ...extra });
      },
    }).then(done => {
      if (!cancelled && !res.writableEnded) {
        releaseCapacity();
        send({ type: 'done', done, total: plans.total });
        res.end();
      }
    }).catch(() => {
      releaseCapacity();
      if (!cancelled && !res.writableEnded) {
        send({ type: 'error', error: 'Server error. Please try again.' });
        res.end();
      }
    });
  }).catch(() => {
    releaseCapacity();
    if (!cancelled) {
      send({ type: 'error', error: 'Server error. Please try again.' });
      res.end();
    }
  });

  return;
}

/* ── Quick check endpoint (instant, top platforms) ─────────────────── */
function handleQuickCheck(res, urlObj) {
  const username = (urlObj.searchParams.get('username') || '').trim();
  if (!isValidUsername(username)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid username.' }));
  }

  const quickSites = getQuickSites();
  Promise.all(quickSites.map(site => probe(site, username)))
    .then(items => {
      const results = items.map(r => ({
        name: r.name,
        category: r.category,
        status: toQuickStatus(r.status),
        sourceStatus: r.status,
        formatReason: r.formatReason || null,
        url: r.url,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ username, total: results.length, results }));
    })
    .catch(() => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Quick check failed.' }));
    });
  return;
}

module.exports = { handleLabProbe, handleScan, handleQuickCheck };
