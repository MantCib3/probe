'use strict';

// Entry point (`node server.js`): builds the HTTP server and dispatches
// routes. Implementation lives in lib/ — config, net-guard, http-fetch,
// classifier, probe-engine, scan-scheduler, static and routes/*.
// LAB_RUNTIME_FINGERPRINT.classifierSha256 covers this file plus lib/**/*.js.

const http = require('http');
const path = require('path');
const { URL } = require('url');
const { handleFreeCapture } = require('./lib/routes/free-capture');
const { SITES, PORT, LAB_RUNTIME_FINGERPRINT, IS_PRODUCTION, isStagingDeployment, getCataloguedCount, getScanSites } = require('./lib/config');
const { isEngineSource, resolveEngineSites } = require('./lib/scan-waves');
const { isPrivateHost } = require('./lib/net-guard');
const {
  hasIntegrityAbstention, makeClassifiedResult, normalizeResult, classify, classifyVerifyResponse,
  redirectRetainsProfileIdentity,
  CLASSIFIER_VERSION, EVIDENCE_SCHEMA_VERSION,
} = require('./lib/classifier');
const {
  withProfile, makeReqOptions, probe, requestedRetryDelayMs, usernamePreflight, planUsernameScan,
  probeWithDeadline,
} = require('./lib/probe-engine');
const {
  RATE_LIMIT_MAX, PUBLIC_AUX_POLICIES, reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS,
  reserveScanSlot, refundScanSlot, MAX_ACTIVE_SCANS,
  MAX_QUEUED_SCANS, acquireScanCapacity, releaseScanCapacity, SOURCE_COOLDOWN_THRESHOLD,
  sourceCooldownResult, recordSourceHealth,
} = require('./lib/scan-scheduler');
const { getClientIp } = require('./lib/request');
const { deploymentIdentity } = require('./lib/deployment-identity');
const { invalidTurnstileSitekey } = require('./lib/turnstile-config');
const {
  setSecurityHeaders, LEGACY_PAGE_REDIRECTS, serveStatic, handleHead, serveRequestPath,
} = require('./lib/static');
const { handlePostEndpoint } = require('./lib/routes/contact');
const { handleLabProbe, handleScan, handleQuickCheck } = require('./lib/routes/scan');
const { handleEmailCheck, handlePhoneCheck, handleDomainCheck, handleLinkGraph, handleAvatarHash, handleGravatar, handlePublicIntel } = require('./lib/routes/intel');
const { handleDiscourseActivity } = require('./lib/routes/discourse-activity');
const {
  handleLinkPreview, handleVerify, handleOgImage, handleFetchPage, handleSnapshot,
} = require('./lib/routes/page-tools');
const { handleDorkSearch, handleSelectedIndexedSearch } = require('./lib/routes/dork-search');
const { handleTraceArchive } = require('./lib/routes/trace-archive');
const { handleStaging, handleLabView } = require('./lib/routes/staging');
const { createBillingHandler } = require('./lib/routes/billing');
const { recursiveExpansionEnabled, handleRecursiveExpansion } = require('./lib/routes/recursive-expansion');
const { createAdvertisingHandler, handleAdvertisingAsset } = require('./lib/routes/advertising');
const handleBilling = createBillingHandler();
const handleAdvertising = createAdvertisingHandler();

function publicConfig(env = process.env) {
  const invalidSitekey = invalidTurnstileSitekey(env);
  if (invalidSitekey) console.warn('[turnstile] Invalid TURNSTILE_SITEKEY; using the public sitekey fallback. Check for a swapped paste.');
  return { turnstileSitekey: (!invalidSitekey && env.TURNSTILE_SITEKEY?.trim()) || '0x4AAAAAADFTcr011fUWBkXS',
    recursiveExpansionEnabled: recursiveExpansionEnabled(env),
    authoredActivityEnabled: env.PROBE_STAGING === '1',
    indexedSearchConfigured: isStagingDeployment(env) && env.PROBE_INDEXED_SEARCH_ENABLED === '1' &&
      ((env.PROBE_INDEXED_SEARCH_PROVIDER || 'brave') === 'brave'
        ? Boolean(env.BRAVE_SEARCH_API_KEY?.trim())
        : env.PROBE_INDEXED_SEARCH_PROVIDER === 'exa' && Boolean(env.EXA_API_KEY?.trim())),
    ...(isStagingDeployment(env) ? { publicDataEnabled: true } : {}),
    ...(env.PROBE_STAGING === '1' ? { archiveTraceEnabled: true } : {}) };
}

