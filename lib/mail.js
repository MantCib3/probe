'use strict';

// Shared Resend sender. The contact route keeps its fixed operator
// recipient and [PROBE] subject prefix; recovery mail sends to the
// user's own address from the same verified sender. Recovery sending
// requires only RESEND_API_KEY + RESEND_FROM, never RESEND_TO.

const https = require('https');

function getEmailConfig(env = process.env) {
  const values = {
    apiKey: (env.RESEND_API_KEY || '').trim(),
    from: (env.RESEND_FROM || '').trim(),
    to: (env.RESEND_TO || '').trim(),
  };
  const missing = Object.entries(values).filter(([, value]) => !value).map(([name]) => name);
  return { ...values, configured: missing.length === 0, missing,
    // Sending to a user address needs no operator recipient.
    senderConfigured: Boolean(values.apiKey && values.from) };
}

function emailDeliveryError(error, fallback) {
  const status = Number(error && error.httpStatus);
  if (error && error.code === 'EMAIL_NOT_CONFIGURED') {
    return { error: 'Email notifications are not configured. Please contact the site administrator.', deliveryError: 'configuration' };
  }
  if (status === 401) {
    return { error: 'Email service credentials were rejected. Please contact the site administrator.', deliveryError: 'authentication' };
  }
  if (status === 400 || status === 403 || status === 422) {
    return { error: 'Email sender configuration was rejected. Please contact the site administrator.', deliveryError: 'sender_configuration' };
  }
  if (status === 429) {
    return { error: 'Email service is temporarily rate limited. Please try again shortly.', deliveryError: 'rate_limited' };
  }
  return { error: fallback, deliveryError: 'upstream' };
}

function sendMail({ to, subject, text, replyTo = '' }, env = process.env) {
  const config = getEmailConfig(env);
  if (!config.senderConfigured || !to) {
    const error = new Error('Resend sender environment variables are incomplete');
    error.code = 'EMAIL_NOT_CONFIGURED';
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      to, from: config.from, subject, text,
      ...(replyTo ? { reply_to: replyTo } : {}),
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = https.request({
      hostname: 'api.resend.com',
      path: '/emails',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (resp) => {
      let responseBody = '';
      resp.setEncoding('utf8');
      resp.on('data', chunk => { if (responseBody.length < 16384) responseBody += chunk; });
      resp.on('end', () => {
        let result;
        try { result = JSON.parse(responseBody); } catch (_) { result = null; }
        if (resp.statusCode >= 200 && resp.statusCode < 300 && result && result.id) {
          return finish(resolve, result);
        }
        const detail = result && (result.message || result.name) || `HTTP ${resp.statusCode}`;
        const error = new Error(`Resend rejected the request: ${detail}`);
        error.code = 'EMAIL_SEND_FAILED';
        error.httpStatus = resp.statusCode;
        finish(reject, error);
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error('Resend timed out')));
    req.on('error', error => {
      error.code = error.code || 'EMAIL_SEND_FAILED';
      finish(reject, error);
    });
    req.write(payload);
    req.end();
  });
}

// Contact-form/operator notification: fixed recipient, [PROBE] prefix.
function notifyByEmail(subject, text, replyTo = '', env = process.env) {
  const config = getEmailConfig(env);
  if (!config.configured) {
    const error = new Error('Resend environment variables are incomplete');
    error.code = 'EMAIL_NOT_CONFIGURED';
    return Promise.reject(error);
  }
  return sendMail({ to: config.to, subject: `[PROBE] ${subject}`, text, replyTo }, env);
}

module.exports = { getEmailConfig, emailDeliveryError, sendMail, notifyByEmail };
