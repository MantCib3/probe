'use strict';

const crypto = require('node:crypto');
const { HONEST_USER_AGENT } = require('./source-request-adapter');
const { githubSocialClues } = require('./lib/staging-social-clues');
const { keybaseClues } = require('./lib/staging-keybase-clues');
const { keyUrl, comparePublicKeys } = require('./lib/staging-ssh-clues');
const { captureEmptyReason, withArchiveTrace } = require('./lib/capture-honesty');
const census = require('./tools/census-observe');
const {
  isGuardedControlSource, isVerificationCandidate, isJsonIdentityCandidate,
} = require('./tools/guarded-control-scope');

const CONTROL_HEADERS = new Set([
  'user-agent', 'accept', 'accept-language', 'referer', 'cache-control', 'connection',
  'upgrade-insecure-requests', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site',
  'sec-fetch-user', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
]);
const IDENTITY_JSON_FIELDS = new Set([
  'handle', 'login', 'nick', 'nickname', 'user_nick', 'user_name', 'username',
]);

function emptyControlMarkerEvidence() {
  return { positiveIdentityMarkers: [], jsonIdentityPaths: [] };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractControlMarkerEvidence(capture, username) {
  if (!capture || !Buffer.isBuffer(capture.body) || !capture.complete || capture.truncated) {
    return emptyControlMarkerEvidence();
  }
  const body = capture.body.toString('utf8');
  const markers = [];
  const lowerUsername = username.toLowerCase();
  const usernamePattern = new RegExp(escapeRegExp(username), 'gi');
  for (const match of body.matchAll(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi)) {
    const occurrences = [...match[0].matchAll(usernamePattern)];
    if (occurrences.length !== 1) continue;
    const marker = match[0].replace(usernamePattern, '{}');
    if (marker.length <= 256 && marker.replace('{}', '').trim().length >= 8 &&
        !marker.toLowerCase().includes(lowerUsername)) markers.push(marker);
  }

  const jsonIdentityPaths = new Set();
  let document;
  try { document = JSON.parse(body); } catch (_) {
    return { positiveIdentityMarkers: [...new Set(markers)].slice(0, 4), jsonIdentityPaths: [] };
  }
  let visited = 0;
  const visit = (value, path = '', depth = 0) => {
    if (++visited > 5000 || depth > 10 || value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && IDENTITY_JSON_FIELDS.has(key.toLowerCase()) &&
          child.toLowerCase() === lowerUsername) {
        const pointer = `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
        if (pointer.length <= 256 && !pointer.toLowerCase().includes(lowerUsername)) {
          jsonIdentityPaths.add(pointer);
        }
      }
      if (child && typeof child === 'object') {
        const segment = Array.isArray(value) ? String(key) : key.replace(/~/g, '~0').replace(/\//g, '~1');
        visit(child, `${path}/${segment}`, depth + 1);
      }
    }
  };
  visit(document);
  return {
    positiveIdentityMarkers: [...new Set(markers)].slice(0, 4),
    jsonIdentityPaths: [...jsonIdentityPaths].slice(0, 4),
  };
}

function validJsonIdentityPath(pointer, username) {
  return typeof pointer === 'string' && pointer.length <= 256 && pointer.startsWith('/') &&
    !pointer.toLowerCase().includes(username.toLowerCase()) &&
    !pointer.slice(1).split('/').some(part => /~(?![01])/.test(part) ||
      ['__proto__', 'prototype', 'constructor'].includes(part.replace(/~1/g, '/').replace(/~0/g, '~')));
}

function applyControlIdentityEvidence(site, username, evidence) {
  if (evidence === undefined) return site;
  if (!isVerificationCandidate(site.name) || !evidence || typeof evidence !== 'object' ||
      Array.isArray(evidence)) return null;
  if (isJsonIdentityCandidate(site.name)) {
    if (Object.keys(evidence).join(',') !== 'jsonPositivePath' ||
        !validJsonIdentityPath(evidence.jsonPositivePath, username) ||
        site.positiveMsg || site.positiveIdentityMarkers) return null;
    const adapter = site.requestAdapter || { method: 'GET' };
    if (adapter.method !== 'GET' || adapter.response?.json?.positive) return null;
    return {
      ...site,
      requestAdapter: {
        ...adapter,
        response: {
          ...adapter.response,
          json: {
            ...adapter.response?.json,
            positive: { path: evidence.jsonPositivePath, op: 'equals', value: username },
          },
        },
      },
    };
  }
  if (Object.keys(evidence).join(',') !== 'positiveIdentityMarkers' ||
      !Array.isArray(evidence.positiveIdentityMarkers) ||
      evidence.positiveIdentityMarkers.length < 1 || evidence.positiveIdentityMarkers.length > 4 ||
      site.positiveMsg || site.positiveIdentityMarkers ||
      evidence.positiveIdentityMarkers.some(marker =>
        typeof marker !== 'string' || marker.length > 256 || marker.split('{}').length !== 2 ||
        marker.replace('{}', '').trim().length < 8 || marker.toLowerCase().includes(username.toLowerCase()))) {
    return null;
  }
  return { ...site, positiveIdentityMarkers: [...evidence.positiveIdentityMarkers] };
}

function publicControlGuard(guard) {
  return request => {
    if (Object.keys(request.headers || {}).some(name => !CONTROL_HEADERS.has(name.toLowerCase()))) {
      throw Object.assign(new Error('staging_guard_credentials_or_custom_headers'), {
        code: 'staging_guard_credentials_or_custom_headers',
      });
    }
    return guard(request);
  };
}

// Census requests may only reach domains already in the active catalog.
function catalogDomains(sites) {
  const domains = new Set();
  for (const site of sites) {
    if (site.defunct) continue;
    for (const key of ['url', 'urlMain', 'apiUrl', 'checkUrl']) {
      try { domains.add(census.registrableDomain(new URL(String(site[key]).replace(/\{\}/g, 'x')).hostname)); } catch (_) {}
    }
  }
  return domains;
}

function parseCensus(input, domains, isValidUsername) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { url, method = 'GET', body = null, contentType = null, username, variant = 'honest' } = input;
  if (typeof username !== 'string' || !isValidUsername(username)) return null;
  if (!['GET', 'HEAD', 'POST'].includes(method) || !['honest', 'browserlike'].includes(variant)) return null;
  if (body !== null && (method !== 'POST' || typeof body !== 'string' || body.length > 1500)) return null;
  if (contentType !== null && !['application/json', 'application/x-www-form-urlencoded'].includes(contentType)) return null;
  let parsed;
  try { parsed = new URL(url); } catch (_) { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !domains.has(census.registrableDomain(parsed.hostname))) return null;
  return { url: parsed.href, method, body, contentType, username, variant };
}

// Header variants for A/B measurement; detection rules are never altered.
function applyVariant(site, variant) {
  if (variant === undefined || variant === 'catalog') return site;
  const adapter = site.requestAdapter || { method: 'GET' };
  const headers = { ...(adapter.headers || {}) };
  for (const name of Object.keys(headers)) if (name.toLowerCase() === 'user-agent') delete headers[name];
  const clone = { ...site };
  delete clone.crawlerUA;
  if (variant === 'honest') headers['User-Agent'] = HONEST_USER_AGENT;
  else if (variant !== 'browserlike') return null;
  clone.requestAdapter = { ...adapter, headers };
  return clone;
}

function createStagingHandler(options) {
  const { enabled, secret, sites, isValidUsername, readBody, probeWithDeadline, deadlineMs, runtimeFingerprint } = options;
  const hourlyLimit = Number.isInteger(options.hourlyLimit) && options.hourlyLimit > 0 ? Math.min(options.hourlyLimit, 600) : 120;
  if (enabled && (typeof secret !== 'string' || Buffer.byteLength(secret) < 32)) {
    throw new Error('PROBE_STAGING requires a STAGING_PROBE_KEY of at least 32 bytes.');
  }
  const digest = value => crypto.createHash('sha256').update(value).digest();
  const expected = digest(secret || '');
  const domains = catalogDomains(sites || []);
  const observe = options.observe || census.observe;
  let active = 0;
  let used = 0;
  let windowStarted = Date.now();
  let billingHealthActive = false;
  let billingHealthNext = 0;
  let billingAccountingActive = false;
  let billingAccountingNext = 0;
  let stripeSetupActive = false;
  let stripeSetupNext = 0;
  let supplierTrialActive = false;
  let bodyRetentionActive = false;
  let bodyRetentionNext = 0;

  return async function handleStaging(pathname, req, res) {
    const send = (status, payload, headers = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(payload));
    };
    if (!enabled) return send(404, { ok: false, error: 'Not found.' });
    const authorization = req.headers.authorization || '';
    if (!authorization.startsWith('Bearer ') ||
        !crypto.timingSafeEqual(expected, digest(authorization.slice(7)))) {
      return send(401, { ok: false, error: 'Authentication required.' });
    }
    if (pathname === '/api/staging-health') {
      if (req.method !== 'GET') return send(405, { ok: false, error: 'GET required.' }, { Allow: 'GET' });
      return send(200, { ok: true, runtimeFingerprint, deployment: options.deployment,
        guardedCampaign: options.censusCampaign?.identity() || null,
        guardedControls: options.controlCampaign?.identity() || null,
        credentialsConfigured: options.credentialsConfigured || {},
        labBodyRetentionAvailable: Boolean(options.bodyRetention),
        labBenchmarkBodyCaptureEnabled: options.labBenchmarkBodyCaptureEnabled === true });
    }
    if (pathname === '/api/staging-body-retention') {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
      if (!options.bodyRetention) return send(404, { ok: false, error: 'Not found.' });
      if (bodyRetentionActive || Date.now() < bodyRetentionNext) {
        return send(429, { ok: false, error: 'Body retention cleanup rate limited.' }, { 'Retry-After': '30' });
      }
      bodyRetentionActive = true;
      bodyRetentionNext = Date.now() + 30000;
      try {
        return send(200, { ok: true, retention: await options.bodyRetention() });
      } catch (_) {
        console.error('[lab-body-retention] expiry cleanup failed; operator action required.');
        return send(503, { ok: false, error: 'Lab body retention cleanup failed.' });
      } finally { bodyRetentionActive = false; }
    }
    if (pathname === '/api/staging-source-benchmark') {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
      if (!options.sourceBenchmark) return send(404, { ok: false, error: 'Not found.' });
      let input;
      try {
        req.setTimeout(5000, () => req.destroy());
        input = JSON.parse(await readBody(req, 256 * 1024));
      } catch (error) {
        return send(error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'Invalid bounded benchmark input.' });
      } finally { req.setTimeout(0); }
      try {
        return send(200, { ok: true, benchmark: await options.sourceBenchmark(input), runtimeFingerprint });
      } catch (error) {
        console.error('[source-benchmark] request failed; inspect durable status before retrying. Details withheld.');
        return send(error.status || 503, { ok: false, error: error.publicCode || 'Benchmark unavailable; inspect saved status before retrying.' });
      }
    }
    if (['/api/staging-billing-health', '/api/staging-billing-stripe-health'].includes(pathname)) {
      const stripeCheck = pathname === '/api/staging-billing-stripe-health';
      const check = stripeCheck ? options.stripeHealth : options.billingHealth;
      if (req.method !== 'GET') return send(405, { ok: false, error: 'GET required.' }, { Allow: 'GET' });
      if (!check) return send(404, { ok: false, error: 'Not found.' });
      if (billingHealthActive || Date.now() < billingHealthNext) {
        return send(429, { ok: false, error: 'Readiness check rate limited.' }, { 'Retry-After': '30' });
      }
      billingHealthActive = true;
      billingHealthNext = Date.now() + 30000;
      try {
        return send(200, { ok: true, [stripeCheck ? 'stripe' : 'database']: await check() });
      } catch (_) {
        console.error(`[staging-billing-health] ${stripeCheck ? 'Stripe sandbox' : 'read-only database'} verification failed; details withheld.`);
        return send(503, { ok: false, error: stripeCheck ?
          'Stripe sandbox readiness failed. Check staging test key and AU/USD account settings.' :
          'Database readiness check failed. Check staging database and CA settings.' });
      } finally {
        billingHealthActive = false;
      }
    }
    if (pathname === '/api/staging-billing-supplier-acceptance') {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
      if (!options.supplierAcceptance) return send(404, { ok: false, error: 'Not found.' });
      if (supplierTrialActive) return send(429, { ok: false, error: 'Supplier acceptance in progress.' });
      supplierTrialActive = true;
      try {
        let input;
        try {
          req.setTimeout(5000, () => req.destroy());
          input = JSON.parse(await readBody(req, 16384));
        } catch (error) {
          return send(error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'Invalid bounded supplier acceptance input.' });
        } finally { req.setTimeout(0); }
        return send(200, { ok: true, acceptance: await options.supplierAcceptance(input) });
      } catch (error) {
        console.error('[supplier-acceptance] stopped; inspect durable status before retrying. Details withheld.');
        return send(error.status || 503, { ok: false, error: error.publicCode || 'Supplier acceptance held for operator review; do not retry requests.' });
      } finally { supplierTrialActive = false; }
    }
    if (pathname === '/api/staging-billing-supplier-trial') {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
      if (!options.supplierTrial) return send(404, { ok: false, error: 'Not found.' });
      if (supplierTrialActive) return send(429, { ok: false, error: 'Supplier trial in progress.' });
      supplierTrialActive = true;
      try {
        let input;
        try {
          req.setTimeout(5000, () => req.destroy());
          input = JSON.parse(await readBody(req, 128));
        } catch (error) {
          return send(error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'Invalid bounded supplier confirmation.' });
        } finally {
          req.setTimeout(0);
        }
        if (!input || !['start', 'status'].includes(input.action) ||
            input.confirmation !== 'four-http-requests-no-retries-v1' || Object.keys(input).length !== 2) {
          return send(400, { ok: false, error: 'Explicit four-request supplier confirmation required.' });
        }
        return send(200, { ok: true, trial: await options.supplierTrial(input) });
      } catch (error) {
        console.error('[staging-supplier-trial] failed; no automatic retries, details withheld.');
        return send(error.status || 503, { ok: false, error: error.publicCode || 'Supplier trial failed. Inspect saved status; do not retry.' });
      } finally {
        supplierTrialActive = false;
      }
    }
    if (pathname === '/api/staging-billing-stripe-setup') {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
      if (!options.stripeSetup) return send(404, { ok: false, error: 'Not found.' });
      if (stripeSetupActive || Date.now() < stripeSetupNext) {
        return send(429, { ok: false, error: 'Sandbox setup rate limited.' }, { 'Retry-After': '10' });
      }
      stripeSetupActive = true;
      try {
        let input;
        try {
          req.setTimeout(5000, () => req.destroy());
          input = JSON.parse(await readBody(req, 256));
        } catch (error) {
          return send(error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'Invalid bounded setup confirmation.' });
        } finally {
          req.setTimeout(0);
        }
        const payment = input?.confirmation === 'stripe-test-payments-v1' &&
          ['pay', 'payment-status', 'repair-rejected'].includes(input.action) &&
          ['success', 'decline', 'authentication', 'unknown'].includes(input.scenario) && Object.keys(input).length === 4;
        const setup = input?.confirmation === 'stripe-test-setup-only-v1' &&
          ['start', 'status'].includes(input.action) && Object.keys(input).length === 3;
        const recovery = input?.confirmation === 'stripe-test-recovery-one-checkout-v1' &&
          ['recovery-start','recovery-status','recovery-resume'].includes(input.action) && Object.keys(input).length === 3;
        const replacement = input?.confirmation === 'stripe-test-replacement-one-setup-v1' &&
          ['replacement-start','replacement-status','replacement-resume'].includes(input.action) && Object.keys(input).length === 3;
        if ((!payment && !setup && !recovery && !replacement) ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.guestId || '') ||
            !input) {
          return send(400, { ok: false, error: 'Explicit sandbox setup confirmation and fixture UUID required.' });
        }
        stripeSetupNext = Date.now() + 10000;
        return send(200, { ok: true, setup: await options.stripeSetup(input) });
      } catch (error) {
        console.error('[staging-billing-stripe-setup] sandbox setup failed; details withheld.');
        return send(error.status || 503, { ok: false, error: error.publicCode || 'Sandbox setup failed; operator review required before retry.',
          ...(error.safeDiagnostic ? { diagnostic: error.safeDiagnostic } : {}) });
      } finally {
        stripeSetupActive = false;
      }
    }
    if (['/api/staging-billing-accounting', '/api/staging-billing-recovery'].includes(pathname)) {
      const recoveryCheck = pathname === '/api/staging-billing-recovery';
      const check = recoveryCheck ? options.billingRecovery : options.billingAccounting;
      if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
      if (!check) return send(404, { ok: false, error: 'Not found.' });
      if (billingAccountingActive || Date.now() < billingAccountingNext) {
        return send(429, { ok: false, error: 'Accounting check rate limited.' }, { 'Retry-After': '300' });
      }
      billingAccountingActive = true;
      try {
        let input;
        try {
          req.setTimeout(5000, () => req.destroy());
          input = JSON.parse(await readBody(req, 256));
        } catch (error) {
          const tooLarge = error.code === 'BODY_TOO_LARGE';
          return send(tooLarge ? 413 : 400, { ok: false, error: 'Invalid bounded accounting confirmation.' });
        } finally {
          req.setTimeout(0);
        }
        if (!input || input.confirmation !== (recoveryCheck ? 'migrate-and-uuid-owned-recovery-fixtures-v1' : 'uuid-owned-accounting-fixtures-v1') ||
            Object.keys(input).length !== 1) {
          return send(400, { ok: false, error: 'Explicit accounting fixture confirmation required.' });
        }
        billingAccountingNext = Date.now() + 300000;
        return send(200, { ok: true, [recoveryCheck ? 'recovery' : 'accounting']: await check() });
      } catch (error) {
        console.error(`[staging-billing-${recoveryCheck ? 'recovery' : 'accounting'}] verification or fixture cleanup failed; details withheld.`);
        return send(503, { ok: false, error: recoveryCheck
          ? 'Recovery migration/verification failed. Check disabled gates, database, CA and fixture cleanup.'
          : 'Accounting verification failed. Check disabled gates, empty guest ledger, database and CA settings.',
          ...(recoveryCheck && error.safeDiagnostic ? { diagnostic: error.safeDiagnostic } : {}) });
      } finally {
        billingAccountingActive = false;
      }
    }
    if (req.method !== 'POST') return send(405, { ok: false, error: 'POST required.' }, { Allow: 'POST' });
    if (Date.now() - windowStarted >= 3600000) {
      used = 0;
      windowStarted = Date.now();
    }
    if (active >= 2 || used >= hourlyLimit) {
      const retryAfter = used >= hourlyLimit ? Math.ceil((3600000 - (Date.now() - windowStarted)) / 1000) : 16;
      return send(429, { ok: false, error: 'Staging probe limit reached.' }, { 'Retry-After': String(retryAfter) });
    }
    active++;
    used++;
    let probe;
    let campaignProbe;
    const cancel = () => { if (!res.writableEnded && probe) probe.cancel(); };
    res.once('close', cancel);
    try {
      let body;
      try {
        req.setTimeout(5000, () => req.destroy());
        body = JSON.parse(await readBody(req, 2048));
      } catch (error) {
        const tooLarge = error.code === 'BODY_TOO_LARGE';
        return send(tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'Request body is too large.' : 'Invalid JSON body.' });
      } finally {
        req.setTimeout(0);
      }
      if (body && Object.hasOwn(body, 'sshMatch')) {
        const request = body.sshMatch;
        if (Object.keys(body).length !== 1 || !request || typeof request !== 'object' ||
            Array.isArray(request) || Object.keys(request).sort().join(',') !== 'left,right' ||
            !keyUrl(request.left) || !keyUrl(request.right) ||
            keyUrl(request.left).toLowerCase() === keyUrl(request.right).toLowerCase()) {
          return send(400, { ok: false, error: 'Invalid public SSH key comparison.' });
        }
        const controller = new AbortController();
        probe = { cancel: () => controller.abort() };
        const comparison = await comparePublicKeys({ ...request, signal: controller.signal });
        return send(200, { ok: true, sshMatch: { ...comparison,
          note: 'Matching public SSH keys are a key-control clue, not proof of control or person identity.' } });
      }
      if (body && Object.hasOwn(body, 'guardedCampaign')) {
        if (!options.censusCampaign) return send(404, { ok: false, error: 'Guarded campaign is disabled.' });
        if (Object.keys(body).length !== 1) return send(400, { ok: false, error: 'Conflicting campaign fields.' });
        try {
          return send(200, { ok: true, runtimeFingerprint,
            guardedCampaign: options.censusCampaign.command(body.guardedCampaign) });
        } catch (error) {
          console.error(`[guarded-campaign] command held (${error.code || 'Error'})`);
          return send(error.status || 503, { ok: false, error: error.code || 'staging_campaign_unavailable' });
        }
      }
      if (body && Object.hasOwn(body, 'controlCampaign')) {
        if (!options.controlCampaign) return send(404, { ok: false, error: 'Guarded controls are disabled.' });
        if (Object.keys(body).length !== 1) return send(400, { ok: false, error: 'Conflicting campaign fields.' });
        try {
          return send(200, { ok: true, runtimeFingerprint,
            guardedControls: options.controlCampaign.command(body.controlCampaign) });
        } catch (error) {
          console.error(`[guarded-controls] command held (${error.code || 'Error'})`);
          return send(error.status || 503, { ok: false, error: error.code || 'staging_campaign_unavailable' });
        }
      }
      if (body && Object.hasOwn(body, 'census')) {
        if (body.guardedCensus !== undefined || body.guardedControls !== undefined ||
            body.captureControlMarkers !== undefined || body.controlIdentityEvidence !== undefined) {
          return send(400, { ok: false, error: 'Conflicting census modes.' });
        }
        const request = parseCensus(body.census, domains, isValidUsername);
        if (!request) return send(400, { ok: false, error: 'Invalid census request.' });
        const observation = await observe({ ...request, timeoutMs: Math.min(deadlineMs, 15000) });
        return send(200, { ok: true, runtimeFingerprint, census: { url: request.url, variant: request.variant, observation } });
      }
      const isControl = body?.guardedControls === true;
      if (body && Object.hasOwn(body, 'guardedControls') && (!isControl ||
          Object.keys(body).some(key => ![
            'site', 'username', 'guardedControls', 'instanceId', 'campaignId',
            'captureControlMarkers', 'controlIdentityEvidence',
          ].includes(key)))) {
        return send(400, { ok: false, error: 'Invalid guarded control request.' });
      }
      const catalogSite = body && (isControl ? options.controlSites || sites : sites)
        .find(candidate => candidate.name === body.site &&
          (isControl ? isGuardedControlSource(candidate) : !candidate.defunct && !candidate.undetectable));
      const baseSite = catalogSite && applyVariant(isControl ? { ...catalogSite, undetectable: false } : catalogSite, body.variant);
      const site = baseSite && (isControl && body.controlIdentityEvidence !== undefined
        ? typeof body.username === 'string'
          ? applyControlIdentityEvidence(baseSite, body.username, body.controlIdentityEvidence)
          : null
        : baseSite);
      if (!site || typeof body.username !== 'string' || !isValidUsername(body.username) ||
          (body.captureLabBody !== undefined && typeof body.captureLabBody !== 'boolean') ||
          (body.captureRichClues !== undefined && typeof body.captureRichClues !== 'boolean') ||
          (body.captureControlMarkers !== undefined && typeof body.captureControlMarkers !== 'boolean') ||
          (body.captureControlMarkers !== undefined && !isControl) ||
          (body.controlIdentityEvidence !== undefined && !isControl) ||
          (body.guardedCensus !== undefined && typeof body.guardedCensus !== 'boolean')) {
        return send(400, { ok: false, error: 'Invalid automatic source, variant or username.' });
      }
      if (body.guardedCensus === true &&
          (!options.censusCampaign || site.engineId || site.credential || site.requiresAuth ||
           body.captureLabBody === true || body.captureRichClues === true || body.captureControlMarkers === true ||
           body.controlIdentityEvidence !== undefined || body.variant !== undefined)) {
        return send(400, { ok: false, error: 'Source is not eligible for guarded census.' });
      }
      if (isControl && (!options.controlCampaign || site.engineId || site.credential || site.requiresAuth ||
          (body.captureControlMarkers === true && !isVerificationCandidate(site.name)))) {
        return send(400, { ok: false, error: 'Source is not eligible for guarded controls.' });
      }
      if (body.captureRichClues === true &&
          (body.variant !== undefined || isControl || !['GitHub', 'Keybase'].includes(site.name))) {
        return send(400, { ok: false, error: 'Rich clue capture is unavailable for this source or mode.' });
      }
      if (res.destroyed) return;
      const startedProbe = performance.now();
      if (body.guardedCensus === true) {
        campaignProbe = options.censusCampaign.beginProbe(site, body.username, body);
      } else if (isControl) {
        campaignProbe = options.controlCampaign.beginProbe(site, body.username, body);
      }
      const probeOptions = campaignProbe ? {
        requestGuard: isControl ? publicControlGuard(campaignProbe.requestGuard) : campaignProbe.requestGuard,
        ...(isControl && body.captureControlMarkers === true ? { captureLabBody: true } : {}),
      }
        : body.captureLabBody === true || body.captureRichClues === true ? { captureLabBody: true } : undefined;
      probe = probeWithDeadline(site, body.username, deadlineMs, probeOptions);
      const result = await probe.promise;
      const probeDurationMs = performance.now() - startedProbe;
      let labBody;
      let captureWaitMs;
      let controlMarkers;
      let richClues = [];
      if (body.captureRichClues === true) {
        const captured = result.status === 'found' ? await probe.labBody : null;
        richClues = site.name === 'GitHub'
          ? await githubSocialClues({ result, site, username: body.username, capture: captured,
            signal: probe.controller?.signal })
          : keybaseClues({ result, site, username: body.username, capture: captured });
      }
      if (body.captureLabBody === true) {
        const startedWaiting = performance.now();
        const captured = await probe.labBody;
        captureWaitMs = performance.now() - startedWaiting;
        labBody = captured ? { ...captured, body: captured.body.toString('base64') } : null;
      }
      if (isControl && body.captureControlMarkers === true) {
        const captured = result.status === 'found' ? await probe.labBody : null;
        controlMarkers = extractControlMarkerEvidence(captured, body.username);
      }
      const normalized = options.normalizeResult(result, { catalogueHash: runtimeFingerprint?.catalogueHash,
        metadataHintsHash: runtimeFingerprint?.metadataHintsSha256, sourceId: site.sourceId, handle: body.username });
      const reason = captureEmptyReason(normalized);
      const { captureEmptyReason: previousReason, ...cleanResult } = normalized;
      const finalResult = withArchiveTrace(reason ? { ...cleanResult, captureEmptyReason: reason } : cleanResult);
      send(200, { ok: true, runtimeFingerprint, variant: body.variant || 'catalog',
        result: richClues.length ? { ...finalResult, clues: [...(finalResult.clues || []), ...richClues] } : finalResult,
        ...(campaignProbe ? isControl ? { guardedControls: options.controlCampaign.status(body) }
          : { guardedCampaign: options.censusCampaign.status(body) } : {}),
        ...(controlMarkers ? { controlMarkerEvidence: controlMarkers } : {}),
        ...(body.captureLabBody === true ? { labBody, probeDurationMs, captureWaitMs } : {}) });
    } catch (error) {
      console.error(`[staging-probe] execution failed (${error.code || error.name || 'Error'})`);
      send(error.status || 500, { ok: false, error: 'Staging probe execution failed.' });
    } finally {
      if (res.destroyed && probe) probe.cancel();
      if (campaignProbe) campaignProbe.finish();
      res.removeListener('close', cancel);
      active--;
    }
  };
}

module.exports = { applyVariant, createStagingHandler, extractControlMarkerEvidence };
