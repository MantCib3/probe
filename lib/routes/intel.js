'use strict';

const {
  isValidEmail, normalizePhone, isValidPhone, normalizeDomain, isValidDomain, normalizeEmail,
} = require('../validation');
const { buildEmailPivots, buildPhonePivots, buildDomainPivots } = require('../intel-probes');
const { LAB_RUNTIME_FINGERPRINT } = require('../config');

const EVIDENCE_CONTEXT = {
  catalogueHash: LAB_RUNTIME_FINGERPRINT.catalogueHash,
  metadataHintsHash: LAB_RUNTIME_FINGERPRINT.metadataHintsSha256,
  handle: null,
};

function sendPivots(res, target, pivots) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  const total = pivots.length;
  const send = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  send({ type: 'start', total, ...target });
  pivots.forEach((pivot, index) => send({ type: 'result', ...pivot, done: index + 1, total }));
  send({ type: 'done', done: total, total });
  res.end();
}

function handleEmailCheck(req, res, urlObj) {
  const email = (urlObj.searchParams.get('q') || '').trim();
  if (!isValidEmail(email)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid email address.' }));
  }
  const normalized = normalizeEmail(email);
  return sendPivots(res, { email: normalized }, buildEmailPivots(normalized, EVIDENCE_CONTEXT));
}

function handlePhoneCheck(req, res, urlObj) {
  const phone = (urlObj.searchParams.get('q') || '').trim();
  if (!isValidPhone(phone)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid phone number. Use 7-15 digits with optional leading +.' }));
  }
  const normalized = normalizePhone(phone);
  return sendPivots(res, { phone: normalized }, buildPhonePivots(normalized, EVIDENCE_CONTEXT));
}

function handleDomainCheck(req, res, urlObj) {
  const domain = (urlObj.searchParams.get('q') || '').trim();
  if (!isValidDomain(domain)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Invalid domain. Use a hostname like example.com.' }));
  }
  const normalized = normalizeDomain(domain);
  return sendPivots(res, { domain: normalized }, buildDomainPivots(normalized, EVIDENCE_CONTEXT));
}

module.exports = { handleEmailCheck, handlePhoneCheck, handleDomainCheck };
