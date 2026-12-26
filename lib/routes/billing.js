'use strict';

const crypto = require('node:crypto');
const { safeDatabaseError } = require('../../scripts/billing-check');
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
const { isSuppressedUrl, paidSuppressionBlock, urlSuppressionBlock, currentSuppression } = require('../suppression');

const COOKIE = '__Host-probe_paid';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function csrfFor(token) { return hash(`probe-paid-csrf-v1:${token}`); }
function recoveryHash(code) { return hash(`probe-paid-recovery-v1:${code}`); }
// Conservative syntax check; normalise trim + lowercase the whole
// address (Brief G), so case variants are one identity.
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
  return `${local.toLowerCase()}@${domain}`;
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
  return { enabled, sandbox: config.identity?.sandbox ?? null,
    environment: config.identity?.environment ?? null, reason, consentVersion, consentText, termsHash, rates,
    creditMicros, thresholdMicros, minimumCents, currency: 'usd', billability: 'authoritative-reconciliation',
    prepaid: { enabled: prepaid.enabled, consentVersion: prepaid.consentVersion,
      consentText: prepaid.consentText, packPriceCents: prepaid.packPriceCents,
      capCents: prepaid.capCents, creditsPerPack: prepaid.creditsPerPack || null,
      capMode: prepaid.capMode || null,
      captureCostCredits: CAPTURE_COST_CREDITS, captureHardCostCredits: CAPTURE_HARD_COST_CREDITS,
      emailRecoveryAvailable, admissionRequired: prepaid.allowlistRequired === true,
      admissionEnabled: prepaid.admissionEnabled === true, checkoutEnabled: prepaid.checkoutEnabled === true,
      captureEnabled: prepaid.captureEnabled === true, zyteEnabled: prepaid.zyteEnabled === true } };
}
function inviteHash(code, hashes) {
  const valid = typeof code === 'string' && code.length > 0 && code.length <= 256;
  const digest = crypto.createHash('sha256')
    .update(`probe-paid-beta-invite-v1:${valid ? code : ''}`).digest();
  let matched = false;
  for (const candidate of hashes || []) {
    if (/^[a-f0-9]{64}$/.test(candidate)) {
      matched = crypto.timingSafeEqual(digest, Buffer.from(candidate, 'hex')) || matched;
    }
  }
  if (!valid || !matched) throw problem('invite_required', 403);
  return digest.toString('hex');
}
// PAID-ENABLE-GATE route gating (Brief H): each route belongs to
// exactly one surface and is gated on that surface being enabled
// before origin, rate-limit, session or body handling, so a
// prepaid-only deployment never exposes postpaid handlers (and vice
// versa). Shared session routes serve either surface.
const POSTPAID_ROUTES = new Set(['/api/paid/setup', '/api/paid/replacement',
  '/api/paid/recovery', '/api/paid/resume', '/api/paid/revoke',
  '/api/paid/cap', '/api/paid/jobs']);
const PREPAID_ROUTES = new Set(['/api/paid/pack', '/api/paid/capture',
  '/api/paid/recovery-email', '/api/paid/recovery-email/request',
  '/api/paid/recovery-email/redeem', '/api/paid/recovery-email/remove']);
const SHARED_ROUTES = new Set(['/api/paid/session', '/api/paid/status',
  '/api/paid/recovery-code', '/api/paid/recovery-code/confirm', '/api/paid/restore-session']);
