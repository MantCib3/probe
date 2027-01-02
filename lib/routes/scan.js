'use strict';

const {
  ENGINE_CATALOG, getScanSites, CONCURRENCY, PROBE_DEADLINE_MS, LAB_RUNTIME_FINGERPRINT, IS_PRODUCTION,
  isStagingDeployment,
} = require('../config');
const { captureEmptyReason, withArchiveTrace } = require('../capture-honesty');
const { normalizeResult } = require('../classifier');
const { presentResult } = require('../evidence-grade');
const { isValidUsername } = require('../validation');
const { probeWithDeadline, usernamePreflight, manualOnlyResult } = require('../probe-engine');
const { manualAttemptSummary } = require('../manual-summary');
const { manualDeadlineResult, manualResult } = require('../manual-attempt');
const {
  engineWaveRequested, filterNormalSources, foundOnlyDisclosure, planScanWaves, resolveEngineSites, runScanWaves,
  selectMeasuredEngineSites,
} = require('../scan-waves');
const {
  RATE_LIMIT_MAX, TURNSTILE_ACTIONS, reserveScanSlot, refundScanSlot, acquireScanCapacity,
  releaseScanCapacity, sourceCooldownResult, recordSourceHealth, verifyTurnstile,
} = require('../scan-scheduler');
const { getClientIp } = require('../request');
const { isSuppressed } = require('../suppression');
const { createScanFollowUp } = require('../scan-follow-up');
const {
  controlProbeEnabled, isControlProbeEligible, generateControlUsername,
  applyControlOutcome, createControlProbeBudget,
} = require('../control-probe');
const EVIDENCE_CONTEXT = {
  catalogueHash: LAB_RUNTIME_FINGERPRINT.catalogueHash,
  metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
};

const QUICK_SITE_NAMES = [
  'github', 'instagram', 'tiktok', 'x (twitter)', 'reddit', 'youtube', 'twitch'
];
const MANUAL_SOURCE_TIMEOUT_MS = 8000;
const MANUAL_WAVE_BUDGET_MS = 45000;

function probeFailureResult(site, username) {
  if (site.undetectable && isStagingDeployment()) {
    return manualResult(site, username, 'not_attempted_error', {
      reason: 'The manual attempt could not be started; no profile response was captured.',
    });
  }
  if (site.undetectable) return manualOnlyResult(site, username);
  return {
    name: site.name,
    category: site.category,
    url: site.url.replace(/\{\}/g, encodeURIComponent(username)),
    status: 'unknown',
    statusCode: 0,
    reasonCodes: ['probe_rejected'],
    detectionMethod: 'http',
    bodyHash: null,
  };
}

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

/* ── Local accuracy-lab probe ───────────────────────────────────────
 * Executes one source through the exact production probe function.
 * It is deliberately unavailable on Render/production and the server
 * binds to loopback in development, so this cannot become a public
 * arbitrary-probe or SSRF surface. */
