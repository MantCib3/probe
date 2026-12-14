'use strict';

const crypto = require('node:crypto');
const { loadConfig } = require('../billing/config');
const { createPool } = require('../billing/db');
const { Store, problem } = require('../billing/store');
const { createStripe, startSetup, startRecovery, startPackPurchase, processWebhook, verifyWebhookSignature, UUID } = require('../billing/stripe');
const { targetFor, fetchCaptureHtml, fetchCaptureScreenshot, fetchUrlScreenshot } = require('../billing/zyte');
const { CAPTURE_COST_CREDITS, CAPTURE_HARD_COST_CREDITS, CAPTURE_RESERVE_CREDITS,
  chooseCapturePath, fetchRegular, evaluateCapture, PAID_READ_LIMITS,
  DuplicateGuard, CaptureBudget, validateScreenshot, captureError } = require('../credit-capture');
const { isValidUsername } = require('../validation');
const { SITES } = require('../config');
const { getClientIp } = require('../request');
const { consumeAuxRateLimit, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { acceptanceAllowed, assertAcceptanceEvent } = require('../billing/acceptance');
const { emailTokenHash, TOKEN_TTL_MINUTES } = require('../billing/email-recovery');
const { sendMail, getEmailConfig, notifyByEmail } = require('../mail');
const { isSuppressed, isSuppressedUrl } = require('../suppression');

const COOKIE = '__Host-probe_paid';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function csrfFor(token) { return hash(`probe-paid-csrf-v1:${token}`); }
function recoveryHash(code) { return hash(`probe-paid-recovery-v1:${code}`); }
// Conservative syntax check; normalise trim + lowercase domain only.
function normaliseEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim();
  if (!email || email.length > 254 || /[\s\u0000-\u001f\u007f]/.test(email)) return null;
  const parts = email.split('@');
  if (parts.length !== 2) return null;
  const [local, domainRaw] = parts;
  const domain = domainRaw.toLowerCase();
  if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.') ||
      local.includes('..') || !/^[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+$/.test(local)) return null;
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  return `${local}@${domain}`;
}
async function readJsonBody(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw problem('json_required', 415);
  let body;
  try { body = JSON.parse((await readRaw(req)).toString('utf8')); }
  catch (error) { if (error.publicCode) throw error; throw problem('invalid_json', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid_json', 400);
  return body;
}
function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`);
}
function cookieToken(req) {
  const matches = String(req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${COOKIE}=`));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