// Webhook events are classified only after signature verification.
// Prepaid events (pack completion/expiry, refund/dispute close-out)
// must never be blocked by the postpaid gate or by prepaid being
// disabled: after a rollback the webhook stays live so a paid pack
// is parked/refunded and refunded credits are removed (Brief E).
// Identifiable postpaid events (setup/recovery/collection metadata)
// are gated on postpaid being enabled, apart from the isolated
// operator acceptance fixture. Anything else is not identifiable as
// PROBE postpaid work and is acknowledged as a no-op by the handler.
function webhookEventClass(event) {
  const object = event?.data?.object || {};
  const metadata = object.metadata || {};
  if (UUID.test(metadata.probe_pack || '') ||
      ['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed',
        'refund.failed', 'charge.refund.updated'].includes(event?.type)) {
    return 'prepaid';
  }
  if (metadata.probe_setup || metadata.probe_recovery || metadata.probe_collection) {
    return 'postpaid';
  }
  return 'other';
}
function createBillingHandler(options = {}) {
  const env = options.env || process.env;
  const sites = options.sites || SITES;
  const config = options.config || loadConfig(env, sites);
  // Paid Turnstile checks always pass requireAction: the token must
  // carry the exact 'paid' action and an allowlisted hostname, so a
  // token minted for a free surface cannot be replayed here.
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
  const suppression = options.suppression || null;
  // Origin for same-origin checks when neither surface is enabled
  // (email removal): fall back to the configured paid origin.
  let envOrigin = null;
  try {
    const parsed = new URL(env.PAID_ORIGIN || '');
    if (parsed.protocol === 'https:' && parsed.origin === env.PAID_ORIGIN) envOrigin = parsed.origin;
  } catch (_) { envOrigin = null; }
  const suppressionChecker = () => suppression || currentSuppression();
  // Mail is queued off the response path (Brief G): attach/request
  // latency must not reveal whether mail was sent. Failures are
  // surfaced to the operator log and the onMailFailure hook, never
  // to the enumeration-safe caller.
  const queueMail = (message, label) => {
    setImmediate(() => {
      Promise.resolve().then(() => mailer(message)).catch(() => {
        console.error(`[billing:email-recovery] ALERT_EMAIL_FAILED ${label} mail send failed`);
        if (options.onMailFailure) {
          try { options.onMailFailure(label); } catch (_) { /* operator hook only */ }
        }
      });
    });
  };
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
    if (!store) store = new Store(createPool(env), { identity: config.identity });
    if (!stripe) stripe = createStripe(env, config.identity);
    return { store, stripe };
  }
  return async (pathname, req, res) => {
    try {
      if (!config.identity) return send(res, 404, { error: 'not_found' });
      if (pathname === '/api/paid/config' && req.method === 'GET') return send(res, 200, publicConfig(config, Boolean(config.prepaid?.enabled) && mailConfigured));
      const prepaid = config.prepaid || { enabled: false };
      const acceptanceWebhook = pathname === '/api/paid/webhook' && !config.enabled && acceptanceAllowed(env);
      // Email removal stays available when prepaid is disabled
      // (Brief G): a user must always be able to delete the stored
      // address. It still needs a valid session and CSRF below.
      const emailRemoval = pathname === '/api/paid/recovery-email/remove';
      if (pathname === '/api/paid/webhook') {
        if (req.method !== 'POST') return send(res, 405, { error: 'post_required' });
        // Unsigned requests get no surface at all; classification
        // below trusts only the verified event.
        if (typeof req.headers['stripe-signature'] !== 'string') {
          return send(res, 503, { error: 'paid_disabled', reason: config.reason });
        }
        const raw = await readRaw(req, 256 * 1024);
        const event = verifyWebhookSignature(raw, req.headers['stripe-signature'],
          env.STRIPE_WEBHOOK_SECRET);
        const { store: activeStore, stripe: activeStripe } = dependencies();
        const eventClass = webhookEventClass(event);
        if (eventClass === 'postpaid' && !config.enabled) {
          if (!acceptanceAllowed(env)) {
            return send(res, 503, { error: 'paid_disabled', reason: config.reason });
          }
          if (!acceptancePool) acceptancePool = options.acceptancePool || createPool(env);
          await assertAcceptanceEvent(acceptancePool, event);
        } else if (eventClass === 'other' && !config.enabled && !prepaid.enabled &&
            acceptanceWebhook) {
          if (!acceptancePool) acceptancePool = options.acceptancePool || createPool(env);
          await assertAcceptanceEvent(acceptancePool, event);
        }
        await processWebhook(activeStore, activeStripe, event, config.prepaid,
          operatorNotify ? { notify: operatorNotify } : {});
        return send(res, 200, { received: true });
      }
      const known = new Set([...POSTPAID_ROUTES, ...PREPAID_ROUTES, ...SHARED_ROUTES]);
      if (!known.has(pathname)) return send(res, 404, { error: 'not_found' });
      const get = pathname === '/api/paid/status';
      if (req.method !== (get ? 'GET' : 'POST')) return send(res, 405, { error: get ? 'get_required' : 'post_required' });
      if (POSTPAID_ROUTES.has(pathname) && !config.enabled) {
        return send(res, 503, { error: 'paid_disabled', reason: config.reason });
      }
      if (PREPAID_ROUTES.has(pathname) && !prepaid.enabled && !emailRemoval) {
        return send(res, 503, { error: 'prepaid_disabled' });
      }
      if (SHARED_ROUTES.has(pathname) && !config.enabled && !prepaid.enabled) {
        return send(res, 503, { error: 'paid_disabled', reason: config.reason });
      }
      checkOrigin(req, config.enabled ? config : { origin: prepaid.origin || config.origin || envOrigin }, !get);
      if (!consumeAuxRateLimit(getClientIp(req))) throw problem('rate_limit', 429);
      const { store: activeStore, stripe: activeStripe } = dependencies();
      const token = cookieToken(req);
      let guest = token ? await activeStore.authenticate(hash(token)) : null;
      if (guest && guest.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
      if (pathname === '/api/paid/recovery-email/request' ||
          pathname === '/api/paid/recovery-email/redeem') {
        if (!prepaid.enabled) throw problem('prepaid_disabled', 503);
        const origin = prepaid.origin || config.origin || envOrigin;
        const body = await readJsonBody(req);
        if (typeof body.cfToken !== 'string' || body.cfToken.length > 2048 ||
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid, { requireAction: true })) {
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
              queueMail({ to: result.email,
                subject: 'Restore access to your PROBE balance',
                text: `Use this single-use link within ${TOKEN_TTL_MINUTES} minutes to restore access to your PROBE balance:\n\n${origin}/recover#token=${token}\n\nAnyone with this link can restore your balance; treat it like your recovery code. If you did not request this, ignore this email.` },
              'recovery');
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
          if (verified.previousEmail && mailConfigured) {
            queueMail({ to: verified.previousEmail,
              subject: 'Your PROBE recovery email was changed',
              text: 'The recovery email for your PROBE balance was changed and the new address is now verified. This address can no longer restore your balance. If this was not you, sign in with your recovery code and review your balance access.' },
            'change-notice');
          }
          return send(res, 200, { ok: true, verified: true, maskedEmail: verified.maskedEmail });
        }
        if (guest) throw problem('existing_session_present', 409);
        const fresh = crypto.randomBytes(32).toString('base64url');
        const redeemed = await activeStore.redeemRecoverToken(emailTokenHash(body.token), hash(fresh), hash(csrfFor(fresh)));
        if (redeemed && redeemed.email && mailConfigured) {
          queueMail({ to: redeemed.email,
            subject: 'Access to your PROBE balance was restored',
            text: 'Access to your PROBE balance was just restored using a recovery email link, and the previous browser session was replaced. If this was not you, sign in with your recovery code, remove the recovery email and review your balance access.' },
          'recovery-success-notice');
        }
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
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid, { requireAction: true })) {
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
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid, { requireAction: true })) throw problem('security_check_failed', 403);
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
        // Staged only: the old code stays valid until the user
        // confirms the new code is saved (Brief G).
        await activeStore.setRecoveryCode(guest.id, hash(token), recoveryHash(recoveryCode));
        return send(res, 200, { recoveryCode, pendingConfirmation: true });
      }
      if (pathname === '/api/paid/recovery-code/confirm') {
        if (body.confirmRecoveryCode !== true || Object.keys(body).length !== 1) {
          throw problem('explicit_recovery_code_confirmation_required', 400);
        }
        await activeStore.confirmRecoveryCode(guest.id, hash(token));
        return send(res, 200, { ok: true, recoveryCodeConfigured: true });
      }
      if (pathname === '/api/paid/recovery-email' ||
          pathname === '/api/paid/recovery-email/remove') {
        if (pathname === '/api/paid/recovery-email' && !prepaid.enabled) {
          throw problem('prepaid_disabled', 503);
        }
        const origin = prepaid.origin || config.origin || envOrigin;
        if (pathname === '/api/paid/recovery-email/remove') {
          if (body.removeRecoveryEmail !== true || Object.keys(body).length !== 1) {
            throw problem('explicit_recovery_email_removal_required', 400);
          }
          const { previousEmail } = await activeStore.removeRecoveryEmail(guest.id);
          if (previousEmail && mailConfigured) {
            queueMail({ to: previousEmail,
              subject: 'Your PROBE recovery email was removed',
              text: 'The recovery email for your PROBE balance was removed. If this was not you, sign in with your recovery code and review your balance access.' },
            'removal-notice');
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
          // No change notice yet: the old verified address stays
          // valid (and unnotified) until the new one verifies.
          queueMail({ to: email,
            subject: 'Confirm your PROBE recovery email',
            text: `Confirm this email for restoring access to your PROBE balance. Sign in to PROBE first, then open this single-use link within ${TOKEN_TTL_MINUTES} minutes:\n\n${origin}/recover#token=${token}\n\nWe store your email only to restore access to your balance. If you did not request this, ignore this email.` },
          'verify');
        }
        // Enumeration-safe: conflict, rate limit, already verified and
        // sent are indistinguishable.
        return send(res, 200, { ok: true, verificationRequired: true });
      }
      if (['/api/paid/setup','/api/paid/replacement','/api/paid/recovery','/api/paid/resume'].includes(pathname)) {
        // A missing termsHash is rejected explicitly: it must never
        // compare equal to an absent configured hash.
        if (body.consent !== true || body.consentVersion !== config.consentVersion ||
            typeof body.termsHash !== 'string' || !body.termsHash ||
            typeof config.termsHash !== 'string' || !config.termsHash ||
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
        if (!prepaid.checkoutEnabled) throw problem('checkout_disabled', 503);
        if (!prepaid.admissionEnabled && !await activeStore.hasPackHistory(guest.id)) {
          throw problem('admission_disabled', 503);
        }
        if (!guest.recovery_code_hash) throw problem('recovery_code_required', 403);
        if (!operatorMailConfigured) throw problem('operator_alerts_unavailable', 503);
        if (Object.keys(body).some(key => !['consent', 'consentVersion', 'cfToken', 'inviteCode'].includes(key))) {
          throw problem('invalid_pack_request', 400);
        }
        if (!prepaid.allowlistRequired && body.inviteCode !== undefined &&
            (typeof body.inviteCode !== 'string' || body.inviteCode.length > 256)) {
          throw problem('invalid_pack_request', 400);
        }
        if (body.consent !== true || body.consentVersion !== prepaid.consentVersion) {
          throw problem('explicit_prepaid_consent_required', 403);
        }
        // Fresh Turnstile token minted for this purchase (Brief G/H
        // card-testing control); a session-creation token must not
        // be reused here.
        if (typeof body.cfToken !== 'string' || body.cfToken.length > 2048 ||
            !await verifyToken(body.cfToken, getClientIp(req), TURNSTILE_ACTIONS.paid,
              { requireAction: true })) {
          throw problem('security_check_failed', 403);
        }
        const claimedInvite = prepaid.allowlistRequired ? inviteHash(body.inviteCode, prepaid.inviteHashes) : null;
        const url = await startPackPurchase(activeStore, activeStripe, guest.id, prepaid,
          hash(`probe-paid-pack-ip-v1:${getClientIp(req)}`),
          { inviteHash: claimedInvite, admissionEnabled: prepaid.admissionEnabled });
        return send(res, 200, { url, creditsPerPack: prepaid.creditsPerPack,
          packPriceCents: prepaid.packPriceCents });
      }
      if (pathname === '/api/paid/capture') {
        if (!prepaid.enabled) throw problem('prepaid_disabled', 503);
        if (!prepaid.captureEnabled) throw problem('capture_disabled', 503);
        if (!guest.recovery_code_hash) throw problem('recovery_code_required', 403);
        if (!UUID.test(body.requestKey || '') || !['metadata', 'screenshot'].includes(body.action) ||
            (body.readLimit !== undefined && !(body.readLimit in PAID_READ_LIMITS))) {
          throw problem('invalid_capture_request', 400);
        }
        if (body.action === 'screenshot' && !prepaid.zyteEnabled) throw problem('paid_zyte_disabled', 503);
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
          const catalogueBlock = paidSuppressionBlock(body.username, site.sourceId, suppressionChecker());
          if (catalogueBlock) throw problem(catalogueBlock, catalogueBlock === 'suppressed' ? 403 : 503);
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
          const urlBlock = urlSuppressionBlock(target, sites, suppressionChecker());
          if (urlBlock) throw problem(urlBlock, urlBlock === 'suppressed' ? 403 : 503);
          fingerprintTarget = `url:${target}`;
          // URL pins carry no username field; the suppression hook
          // derives candidates from the URL (policy owned elsewhere).
          const suppressed = options.isSuppressedUrl
            ? options.isSuppressedUrl(target, sites)
            : isSuppressedUrl(target, sites,
              (username, sourceId) => suppressionChecker().isSuppressed(username, sourceId));
          if (suppressed) throw problem('suppressed', 403);
        }
        const path = body.action === 'screenshot' ? 'zyte' : chooseCapturePath(site, rate);
        if (path === 'zyte' && !prepaid.zyteEnabled) throw problem('paid_zyte_disabled', 503);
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
      if (pathname === '/api/paid/jobs') {
        const rate = config.rates.find(r => r.sourceId === body.sourceId);
        const site = sites.find(s => s.sourceId === body.sourceId && !s.defunct);
        if (!rate || !site || !UUID.test(body.requestKey || '')) throw problem('invalid_paid_job', 400);
        const target = targetFor(site, body.username, rate);
        const jobBlock = paidSuppressionBlock(body.username, site.sourceId, suppressionChecker());
        if (jobBlock) throw problem(jobBlock, jobBlock === 'suppressed' ? 403 : 503);
        const id = await activeStore.enqueue(guest.id, body.requestKey, site, body.username, target, rate, config);
        return send(res, 202, { id, reservationMicros: rate.maximumMicros, billable: 'awaiting_authoritative_usage' });
      }
    } catch (error) {
      if (!error.publicCode) console.error(`[billing] handler failed: ${safeDatabaseError(error)}`);
      if (!res.writableEnded && !res.destroyed) send(res, error.status || 503, { error: error.publicCode || 'billing_unavailable' });
    }
  };
}
module.exports = { createBillingHandler, cookieToken, csrfFor, recoveryHash, hash, checkOrigin, checkCsrf, readRaw, COOKIE, normaliseEmail, webhookEventClass, POSTPAID_ROUTES, PREPAID_ROUTES, SHARED_ROUTES };