function dispatchAux(pathname, req, res, urlObj) {
  if (pathname === '/api/quick-check') return handleQuickCheck(res, urlObj);
  if (pathname === '/api/email-check') return handleEmailCheck(req, res, urlObj);
  if (pathname === '/api/phone-check') return handlePhoneCheck(req, res, urlObj);
  if (pathname === '/api/domain-check') return handleDomainCheck(req, res, urlObj);
  if (pathname === '/api/dork-search') return handleDorkSearch(res, urlObj);
  if (pathname === '/api/link-preview') return handleLinkPreview(res, urlObj);
}

const server = http.createServer((req, res) => {
  let urlObj;
  try { urlObj = new URL(req.url, `http://localhost:${PORT}`); }
  catch (_) { setSecurityHeaders(res); res.writeHead(400); return res.end('Bad Request'); }

  const pathname = urlObj.pathname;
  setSecurityHeaders(res, pathname);

  if (pathname === '/api/staging-advertising') {
    handleAdvertising(req, res, urlObj).catch(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Service unavailable.' }));
      }
    });
    return;
  }
  if (['/advertising-infrastructure', '/advertising-infrastructure.html',
    '/advertising-infrastructure.js'].includes(pathname)) {
    handleAdvertisingAsset(req, res, pathname).catch(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'Cache-Control': 'no-store' }); res.end();
      }
    });
    return;
  }
  if (pathname === '/api/recursive-expansion') {
    void handleRecursiveExpansion(req, res);
    return;
  }
  if (pathname.startsWith('/api/paid/')) {
    void handleBilling(pathname, req, res);
    return;
  }

  res.on('finish', () => {
    if (res.statusCode < 400) return;
    const method = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method) ? req.method : 'OTHER';
    console.warn(`[http] ${method} ${res.statusCode}`);
  });

  if (['/api/staging-probe', '/api/staging-health', '/api/staging-source-benchmark', '/api/staging-body-retention', '/api/staging-billing-health', '/api/staging-billing-accounting', '/api/staging-billing-recovery', '/api/staging-billing-stripe-health', '/api/staging-billing-stripe-setup', '/api/staging-billing-supplier-trial', '/api/staging-billing-supplier-acceptance'].includes(pathname)) {
    handleStaging(pathname, req, res).catch(error => {
      console.error('[staging-probe] handler failed; details withheld.');
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Staging handler failed.' }));
      }
    });
    return;
  }

  if (pathname === '/lab' || pathname.startsWith('/lab/') ||
      ['/api/staging-lab-report', '/api/staging-lab-review-sync', '/api/staging-lab-review-export'].includes(pathname)) {
    handleLabView(pathname, req, res).catch(error => {
      console.error('[lab-view] handler failed; details withheld.');
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end('Lab view failed.');
      }
    });
    return;
  }

  if (['/lab-review.html', '/lab-review.js', '/lab-review.css'].includes(pathname)) {
    res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    return res.end('Not found');
  }

  const canonicalPath = LEGACY_PAGE_REDIRECTS.get(pathname);
  if (canonicalPath) {
    res.writeHead(301, { Location: `${canonicalPath}${urlObj.search}` });
    return res.end();
  }

  if (pathname === '/api/gravatar/profile') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
      return res.end();
    }
    handleGravatar(req, res, urlObj).catch(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Request failed.' }));
      }
    });
    return;
  }

  if (pathname === '/api/avatar-hash') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
      return res.end();
    }
    handleAvatarHash(req, res).catch(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Request failed.' }));
      }
    });
    return;
  }

  if (pathname === '/api/trace-archive') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
      return res.end();
    }
    handleTraceArchive(req, res).catch(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Request failed.' }));
      }
    });
    return;
  }

  // Route POST requests to dedicated handlers
  if (req.method === 'POST') {
    if (['/api/email-check', '/api/phone-check', '/api/domain-check'].includes(pathname)) {
      handlePublicIntel(req, res, pathname).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Public lookup unavailable.' }));
        }
      });
      return;
    }
    if (pathname === '/api/dork-search' && urlObj.searchParams.get('mode') === 'selected-indexed') {
      handleSelectedIndexedSearch(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Indexed lookup unavailable.' }));
        }
      });
      return;
    }
    if (pathname === '/api/discourse-activity') {
      if (process.env.PROBE_STAGING !== '1') {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ error: 'Not found.' }));
      }
      handleDiscourseActivity(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Public activity is unavailable.' }));
        }
      });
    } else if (pathname === '/api/capture/free') {
      handleFreeCapture(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'capture_failed' }));
        }
      });
    } else if (pathname === '/api/link-graph') {
      handleLinkGraph(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) { res.writeHead(500); res.end('Internal Server Error'); }
      });
    } else if (pathname === '/api/contact' || pathname === '/api/report') {
      handlePostEndpoint(pathname, req, res).catch(() => {
        if (!res.writableEnded) { res.writeHead(500); res.end('Internal Server Error'); }
      });
    } else {
      res.writeHead(405, { Allow: 'GET' });
      res.end('Method Not Allowed');
    }
    return;
  }

  // Only allow GET past this point
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD, POST' });
    return res.end('Method Not Allowed');
  }

  if (req.method === 'HEAD') return handleHead(res, pathname);
  if (pathname === '/api/link-graph') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }

  if (Object.hasOwn(PUBLIC_AUX_POLICIES, pathname)) {
    const ip = getClientIp(req);
    const reservation = reservePublicAux(ip, pathname);
    if (!reservation.ok) {
      const busy = reservation.code === 'aux_busy';
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': busy ? '5' : '3600' });
      return res.end(JSON.stringify({
        ok: false,
        error: busy ? 'Auxiliary request limit reached. Try again shortly.' : 'Request limit reached. Try again later.',
        code: reservation.code,
      }));
    }
    res.once('finish', reservation.release);
    res.once('close', reservation.release);
    if (!reservation.turnstile) return dispatchAux(pathname, req, res, urlObj);

    verifyTurnstile(urlObj.searchParams.get('cf-token'), ip, TURNSTILE_ACTIONS.aux, { requireAction: true })
      .then(valid => {
        if (!valid || res.destroyed || res.writableEnded) {
          reservation.refund();
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Security check failed. Please refresh and try again.' }));
          }
          return;
        }
        dispatchAux(pathname, req, res, urlObj);
      })
      .catch(error => {
        reservation.refund();
        console.error('[aux] handler failed; details withheld.');
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Auxiliary request failed.' }));
        }
      });
    return;
  }

  if (IS_PRODUCTION && ['/api/verify', '/api/og-image', '/api/fetch-page', '/api/snapshot'].includes(pathname)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'Not found.' }));
  }

  if (pathname === '/api/lab-probe') return handleLabProbe(req, res, urlObj);

  if (pathname === '/api/check') return handleScan(req, res, urlObj);

  if (pathname === '/api/capture/free') return handleFreeCapture(req, res);

  if (pathname === '/api/verify') return handleVerify(res, urlObj);

  if (pathname === '/api/og-image') return handleOgImage(res, urlObj);

  if (pathname === '/api/fetch-page') return handleFetchPage(res, urlObj);

  if (pathname === '/api/snapshot') return handleSnapshot(res, urlObj);

  /* ── Serve sites.json for client ────────────────────────────────────── */
  if (pathname === '/sites.json') {
    return serveStatic(res, path.join(__dirname, 'sites.json'));
  }

  // Public deploy identity for pipeline verification; contains no secrets.
  if (pathname === '/version.json') {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
    let activeSites;
    try {
      const current = getScanSites();
      activeSites = current.filter(site => !isEngineSource(site))
        .concat(resolveEngineSites(current.filter(isEngineSource), 'probe'));
    } catch (error) {
      console.error('[version] Cannot resolve engine policies; details withheld.');
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'Engine policy cache unavailable' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
      commit: deploymentIdentity().commit,
      catalogSha256: LAB_RUNTIME_FINGERPRINT.catalogSha256,
      catalogueHash: LAB_RUNTIME_FINGERPRINT.catalogueHash,
      engineCatalogSha256: LAB_RUNTIME_FINGERPRINT.engineCatalogSha256,
      metadataHintsSha256: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
      classifierVersion: CLASSIFIER_VERSION,
      evidenceSchemaVersion: EVIDENCE_SCHEMA_VERSION,
      classifierSha256: LAB_RUNTIME_FINGERPRINT.classifierSha256,
      sourceRequestAdapterSha256: LAB_RUNTIME_FINGERPRINT.sourceRequestAdapterSha256,
      node: process.version,
      sources: {
        active: activeSites.length,
        manual: activeSites.filter(site => site.undetectable).length,
        catalogued: getCataloguedCount(),
      },
    }));
  }

  if (pathname === '/api/public-config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(publicConfig()));
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }

  serveRequestPath(res, pathname);
});

