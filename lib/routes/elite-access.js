'use strict';

const crypto = require('node:crypto');
const { getClientIp, readBody } = require('../request');
const { reservePublicAux, verifyTurnstile, TURNSTILE_ACTIONS } = require('../scan-scheduler');
const { TOKEN_HEADER, OPERATOR_HEADER, validToken } = require('../elite-access');
const { isProductionEnv } = require('../config');

const APPLY_PATH = '/api/elite/apply';
const MAX_BODY_BYTES = 8192;

function eliteSurfaceEnabled(env = process.env) {
  const production = env.NODE_ENV === 'production' || isProductionEnv(env);
  return env.PROBE_STAGING === '1' && (!production ||
    env.RENDER_SERVICE_NAME === 'probe-staging' || env.PROBE_SERVICE_NAME === 'probe-staging');
}

function safeEqualSecret(header, secret) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32 ||
      typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = crypto.createHash('sha256').update(header.slice(7)).digest();
  const expected = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(supplied, expected);
}

function createEliteAccessHandler(options = {}) {
  const {
    access, enabled = false, operatorSecret = '', read = readBody, getIp = getClientIp,
    reserve = reservePublicAux, verify = verifyTurnstile,
  } = options;
  const active = enabled === true && eliteSurfaceEnabled(options.env || process.env) &&
    typeof operatorSecret === 'string' && Buffer.byteLength(operatorSecret) >= 32 &&
    access?.enabled === true;
  return async function handleEliteAccess(pathname, req, res) {
    const send = (status, body, headers = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', ...headers });
      res.end(JSON.stringify(body));
    };
    if (!active || !eliteSurfaceEnabled(options.env || process.env)) return send(404, { error: 'Not found.' });
    const token = req.headers?.[TOKEN_HEADER];
    if (pathname === APPLY_PATH) {
      if (req.method !== 'POST') return send(405, { error: 'Method not allowed.' }, { Allow: 'POST' });
      const reservation = reserve(getIp(req), APPLY_PATH);
      if (!reservation.ok) return send(429, { error: 'Request limit reached.' });
      res.once('finish', reservation.release);
      res.once('close', reservation.release);
      let body;
      try { body = JSON.parse(await read(req, MAX_BODY_BYTES)); }
      catch (_) {
        reservation.refund();
        return send(400, { error: 'Invalid application.' });
      }
      let verified = false;
      try { verified = await verify(body?.cfToken, getIp(req), TURNSTILE_ACTIONS.aux, { requireAction: true }); }
      catch (_) {}
      if (!verified || res.destroyed || res.writableEnded) {
        reservation.refund();
        return send(403, { error: 'Security check failed.' });
      }
      try {
        const { cfToken: _turnstileToken, ...applicationInput } = body || {};
        const application = await access.submitApplication(applicationInput);
        return send(201, { ok: true, application: {
          id: application.id, status: application.status, createdAt: application.createdAt,
        }, token: application.token });
      } catch (error) {
        if (error?.code === 'invalid_application' || error?.code === 'acknowledgement_required') {
          return send(400, { error: error.code });
        }
        return send(503, { error: 'Application service unavailable.' });
      }
    }

    if (pathname === '/api/elite/status' || pathname === '/api/elite/audit') {
      if (req.method !== 'GET') return send(405, { error: 'Method not allowed.' }, { Allow: 'GET' });
      if (!validToken(token)) return send(404, { error: 'Application not found.' });
      try {
        if (pathname === '/api/elite/status') {
          const application = await access.status(token);
          return application ? send(200, { application }) : send(404, { error: 'Application not found.' });
        }
        const records = await access.ownAudit(token);
        return records ? send(200, { records }) : send(404, { error: 'Application not found.' });
      } catch (_) { return send(503, { error: 'Application service unavailable.' }); }
    }

    const operatorRoute = pathname === '/api/elite/operator/applications' ||
      pathname === '/api/elite/operator/audit-export' ||
      /^\/api\/elite\/operator\/applications\/[0-9a-f-]{36}\/(?:approve|refuse|revoke)$/.test(pathname);
    if (!operatorRoute) return send(404, { error: 'Not found.' });
    if (!safeEqualSecret(req.headers?.[OPERATOR_HEADER], operatorSecret)) {
      return send(401, { error: 'Authentication required.' });
    }
    try {
      if (pathname === '/api/elite/operator/applications') {
        if (req.method !== 'GET') return send(405, { error: 'Method not allowed.' }, { Allow: 'GET' });
        return send(200, { applications: await access.listApplications() });
      }
      if (pathname === '/api/elite/operator/audit-export') {
        if (req.method !== 'GET') return send(405, { error: 'Method not allowed.' }, { Allow: 'GET' });
        return send(200, { records: await access.exportAudit() });
      }
      if (req.method !== 'POST') return send(405, { error: 'Method not allowed.' }, { Allow: 'POST' });
      const match = /^\/api\/elite\/operator\/applications\/([0-9a-f-]{36})\/(approve|refuse|revoke)$/.exec(pathname);
      const result = await access.transition(match[1], match[2]);
      return result ? send(200, { application: result.application })
        : send(409, { error: 'Application transition unavailable.' });
    } catch (_) { return send(503, { error: 'Application service unavailable.' }); }
  };
}

module.exports = { APPLY_PATH, MAX_BODY_BYTES, eliteSurfaceEnabled, safeEqualSecret, createEliteAccessHandler };