function checkOrigin(req, config, required = true) {
  const origin = req.headers.origin;
  if ((required && origin !== config.origin) || (origin && origin !== config.origin) ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    throw problem('same_origin_required', 403);
  }
}
function checkCsrf(req, guest) {
  const supplied = req.headers['x-probe-csrf'];
  if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) ||
      !crypto.timingSafeEqual(Buffer.from(hash(supplied)), Buffer.from(guest.csrf_hash))) {
    throw problem('csrf_required', 403);
  }
}
function readRaw(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => done(problem('body_timeout', 408)), 10000);
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) return done(problem('body_too_large', 413));
      parts.push(Buffer.from(chunk));
    });
    req.on('end', () => done(null, Buffer.concat(parts)));
    req.on('aborted', () => done(problem('body_aborted', 400)));
    req.on('error', () => done(problem('body_read_failed', 400)));
  });
}
function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer' });
  res.end(JSON.stringify(value));
}
function publicConfig(config, emailRecoveryAvailable = false) {
  const { enabled, reason, consentVersion, consentText, termsHash, rates, creditMicros, thresholdMicros, minimumCents } = config;
  const prepaid = config.prepaid || { enabled: false };
  return { enabled, sandbox: true, reason, consentVersion, consentText, termsHash, rates,
    creditMicros, thresholdMicros, minimumCents, currency: 'usd', billability: 'authoritative-reconciliation',
    prepaid: { enabled: prepaid.enabled, consentVersion: prepaid.consentVersion,
      consentText: prepaid.consentText, packPriceCents: prepaid.packPriceCents,
      capCents: prepaid.capCents, creditsPerPack: prepaid.creditsPerPack || null,
      captureCostCredits: CAPTURE_COST_CREDITS, captureHardCostCredits: CAPTURE_HARD_COST_CREDITS,
      emailRecoveryAvailable } };
}
function createBillingHandler(options = {}) {
  const env = options.env || process.env;
  const sites = options.sites || SITES;
  const config = options.config || loadConfig(env, sites);
  const verifyToken = options.verifyToken || verifyTurnstile;
  // Injectable for tests; no live Resend calls in CI.
  const mailer = options.sendMail || (message => sendMail(message, env));
  const mailConfigured = Boolean(options.sendMail) || getEmailConfig(env).senderConfigured;
  // Operator alerts (first park, refund failure, shortfall) need a
  // fixed operator recipient as well as a sender. Pack purchase
  // refuses to start unless that mail path is configured, so money
  // is never taken without a way to alert the operator.
  const operatorNotify = typeof options.notifyOperator === 'function' ? options.notifyOperator
    : getEmailConfig(env).configured
      ? (subject, text) => notifyByEmail(subject, text, '', env)
      : options.sendMail && env.RESEND_TO
        ? (subject, text) => mailer({ to: env.RESEND_TO, subject: `[PROBE] ${subject}`, text })
        : null;
  const operatorMailConfigured = Boolean(operatorNotify);
  let store = options.store;
  let stripe = options.stripe;
  const duplicateGuard = options.duplicateGuard || new DuplicateGuard(
    env.PROBE_CAPTURE_SECRET || env.STRIPE_WEBHOOK_SECRET || 'probe-capture-disabled',
    undefined,
    (config.prepaid?.capture?.duplicateFailureCooldownSeconds ?? 60) * 1000);
  // Durable budget/cap checks live in the store; this in-memory
  // budget covers wiring without them (tests).
  const captureBudget = options.captureBudget || new CaptureBudget(config.prepaid?.capture);
  let acceptancePool;
  // Neither pool nor SDK makes any startup network requests. Lazy creation also preserves secretless/free startup.
  function dependencies() {
    if (!store) store = new Store(createPool(env));
    if (!stripe) stripe = createStripe(env);
    return { store, stripe };
  }
  return async (pathname, req, res) => {
    try {
      if (!config.staging) return send(res, 404, { error: 'not_found' });
      if (pathname === '/api/paid/config' && req.method === 'GET') return send(res, 200, publicConfig(config, Boolean(config.prepaid?.enabled) && mailConfigured));
      const prepaid = config.prepaid || { enabled: false };
      const acceptanceWebhook = pathname === '/api/paid/webhook' && !config.enabled && acceptanceAllowed(env);
      // POST /api/paid/webhook is exempt from the paid-disabled 503:
      // money already taken must reach grant/park-and-refund or
      // revoke even when prepaid is disabled at webhook time.
      // Signature verification below is mandatory and happens before
      // any store/Stripe dependency is touched.
      const webhookPost = pathname === '/api/paid/webhook' && req.method === 'POST';
      if (!config.enabled && !prepaid.enabled && !acceptanceWebhook && !webhookPost) {
        return send(res, 503, { error: 'paid_disabled', reason: config.reason });
      }
      if (pathname === '/api/paid/webhook') {
        if (req.method !== 'POST') return send(res, 405, { error: 'post_required' });
        if (typeof req.headers['stripe-signature'] !== 'string') throw problem('signature_required', 400);
        const raw = await readRaw(req, 256 * 1024);
        const event = verifyWebhookSignature(raw, req.headers['stripe-signature'],
          env.STRIPE_WEBHOOK_SECRET);
        const { store: activeStore, stripe: activeStripe } = dependencies();
        const packEvent = UUID.test(event.data?.object?.metadata?.probe_pack || '') ||
          ['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed',
            'refund.failed', 'charge.refund.updated'].includes(event.type);
        if (acceptanceWebhook && !packEvent) {
          if (!acceptancePool) acceptancePool = options.acceptancePool || createPool(env);
          await assertAcceptanceEvent(acceptancePool, event);
        }
        await processWebhook(activeStore, activeStripe, event, config.prepaid,
          operatorNotify ? { notify: operatorNotify } : {});
        return send(res, 200, { received: true });
      }
      const known = new Set(['/api/paid/session','/api/paid/status','/api/paid/setup','/api/paid/revoke',
        '/api/paid/cap','/api/paid/jobs','/api/paid/replacement','/api/paid/recovery','/api/paid/resume',
        '/api/paid/recovery-code','/api/paid/restore-session','/api/paid/pack','/api/paid/capture',
        '/api/paid/recovery-email','/api/paid/recovery-email/request',
        '/api/paid/recovery-email/redeem','/api/paid/recovery-email/remove']);
      if (!known.has(pathname)) return send(res, 404, { error: 'not_found' });
      const get = pathname === '/api/paid/status';
      if (req.method !== (get ? 'GET' : 'POST')) return send(res, 405, { error: get ? 'get_required' : 'post_required' });
      checkOrigin(req, config.enabled ? config : { origin: prepaid.origin }, !get);
      if (!consumeAuxRateLimit(getClientIp(req))) throw problem('rate_limit', 429);
      const { store: activeStore, stripe: activeStripe } = dependencies();
      const token = cookieToken(req);
      let guest = token ? await activeStore.authenticate(hash(token)) : null;
      if (guest && guest.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
      if (pathname === '/api/paid/recovery-email/request' ||
          pathname === '/api/paid/recovery-email/redeem') {
        if (!prepaid.enabled) throw problem('prepaid_disabled', 503);
        const origin = prepaid.origin || config.origin;
        const body = await readJsonBody(req);
        if (typeof body.cfToken !== 'string' || body.cfToken.length > 2048 ||
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid)) {
          throw problem('security_check_failed', 403);
        }
        if (pathname === '/api/paid/recovery-email/request') {
          if (guest) throw problem('existing_session_present', 409);
          if (Object.keys(body).length !== 2 || typeof body.email !== 'string') {
            throw problem('invalid_recovery_request', 400);
          }
          // Enumeration-safe: identical response whether the email is
          // unknown, unverified, rate-limited or valid. Mail is sent
          // only for a verified email. No balance details in mail.
          const email = normaliseEmail(body.email);
          if (email) {
            const token = crypto.randomBytes(32).toString('base64url');
            const result = await activeStore.requestRecoveryEmail(email,
              hash(`probe-paid-email-ip-v1:${getClientIp(req)}`), emailTokenHash(token));
            if (result.outcome === 'send') {
              try {
                await mailer({ to: result.email,
                  subject: 'Restore access to your PROBE balance',
                  text: `Use this single-use link within ${TOKEN_TTL_MINUTES} minutes to restore access to your PROBE balance:\n\n${origin}/recover#token=${token}\n\nAnyone with this link can restore your balance; treat it like your recovery code. If you did not request this, ignore this email.` });
              } catch (_) {
                console.error('[billing:email-recovery] ALERT_EMAIL_FAILED recovery mail send failed');
              }
            }
          }
          return send(res, 200, { ok: true });
        }
        // Redeem: purpose-bound, single-use, 30-minute tokens.
        if (Object.keys(body).length !== 2 || typeof body.token !== 'string' ||
            !/^[A-Za-z0-9_-]{43}$/.test(body.token)) throw problem('invalid_email_token', 401);
        const peek = await activeStore.peekEmailToken(emailTokenHash(body.token));
        if (!peek) throw problem('invalid_email_token', 401);
        if (peek.purpose === 'verify') {
          // Verification completes only from an authenticated session;
          // the inbox alone must not mint a session.
          if (!guest) throw problem('session_required_for_verification', 409);
          checkCsrf(req, guest);
          const verified = await activeStore.redeemVerifyToken(guest.id, emailTokenHash(body.token));
          return send(res, 200, { ok: true, verified: true, maskedEmail: verified.maskedEmail });
        }
        if (guest) throw problem('existing_session_present', 409);
        const fresh = crypto.randomBytes(32).toString('base64url');
        await activeStore.redeemRecoverToken(emailTokenHash(body.token), hash(fresh), hash(csrfFor(fresh)));
        setSessionCookie(res, fresh);
        return send(res, 200, { csrf: csrfFor(fresh), restored: true, authorized: false });
      }
      if (pathname === '/api/paid/restore-session') {
        if (guest) throw problem('existing_session_present', 409);
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw problem('json_required', 415);
        let body;
        try { body = JSON.parse((await readRaw(req)).toString('utf8')); }
        catch (error) { if (error.publicCode) throw error; throw problem('invalid_json', 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.restore !== true ||
            typeof body.recoveryCode !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.recoveryCode) ||
            Object.keys(body).length !== 3) throw problem('invalid_recovery_request', 400);
        if (typeof body.cfToken !== 'string' || body.cfToken.length > 2048 ||
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid)) {
          throw problem('security_check_failed', 403);
        }
        const fresh = crypto.randomBytes(32).toString('base64url');
        await activeStore.restoreSession(recoveryHash(body.recoveryCode), hash(fresh), hash(csrfFor(fresh)));
        setSessionCookie(res, fresh);
        return send(res, 200, { csrf: csrfFor(fresh), restored: true, authorized: false });
      }
      if (pathname === '/api/paid/session') {
        if (guest) return send(res, 200, { csrf: csrfFor(token) });
        // Never silently replace a supplied but expired/forged money-bearing session.
        if (req.headers.cookie?.includes(`${COOKIE}=`)) throw problem('session_invalid', 401);
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw problem('json_required', 415);
        let body;
        try { body = JSON.parse((await readRaw(req)).toString('utf8')); }
        catch (error) { if (error.publicCode) throw error; throw problem('invalid_json', 400); }
        if (!body || typeof body.cfToken !== 'string' || body.cfToken.length > 2048 ||
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid)) throw problem('security_check_failed', 403);
        const fresh = crypto.randomBytes(32).toString('base64url');
        const recoveryCode = crypto.randomBytes(32).toString('base64url');
        await activeStore.createGuest(hash(fresh), hash(csrfFor(fresh)), recoveryHash(recoveryCode));
        setSessionCookie(res, fresh);
        return send(res, 201, { csrf: csrfFor(fresh), recoveryCode });
      }
      if (!guest) throw problem('session_required', 401);
      if (get) {
        const status = await activeStore.status(guest.id);
        const credits = prepaid.enabled ? await activeStore.creditStatus(guest.id) : null;
        return send(res, 200, { ...status, credits, csrf: csrfFor(token), config: publicConfig(config, prepaid.enabled && mailConfigured) });
      }
      checkCsrf(req, guest);
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw problem('json_required', 415);
      let body;
      try { body = JSON.parse((await readRaw(req)).toString('utf8')); }
      catch (error) { if (error.publicCode) throw error; throw problem('invalid_json', 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('invalid_json', 400);
      if (pathname === '/api/paid/recovery-code') {
        if (body.replaceRecoveryCode !== true || Object.keys(body).length !== 1) {
          throw problem('explicit_recovery_code_replacement_required', 400);
        }
        const recoveryCode = crypto.randomBytes(32).toString('base64url');
        await activeStore.setRecoveryCode(guest.id, hash(token), recoveryHash(recoveryCode));
        return send(res, 200, { recoveryCode });
      }
      if (pathname === '/api/paid/recovery-email' ||
          pathname === '/api/paid/recovery-email/remove') {
        if (!prepaid.enabled) throw problem('prepaid_disabled', 503);
        const origin = prepaid.origin || config.origin;
        if (pathname === '/api/paid/recovery-email/remove') {
          if (body.removeRecoveryEmail !== true || Object.keys(body).length !== 1) {
            throw problem('explicit_recovery_email_removal_required', 400);
          }
          const { previousEmail } = await activeStore.removeRecoveryEmail(guest.id);
          if (previousEmail && mailConfigured) {
            try {
              await mailer({ to: previousEmail,
                subject: 'Your PROBE recovery email was removed',
                text: 'The recovery email for your PROBE balance was removed. If this was not you, sign in with your recovery code and review your balance access.' });
            } catch (_) {
              console.error('[billing:email-recovery] ALERT_EMAIL_FAILED removal notice send failed');
            }
          }
          return send(res, 200, { ok: true });
        }
        if (body.consent !== true || Object.keys(body).length !== 2) {
          throw problem('explicit_recovery_email_consent_required', 403);
        }
        const email = normaliseEmail(body.email);
        if (!email) throw problem('invalid_email', 400);
        // Fail closed visibly: never let a user believe they are
        // protected when no mail can be sent.
        if (!mailConfigured) throw problem('email_recovery_unavailable', 503);
        const token = crypto.randomBytes(32).toString('base64url');
        const result = await activeStore.attachRecoveryEmail(guest.id, email, emailTokenHash(token));
        if (result.outcome === 'send') {
          try {
            await mailer({ to: email,
              subject: 'Confirm your PROBE recovery email',
              text: `Confirm this email for restoring access to your PROBE balance. Sign in to PROBE first, then open this single-use link within ${TOKEN_TTL_MINUTES} minutes:\n\n${origin}/recover#token=${token}\n\nWe store your email only to restore access to your balance. If you did not request this, ignore this email.` });
          } catch (_) {
            console.error('[billing:email-recovery] ALERT_EMAIL_FAILED verify mail send failed');
          }
          if (result.previousEmail) {
            try {
              await mailer({ to: result.previousEmail,
                subject: 'Your PROBE recovery email was changed',
                text: 'The recovery email for your PROBE balance was changed. If this was not you, sign in with your recovery code and review your balance access.' });
            } catch (_) {
              console.error('[billing:email-recovery] ALERT_EMAIL_FAILED change notice send failed');
            }
          }
        }
        // Enumeration-safe: conflict, rate limit, already verified and
        // sent are indistinguishable.
        return send(res, 200, { ok: true, verificationRequired: true });
      }
      if (['/api/paid/setup','/api/paid/replacement','/api/paid/recovery','/api/paid/resume'].includes(pathname)) {
        if (body.consent !== true || body.consentVersion !== config.consentVersion ||
            body.termsHash !== config.termsHash) throw problem('explicit_current_consent_required', 403);
        if (pathname === '/api/paid/resume') {
          await activeStore.resume(guest.id, config);
          return send(res, 200, { state: 'active' });
        }
        if (pathname === '/api/paid/recovery' && body.settleDebt !== true) throw problem('explicit_debt_settlement_required', 403);
        const url = pathname === '/api/paid/recovery'
          ? await startRecovery(activeStore, activeStripe, guest.id, config)
          : await startSetup(activeStore, activeStripe, guest.id, config, pathname === '/api/paid/replacement');
        return send(res, 200, { url, authorized: false });
      }
      if (pathname === '/api/paid/revoke') {
        await activeStore.revoke(guest.id);
        return send(res, 200, { state: 'revoked', newSpending: false });
      }
      if (pathname === '/api/paid/cap') {
        await activeStore.cap(guest.id, body.capMicros);
        return send(res, 200, { capMicros: body.capMicros });
      }
      if (pathname === '/api/paid/pack') {
        if (!prepaid.enabled) throw problem('prepaid_disabled', 503);
        if (!operatorMailConfigured) throw problem('operator_alerts_unavailable', 503);
        if (body.consent !== true || body.consentVersion !== prepaid.consentVersion) {
          throw problem('explicit_prepaid_consent_required', 403);
        }
        const url = await startPackPurchase(activeStore, activeStripe, guest.id, prepaid,
          hash(`probe-paid-pack-ip-v1:${getClientIp(req)}`));
        return send(res, 200, { url, creditsPerPack: prepaid.creditsPerPack,
          packPriceCents: prepaid.packPriceCents });
      }
      if (pathname === '/api/paid/capture') {
        if (!prepaid.enabled) throw problem('prepaid_disabled', 503);
        if (!UUID.test(body.requestKey || '') || !['metadata', 'screenshot'].includes(body.action) ||
            (body.readLimit !== undefined && !(body.readLimit in PAID_READ_LIMITS))) {
          throw problem('invalid_capture_request', 400);
        }
        const readLimit = body.readLimit || 'until-decision';
        const catalogue = typeof body.sourceId === 'string' && typeof body.username === 'string';
        const urlPin = typeof body.url === 'string' && !catalogue;
        if (!catalogue && !urlPin) throw problem('invalid_capture_request', 400);
        let site = null;
        let rate = null;
        let target;
        let fingerprintTarget;
        let domain = 'unknown';
        if (catalogue) {
          site = sites.find(s => s.sourceId === body.sourceId && !s.defunct);
          if (!site || !isValidUsername(body.username)) throw problem('invalid_capture_request', 400);
          if (isSuppressed(body.username, site.sourceId)) throw problem('suppressed', 403);
          // Prepaid capture rates are loaded with the prepaid config;
          // postpaid rates are only a fallback when both are enabled.
          const rates = new Map([...(config.rates || []), ...(prepaid.rates || [])]
            .map(r => [r.sourceId, r]));
          rate = rates.get(body.sourceId) || null;
          // An undetectable source with no rate-card entry has no
          // reliable capture path; refuse before reserving rather
          // than refunding a billed or misleading attempt.
          if (site.undetectable && !rate) {
            throw problem('capture_undetectable_unsupported', 400);
          }
          if (body.action === 'screenshot' && !rate) {
            throw captureError('capture_screenshot_unsupported_source', 400);
          }
          target = String(site.url || '').replaceAll('{}', encodeURIComponent(body.username));
          fingerprintTarget = `catalogue:${body.sourceId}:${body.username.toLowerCase()}`;
          try { domain = new URL(target).hostname; } catch (_) { /* validated below */ }
        } else {
          let parsed;
          try { parsed = new URL(body.url); } catch (_) { throw problem('invalid_capture_request', 400); }
          target = parsed.href;
          domain = parsed.hostname;
          fingerprintTarget = `url:${target}`;
          // URL pins carry no username field; the suppression hook
          // derives candidates from the URL (policy owned elsewhere).
          const suppressed = options.isSuppressedUrl
            ? options.isSuppressedUrl(target, sites)
            : isSuppressedUrl(target, sites);
          if (suppressed) throw problem('suppressed', 403);
        }
        const path = body.action === 'screenshot' ? 'zyte' : chooseCapturePath(site, rate);
        const costClass = body.action === 'screenshot' ? 'screenshot'
          : path === 'zyte' ? 'hard' : 'regular';
        const chargeCredits = path === 'zyte' ? CAPTURE_HARD_COST_CREDITS : CAPTURE_COST_CREDITS;
        const guard = duplicateGuard.claim(guest.id, body.action, fingerprintTarget);
        if (!guard) throw problem('duplicate_capture', 409);
        const abort = new AbortController();
        let clientDisconnected = false;
        res.on('close', () => {
          if (!res.writableEnded) {
            clientDisconnected = true;
            abort.abort();
          }
        });
        let reserved = false;
        let billed = false;
        let fetchStarted = false;
        let delivered = false;
        let settled = false;
        try {
          await activeStore.reserveCredit(guest.id, body.requestKey,
            CAPTURE_RESERVE_CREDITS, prepaid, { costClass });
          reserved = true;
          if (path === 'zyte') {
            // Enforce the refunded-but-billed budget and the daily
            // Zyte caps before any provider request is made.
            if (typeof activeStore.markCaptureBilled === 'function') {
              await activeStore.markCaptureBilled(guest.id, body.requestKey, prepaid);
            } else {
              captureBudget.recordBilled(guest.id);
            }
            billed = true;
          }
          fetchStarted = true;
          const fetched = body.action === 'screenshot'
            ? await (options.captureScreenshotFetch || (async () => {
                if (catalogue) {
                  return fetchCaptureScreenshot(site, body.username, rate, env.ZYTE_API_KEY,
                    options.captureFetchImpl, undefined, PAID_READ_LIMITS[readLimit],
                    { signal: abort.signal });
                }
                return fetchUrlScreenshot(target, env.ZYTE_API_KEY, options.captureFetchImpl,
                  undefined, PAID_READ_LIMITS[readLimit], { signal: abort.signal });
              }))({ signal: abort.signal })
            : path === 'zyte'
              ? await (options.captureZyteFetch || ((s2, u2, r2, opts) =>
                  fetchCaptureHtml(s2, u2, r2, env.ZYTE_API_KEY, options.captureFetchImpl,
                    undefined, PAID_READ_LIMITS[readLimit], opts)))(site, body.username, rate,
                    { signal: abort.signal })
              : await fetchRegular(target, { transport: options.captureTransport, paid: true,
                  limitBytes: PAID_READ_LIMITS[readLimit], signal: abort.signal });
          if (clientDisconnected || abort.signal.aborted) {
            throw captureError('capture_client_disconnected', 499);
          }
          const metadata = evaluateCapture({ ...fetched, site,
            username: catalogue ? body.username : null });
          if (body.action === 'screenshot') validateScreenshot(fetched.screenshot);
          // Durable delivered state before the response is written:
          // from here a write failure parks for reconciliation and
          // is never refunded or freed in the duplicate guard.
          if (typeof activeStore.markCaptureDelivered === 'function') {
            await activeStore.markCaptureDelivered(guest.id, body.requestKey, chargeCredits);
            delivered = true;
          } else {
            if (path !== 'zyte') {
              await activeStore.refundCreditPartial(guest.id, body.requestKey,
                CAPTURE_RESERVE_CREDITS - CAPTURE_COST_CREDITS);
            }
            await activeStore.settleCredit(guest.id, body.requestKey);
            delivered = true;
            settled = true;
          }
          const written = clientDisconnected ? false : await new Promise(resolve => {
            let done = false;
            const finish = ok => { if (!done) { done = true; resolve(ok); } };
            res.on('close', () => finish(res.writableEnded));
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer' });
            res.end(JSON.stringify({ ok: true, metadata, path, readLimit,
              truncated: fetched.truncated === true,
              ...(body.action === 'screenshot'
                ? { screenshot: fetched.screenshot, mimeType: fetched.mimeType || 'image/jpeg' } : {}),
              creditsCharged: chargeCredits }),
            () => finish(true));
          });
          guard.succeed();
          if (!written) {
            if (!settled) {
              try {
                if (typeof activeStore.parkCaptureReconciliation === 'function') {
                  await activeStore.parkCaptureReconciliation(guest.id, body.requestKey);
                } else {
                  console.error('[billing:capture] ALERT capture_reconciliation_parked delivered capture was not written');
                }
              } catch (_) {
                console.error('[billing:capture] ALERT capture_reconciliation_park_failed delivered capture needs operator reconciliation');
              }
            }
            return;
          }
          if (!settled) {
            try {
              if (typeof activeStore.settleCapture === 'function') {
                await activeStore.settleCapture(guest.id, body.requestKey, chargeCredits);
              } else {
                if (path !== 'zyte') {
                  await activeStore.refundCreditPartial(guest.id, body.requestKey,
                    CAPTURE_RESERVE_CREDITS - CAPTURE_COST_CREDITS);
                }
                await activeStore.settleCredit(guest.id, body.requestKey);
              }
            } catch (_) {
              // The capture was delivered; never refund it. Park for
              // reconciliation and alert the operator.
              console.error('[billing:capture] ALERT capture_settle_failed delivered capture needs operator reconciliation');
              try {
                await activeStore.parkCaptureReconciliation?.(guest.id, body.requestKey);
              } catch (_) {
                console.error('[billing:capture] ALERT capture_reconciliation_park_failed delivered capture needs operator reconciliation');
              }
            }
          }
          return;
        } catch (error) {
          if (delivered) {
            guard.succeed();
            console.error('[billing:capture] ALERT capture_delivered_error delivered capture needs operator reconciliation');
            try {
              await activeStore.parkCaptureReconciliation?.(guest.id, body.requestKey);
            } catch (_) { /* alert already logged */ }
            return;
          }
          if (reserved) {
            try {
              await activeStore.refundCredit(guest.id, body.requestKey);
            } catch (_) {
              console.error(`[billing:capture] ALERT capture_refund_failed domain=${domain} cost_class=${costClass} code=${error.publicCode || 'capture_failed'}`);
            }
          }
          if (billed) {
            // Refunded but billed: the provider may count a block
            // page as a successful response. Alert with the domain
            // and cost class only, never the target or username.
            console.error(`[billing:capture] ALERT refunded_but_billed domain=${domain} cost_class=${costClass} code=${error.publicCode || 'capture_failed'}`);
            if (typeof activeStore.markCaptureBilled !== 'function') {
              captureBudget.recordRefundedBilled(guest.id);
            }
          }
          if (fetchStarted) guard.fail();
          else guard.release();
          throw error.publicCode ? error : captureError('capture_failed');
        }
      }
      if (!config.enabled && ['/api/paid/setup','/api/paid/replacement','/api/paid/recovery',
          '/api/paid/resume','/api/paid/cap','/api/paid/jobs'].includes(pathname)) {
        throw problem('paid_disabled', 503);
      }
      if (pathname === '/api/paid/jobs') {
        const rate = config.rates.find(r => r.sourceId === body.sourceId);
        const site = sites.find(s => s.sourceId === body.sourceId && !s.defunct);
        if (!rate || !site || !UUID.test(body.requestKey || '')) throw problem('invalid_paid_job', 400);
        const target = targetFor(site, body.username, rate);
        if (isSuppressed(body.username, site.sourceId)) throw problem('suppressed', 403);
        const id = await activeStore.enqueue(guest.id, body.requestKey, site, body.username, target, rate, config);
        return send(res, 202, { id, reservationMicros: rate.maximumMicros, billable: 'awaiting_authoritative_usage' });
      }
    } catch (error) {
      if (!error.publicCode) console.error('[billing] handler failed; provider/database details withheld.');
      if (!res.writableEnded && !res.destroyed) send(res, error.status || 503, { error: error.publicCode || 'billing_unavailable' });
    }
  };
}
module.exports = { createBillingHandler, cookieToken, csrfFor, recoveryHash, hash, checkOrigin, checkCsrf, readRaw, COOKIE, normaliseEmail };
