'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT_DIR, IS_PRODUCTION } = require('../config');
const {
  TURNSTILE_ACTIONS, checkSubmitRateLimit, consumeSubmitRateLimit, verifyTurnstile,
} = require('../scan-scheduler');
const { getClientIp, readBody } = require('../request');
const { getEmailConfig, emailDeliveryError, notifyByEmail } = require('../mail');

/** Handle POST /api/contact and POST /api/report. */
async function handlePostEndpoint(pathname, req, res) {
  const ip = getClientIp(req);

  if (!checkSubmitRateLimit(ip)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Too many submissions. Try again later.' }));
  }

  let body;
  try {
    const raw = await readBody(req, 8192);
    body = JSON.parse(raw);
    if (typeof body !== 'object' || body === null) throw new Error('not_object');
  } catch (error) {
    const tooLarge = error && error.code === 'BODY_TOO_LARGE';
    res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: tooLarge ? 'Request body is too large.' : 'Invalid request body.' }));
  }

  // Every form submission must carry a valid Turnstile token for its own
  // action — without this, siteverify is never called and the form is
  // wide open to automated bot submissions.
  const expectedAction = pathname === '/api/contact' ? TURNSTILE_ACTIONS.contact : TURNSTILE_ACTIONS.report;
  const cfToken = String(body.cfToken || '').trim();
  const tsOk = await verifyTurnstile(cfToken, ip, expectedAction);
  if (!tsOk) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Security check failed. Please refresh and try again.' }));
  }

  // Set REPORTS_DIR to a path outside the repo (e.g. a Render persistent disk)
  // to keep submissions across deploys. The static server never serves reports/.
  const REPORTS_DIR = process.env.REPORTS_DIR
    ? path.resolve(process.env.REPORTS_DIR)
    : path.join(ROOT_DIR, 'reports');
  try { fs.mkdirSync(REPORTS_DIR, { recursive: true }); } catch (_) {}

  if (pathname === '/api/contact') {
    const name    = String(body.name    || '').trim().slice(0, 100);
    const email   = String(body.email   || '').trim().slice(0, 200);
    const message = String(body.message || '').trim().slice(0, 2000);
    const category = ['general', 'privacy-removal', 'security', 'source-request'].includes(body.category)
      ? body.category : 'general';
    if (!name || !email || !message) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Name, email and message are all required.' }));
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Please enter a valid email address.' }));
    }
    const entry = JSON.stringify({ type: 'contact', ts: new Date().toISOString(), category, name, email, message }) + '\n';
    fs.appendFile(path.join(REPORTS_DIR, 'contact.jsonl'), entry, 'utf8', () => {});
    try {
      await notifyByEmail(`[${category}] New contact form submission`, `Name: ${name}\nEmail: ${email}\n\n${message}`, email);
    } catch (error) {
      console.error('[email] contact notification failed; details withheld.');
      res.writeHead(error.code === 'EMAIL_NOT_CONFIGURED' ? 503 : 502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(emailDeliveryError(error, 'Message could not be delivered. Please try again later.')));
    }
    consumeSubmitRateLimit(ip);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, delivery: 'accepted' }));
  }

  if (pathname === '/api/report') {
    const site          = String(body.site          || '').trim().slice(0, 100);
    const username      = String(body.username      || '').trim().slice(0, 50);
    const correctStatus = String(body.correctStatus || '').trim().slice(0, 30);
    const notes         = String(body.notes         || '').trim().slice(0, 500);
    const VALID_STATUSES = new Set(['should_be_found', 'should_be_not_found', 'other']);
    if (!site || !VALID_STATUSES.has(correctStatus)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Invalid report payload.' }));
    }
    const entry = JSON.stringify({ type: 'report', ts: new Date().toISOString(), site, username, correctStatus, notes }) + '\n';
    fs.appendFile(path.join(REPORTS_DIR, 'reports.jsonl'), entry, 'utf8', () => {});
    try {
      await notifyByEmail('New accuracy report', `Site: ${site}\nUsername: ${username}\nCorrect status: ${correctStatus}\n\n${notes}`);
    } catch (error) {
      console.error('[email] report notification failed; details withheld.');
      res.writeHead(error.code === 'EMAIL_NOT_CONFIGURED' ? 503 : 502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(emailDeliveryError(error, 'Report could not be delivered. Please try again later.')));
    }
    consumeSubmitRateLimit(ip);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, delivery: 'accepted' }));
  }

  res.writeHead(404); res.end('Not found');
}

const EMAIL_CONFIG_AT_STARTUP = getEmailConfig();
if (IS_PRODUCTION && !EMAIL_CONFIG_AT_STARTUP.configured) {
  console.error(`[email] notifications disabled; missing configuration: ${EMAIL_CONFIG_AT_STARTUP.missing.join(', ')}`);
}

module.exports = { notifyByEmail, handlePostEndpoint };