const HOST = process.env.HOST || (process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_SERVICE_NAME ? '0.0.0.0' : '127.0.0.1');
let didPortFallback = false;

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE' && !didPortFallback) {
    didPortFallback = true;
    console.log(`\n  Port ${PORT} is busy, retrying with an open port...`);
    server.listen(0, HOST);
    return;
  }
  throw err;
});

if (require.main === module) {
  require('./lib/suppression').suppressionConfigured();
  require('./scripts/billing-scrub').startScheduledScrub();
  require('./scripts/engine-robots-refresh').startScheduledRefresh();
  server.listen(PORT, HOST, () => {
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : PORT;

    console.log(`\n  ██████╗ ██████╗  ██████╗ ██████╗ ███████╗`);
    console.log(`  ██╔══██╗██╔══██╗██╔═══██╗██╔══██╗██╔════╝`);
    console.log(`  ██████╔╝██████╔╝██║   ██║██████╔╝█████╗  `);
    console.log(`  ██╔═══╝ ██╔══██╗██║   ██║██╔══██╗██╔══╝  `);
    console.log(`  ██║     ██║  ██║╚██████╔╝██████╔╝███████╗`);
    console.log(`  ╚═╝     ╚═╝  ╚═╝ ╚═════╝ ╚═════╝ ╚══════╝`);
    console.log(`\n  Username Intelligence — ${SITES.length} platforms`);
    console.log(`  http://localhost:${activePort}`);
    console.log(`  Stealth browser: disabled for username scans\n`);
  });
}

module.exports = { publicConfig, isPrivateHost, classify, classifyVerifyResponse, makeClassifiedResult, normalizeResult, probe, probeWithDeadline, withProfile, usernamePreflight, planUsernameScan, hasIntegrityAbstention, LAB_RUNTIME_FINGERPRINT,
  CLASSIFIER_VERSION, EVIDENCE_SCHEMA_VERSION,
  reserveScanSlot, refundScanSlot, acquireScanCapacity, releaseScanCapacity, sourceCooldownResult, recordSourceHealth,
  requestedRetryDelayMs, makeReqOptions, redirectRetainsProfileIdentity, RATE_LIMIT_MAX, MAX_ACTIVE_SCANS, MAX_QUEUED_SCANS, SOURCE_COOLDOWN_THRESHOLD };