function handleLabProbe(req, res, urlObj) {
  // Operator-only lab measurements deliberately bypass public suppression.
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
      res.end(JSON.stringify({ ok: true, runtimeFingerprint: LAB_RUNTIME_FINGERPRINT, result: presentResult(normalizeResult(result, { ...EVIDENCE_CONTEXT, sourceId: site.sourceId, handle: username })) }));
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

  let suppressed;
  try { suppressed = isSuppressed(username); }
  catch (error) {
    if (error.code !== 'SUPPRESSION_LIST_UNAVAILABLE') throw error;
    send({ type: 'error', error: 'Search is temporarily unavailable. Please try again later.', code: 503 });
    return res.end();
  }
  if (suppressed) {
    send({ type: 'error', error: 'This search is unavailable due to a removal request.', code: 'suppressed_by_request' });
    return res.end();
  }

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

    const followUp = createScanFollowUp({ isSuppressed });
    const scanCache = new Map();
    const controlEnabled = controlProbeEnabled();
    const includeEngines = engineWaveRequested(urlObj.searchParams);
    const suppressedNames = new Set(getScanSites()
      .filter(site => site.sourceId && isSuppressed(username, site.sourceId)).map(site => site.name));
    const scanSites = getScanSites();
    const plans = planScanWaves(filterNormalSources(scanSites).concat(
      includeEngines ? selectMeasuredEngineSites(scanSites, ENGINE_CATALOG) : []), username, includeEngines);
    const stagingManual = isStagingDeployment();
    const manualQueue = stagingManual ? plans.normal.queue.filter(site => site.undetectable) : [];
    const automaticQueue = stagingManual ? plans.normal.queue.filter(site => !site.undetectable) : [...plans.normal.queue];
    if (controlEnabled) automaticQueue.sort((a, b) => Number(b.name === 'Instagram') - Number(a.name === 'Instagram'));
    const controlBudget = createControlProbeBudget({
      priorityPending: controlEnabled && automaticQueue.some(site => site.name === 'Instagram'),
    });
    const waves = [{ phase: 'normal', plan: { ...plans.normal, queue: automaticQueue,
      total: plans.normal.total - manualQueue.length } }];
    if (includeEngines && plans.engine.total) waves.push({ phase: 'engine', plan: plans.engine });
    if (manualQueue.length) waves.push({ phase: 'manual', plan: {
      queue: manualQueue, skipped: [], total: manualQueue.length,
    } });
    let manualDeadline = null;
    const manualResults = [];

    send({
      type: 'start',
      total: plans.total,
      username,
      skipped: plans.skipped,
      scheduled: plans.scheduled,
      sourceCounts: { automatic: plans.total - plans.normal.queue.filter(site => site.undetectable).length,
        manual: plans.normal.queue.filter(site => site.undetectable).length },
    });

    runScanWaves(waves, {
      concurrency: CONCURRENCY,
      isCancelled: () => cancelled,
      resolveWave(wave) {
        if (wave.phase !== 'engine') return wave;
        const engineSites = resolveEngineSites(selectMeasuredEngineSites(getScanSites(), ENGINE_CATALOG), username);
        const engine = planScanWaves(engineSites, username, true).engine;
        plans.total += engine.total - plans.engine.total;
        plans.engine = engine;
        return { ...wave, plan: engine };
      },
      onWaveStart(phase, waveIndex) {
        if (phase === 'manual') manualDeadline = Date.now() + MANUAL_WAVE_BUDGET_MS;
        if (waveIndex > 0) send({ type: 'phase', phase, total: plans.total });
      },
      async probe(site) {
        if (isSuppressed(username, site.sourceId)) {
          return normalizeResult({
            name: site.name, category: site.category, url: null, status: 'skipped',
            statusCode: 0, reasonCodes: ['suppressed_by_request'],
            ...(site.undetectable ? { lane: 'manual', attempted: false,
              outcome: 'not_attempted_suppressed', reason: 'This source was not attempted due to a removal request.' } : {}),
          }, { ...EVIDENCE_CONTEXT, handle: username });
        }
        if (site.undetectable && !stagingManual) {
          return normalizeResult(manualOnlyResult(site, username), { ...EVIDENCE_CONTEXT, handle: username });
        }
        if (site.undetectable && manualDeadline !== null && Date.now() >= manualDeadline) {
          return normalizeResult(manualDeadlineResult(site, username), { ...EVIDENCE_CONTEXT, handle: username });
        }
        const cooled = site.undetectable ? null : sourceCooldownResult(site, username);
        if (cooled) return normalizeResult(cooled, { ...EVIDENCE_CONTEXT, handle: username });

        const timeout = site.undetectable
          ? Math.max(1, Math.min(MANUAL_SOURCE_TIMEOUT_MS, manualDeadline - Date.now()))
          : PROBE_DEADLINE_MS;
        const activeProbe = probeWithDeadline(site, username, timeout, { scanCache });
        activeProbes.add(activeProbe);
        try {
          let result = await activeProbe.promise;
          let controlOutcome;
          if (controlEnabled && isControlProbeEligible(site, result)) {
            const slot = controlBudget.reserve(site.name === 'Instagram');
            if (!slot) {
              result = applyControlOutcome(result, undefined, 'cap_reached');
              if (result.controlProbe.demoted) controlBudget.noteDemotion();
            } else {
              let controlName = null;
              try {
                controlName = generateControlUsername(site, username);
                if (controlName && isSuppressed(controlName, site.sourceId)) {
                  controlName = generateControlUsername(site, username);
                  if (controlName && isSuppressed(controlName, site.sourceId)) controlName = null;
                }
              } catch (_) {
                controlName = null;
              }
              if (!controlName || cancelled || (site.undetectable && Date.now() >= manualDeadline)) {
                slot.unavailable();
                result = applyControlOutcome(result, undefined, 'control_unavailable');
                if (result.controlProbe.demoted) controlBudget.noteDemotion();
              } else {
                // Prevent the probe engine's optional Bluesky audit fetch from following up this control identity.
                const controlTimeout = site.undetectable
                  ? Math.max(1, Math.min(MANUAL_SOURCE_TIMEOUT_MS, manualDeadline - Date.now())) : 10000;
                slot.start();
                let controlStatus;
                let controlProbe;
                try {
                  controlProbe = probeWithDeadline(site, controlName, controlTimeout, { plcFetch: async () => null });
                  activeProbes.add(controlProbe);
                  const controlResult = await controlProbe.promise;
                  controlStatus = controlResult?.status;
                } catch (_) {
                  controlStatus = undefined;
                } finally {
                  if (controlProbe) activeProbes.delete(controlProbe);
                }
                result = applyControlOutcome(result, controlStatus);
                slot.finish(controlStatus === 'found' ? 'demoted'
                  : controlStatus === 'not_found' ? 'corroborated' : 'inconclusive',
                  result.controlProbe.demoted);
              }
            }
            controlOutcome = result.controlProbe.outcome;
          }
          recordSourceHealth(site, result, controlOutcome);
          const enriched = result.status === 'found' && result.lane !== 'manual' && !cancelled
            ? await followUp(result, site, username, activeProbe.controller?.signal)
            : result;
          return normalizeResult(enriched, { ...EVIDENCE_CONTEXT, handle: username });
        } catch (_) {
          return normalizeResult(probeFailureResult(site, username), { ...EVIDENCE_CONTEXT, handle: username });
        } finally {
          activeProbes.delete(activeProbe);
        }
      },
      onResult(result, site, done) {
        if (site?.name === 'Instagram') controlBudget.releasePriority();
        if (!site && suppressedNames.has(result.name)) {
          result = { name: result.name, category: result.category, url: null, status: 'skipped',
            statusCode: 0, reasonCodes: ['suppressed_by_request'] };
        }
        const extra = { sourceId: site ? site.sourceId || null : null };
        let normalized = normalizeResult(result, { ...EVIDENCE_CONTEXT, sourceId: extra.sourceId, handle: username });
        if (isStagingDeployment()) {
          const reason = captureEmptyReason(normalized);
          const { captureEmptyReason: previousReason, ...cleanResult } = normalized;
          normalized = withArchiveTrace(reason ? { ...cleanResult, captureEmptyReason: reason } : cleanResult);
        }
        if (normalized.lane === 'manual') {
          manualResults.push(normalized);
          console.info(JSON.stringify({ event: 'manual_attempt', source: normalized.name,
            outcome: normalized.outcome, attempted: normalized.attempted,
            attemptedAt: normalized.attemptedAt, statusCode: normalized.statusCode,
            marker: normalized.identityMarker || normalized.marker || null, reason: normalized.reason,
            controlOutcome: normalized.controlProbe?.outcome || 'not_run',
            sourceNeedsFix: normalized.sourceNeedsFix === true }));
        }
        if (site) {
          if (site.cors)         extra.cors     = true;
          if (site.cfProxy)      extra.cfProxy  = true;
          if (site.requiresAuth) extra.auth     = true;
          if (site.checkMethod)  extra.checkMethod = site.checkMethod;
          if (site.errorMsg)     extra.errorMsg    = site.errorMsg;
          if (site.positiveMsg)  extra.positiveMsg = site.positiveMsg;
          extra.engineMode = site.engineMode || null;
          extra.verificationLabel = foundOnlyDisclosure(site, normalized);
          if (!normalized.reasonCodes.includes('suppressed_by_request')) {
            extra.checkUrl = (site.apiUrl || site.checkUrl || site.url).replace(/\{\}/g, encodeURIComponent(username));
          }
        }
        send({ type: 'result', ...presentResult(normalized), done, total: plans.total, ...extra });
      },
    }).then(done => {
      if (!cancelled && !res.writableEnded) {
        releaseCapacity();
        const controlSummary = controlBudget.summary();
        send({ type: 'done', done, total: plans.total, manualAttempts: manualAttemptSummary(manualResults),
          manualWallTimeMs: manualDeadline === null ? 0 : Date.now() - (manualDeadline - MANUAL_WAVE_BUDGET_MS),
          controlProbe: {
          ...controlSummary, enabled: controlEnabled,
          ...(controlEnabled ? {} : {
            eligible: 0, attempted: 0, demoted: 0, corroborated: 0,
            inconclusive: 0, unavailable: 0, capSkipped: 0,
          }),
        } });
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

/* ── Quick links to top platforms ───────────────────────────────────── */
function handleQuickCheck(res, urlObj) {
  const username = (urlObj.searchParams.get('username') || '').trim();
  if (!isValidUsername(username)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid username.' }));
  }

  const results = getQuickSites().map(site => {
    const manual = Boolean(site.undetectable);
    const skipped = manual ? null : usernamePreflight(site, username);
    return {
      name: site.name,
      category: site.category,
      status: manual ? 'manual' : skipped ? 'skipped' : 'link',
      sourceStatus: null,
      formatReason: skipped ? skipped.formatReason : null,
      url: skipped ? null : site.url.replace(/\{\}/g, encodeURIComponent(username)),
    };
  });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  return res.end(JSON.stringify({ username, total: results.length, results }));
}

module.exports = { handleLabProbe, handleScan, handleQuickCheck, getQuickSites, probeFailureResult };
