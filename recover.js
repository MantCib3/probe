'use strict';

// /recover landing page (Brief G). This same-origin script is the
// first and only script loaded by recover.html: it reads the
// single-use token from the fragment into memory and clears the
// fragment immediately, before any other code runs. The token is
// never stored, never sent anywhere except the redeem POST, and
// redemption happens only on an explicit confirm click — never
// automatically on page load. Turnstile, the one permitted
// third-party script, is loaded lazily inside the click handler.

let recoveryToken = null;
(function captureFragment() {
  const match = window.location.hash.match(/^#token=([A-Za-z0-9_-]{43})$/);
  if (match) recoveryToken = match[1];
  window.history.replaceState(null, '', '/recover');
})();

let turnstileToken = null;
let turnstileWidgetId = null;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Security check unavailable.'));
    document.head.append(script);
  });
}

async function acquireTurnstileToken() {
  await loadTurnstile();
  const config = await fetch('/api/public-config', { cache: 'no-store' })
    .then(response => (response.ok ? response.json() : null)).catch(() => null);
  const sitekey = config && typeof config.turnstileSitekey === 'string'
    ? config.turnstileSitekey : '0x4AAAAAADFTcr011fUWBkXS';
  turnstileToken = null;
  if (turnstileWidgetId !== null) {
    window.turnstile.reset(turnstileWidgetId);
  } else {
    turnstileWidgetId = window.turnstile.render(
      document.getElementById('turnstileContainerRecover'), {
        sitekey,
        action: 'paid',
        callback: token => { turnstileToken = token; },
        'expired-callback': () => { turnstileToken = null; },
        'error-callback': () => { turnstileToken = null; },
        appearance: 'interaction-only',
        theme: 'light',
      });
  }
  for (let i = 0; i < 150 && !turnstileToken; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const token = turnstileToken;
  turnstileToken = null;
  return token;
}

document.addEventListener('DOMContentLoaded', () => {
  const status = document.getElementById('recoverStatus');
  const confirm = document.getElementById('recoverConfirm');
  if (!recoveryToken) {
    status.textContent = 'This link is missing or malformed. Request a new recovery link, or use your recovery code.';
    return;
  }
  status.textContent = 'Link received. Confirm below to use it; it expires 30 minutes after it was sent and can be used once.';
  confirm.disabled = false;
  confirm.addEventListener('click', async () => {
    if (!recoveryToken) return;
    confirm.disabled = true;
    status.textContent = 'Confirming…';
    try {
      const cfToken = await acquireTurnstileToken();
      if (!cfToken) throw new Error('security_check_failed');
      // Verification links complete only from a signed-in session;
      // fetch the CSRF token if this browser has one.
      let csrf = null;
      try {
        const session = await fetch('/api/paid/status', { credentials: 'same-origin' });
        if (session.ok) csrf = (await session.json()).csrf || null;
      } catch (_) { /* logged-out recovery needs no CSRF */ }
      const response = await fetch('/api/paid/recovery-email/redeem', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json',
          ...(csrf ? { 'X-Probe-CSRF': csrf } : {}) },
        body: JSON.stringify({ token: recoveryToken, cfToken }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || 'recovery_failed');
        error.httpStatus = response.status;
        throw error;
      }
      recoveryToken = null;
      status.textContent = data.verified
        ? `Recovery email ${data.maskedEmail} verified. It can now restore access to your balance.`
        : 'Balance access restored; the previous browser session was replaced. Return to PROBE to view your balance, and keep your recovery code saved.';
    } catch (error) {
      const messages = {
        invalid_email_token: 'That link is invalid, expired or already used. Request a new one or use your recovery code.',
        session_required_for_verification: 'This link verifies a recovery email, so sign in to PROBE first (in this browser), then click confirm again. The link has not been used.',
        existing_session_present: 'This browser already has a billing session, so the link was not used. Open the link in a private window or a different browser profile to restore the other session; the link stays valid until it expires.',
        security_check_failed: 'The security check did not complete. Please try again.',
        prepaid_disabled: 'Email recovery is not enabled. Session recovery may also be unavailable while paid features are disabled; contact support.',
        paid_disabled: 'Email recovery is not enabled. Session recovery may also be unavailable while paid features are disabled; contact support.',
      };
      status.textContent = messages[error.message] ||
        'Recovery could not be completed. The link may still be valid; try again or use your recovery code.';
      confirm.disabled = !recoveryToken;
    }
  });
});
