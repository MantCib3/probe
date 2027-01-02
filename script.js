'use strict';

let paidCaptureEnabled = false;
let paidZyteEnabled = false;
let paidRecoveryCodeConfigured = false;
let emailAssociationController = null;
let startEmailGravatarLookup = null;
let paidPackPurchaseUnderReview = false;
let paidPackPurchaseTerminalOutcome = false;
const paidRecoveryPrompt = 'Create and save a recovery code first.';

function setPaidRecoveryCodeConfigured(configured) {
  const changed = paidRecoveryCodeConfigured !== Boolean(configured);
  paidRecoveryCodeConfigured = Boolean(configured);
  if (changed) {
    if (paidCaptureEnabled) updateNotepad();
    document.dispatchEvent(new Event('paid-recovery-code-change'));
  }
}

function revealPaidPanelIfEnabled(panel, config) {
  if (!config.enabled && !config.prepaid?.enabled) return false;
  panel.hidden = false;
  return true;
}

function paidCheckoutAvailable(config) {
  const prepaid = config?.prepaid;
  return Boolean(prepaid?.enabled && prepaid.checkoutEnabled === true);
}

function paidCountryAvailable(country) {
  return ['AU', 'NZ', 'US'].includes(country);
}

function paidCaptureAvailable(config) {
  const prepaid = config?.prepaid;
  return Boolean(prepaid?.enabled && prepaid.captureEnabled === true);
}

function paidModePrefix(config) {
  return config?.sandbox === true ? 'Sandbox (test payments): ' : '';
}

function paidUsd(micros) {
  const value = BigInt(micros || 0);
  return `USD ${value / 1000000n}.${(value % 1000000n).toString().padStart(6, '0')}`;
}
function paidCapMicros(value) {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(text)) throw new Error('Use a USD cap with at most two decimal places.');
  const [whole, decimal = ''] = text.split('.');
  return Number(BigInt(whole) * 1000000n + BigInt(decimal.padEnd(2, '0')) * 10000n);
}
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('gravatarForm');
  const input = document.getElementById('gravatarEmail');
  const submit = document.getElementById('gravatarSubmit');
  const clear = document.getElementById('gravatarClear');
  const output = document.getElementById('gravatarResult');
  if (!form || !input || !submit || !clear || !output) return;
  let generation = 0;
  let pending = null;
  const available = Boolean(window.isSecureContext && window.crypto && window.crypto.subtle);
  if (!available) {
    input.disabled = true;
    submit.disabled = true;
    output.textContent = 'Gravatar is unavailable: browser WebCrypto requires a secure context.';
  }
  function line(text) {
    const element = document.createElement('p');
    element.textContent = text;
    output.appendChild(element);
  }
  function link(label, value) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) return;
      const element = document.createElement('a');
      element.href = url.href;
      element.target = '_blank';
      element.rel = 'noopener noreferrer';
      element.textContent = label;
      output.appendChild(element);
    } catch (_) {}
  }
  clear.addEventListener('click', () => {
    generation++;
    if (pending) pending.abort();
    pending = null;
    input.value = '';
    output.replaceChildren();
    if (available) submit.disabled = false;
    else output.textContent = 'Gravatar is unavailable: browser WebCrypto requires a secure context.';
  });
  async function checkGravatar(value, callback) {
    if (!available) {
      callback?.('unknown', false, false);
      return;
    }
    let email = value.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@\u0000-\u001f\u007f-\u009f]+@[^\s@\u0000-\u001f\u007f-\u009f]+$/.test(email)) {
      output.textContent = 'Enter a valid email address.';
      callback?.('unknown', false, false);
      return;
    }
    const current = ++generation;
    if (pending) pending.abort();
    pending = new AbortController();
    const controller = pending;
    submit.disabled = true;
    output.textContent = 'Looking up Gravatar…';
    const bytes = new TextEncoder().encode(email);
    email = '';
    input.value = '';
    let hash = '';
    try {
      const digest = await window.crypto.subtle.digest('SHA-256', bytes);
      bytes.fill(0);
      if (current !== generation) return;
      hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const response = await fetch('/api/gravatar/profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash }), cache: 'no-store', signal: controller.signal,
      });
      hash = '';
      if (current !== generation) return;
      if (!response.ok) {
        callback?.(response.status === 403 || response.status === 429 ? 'blocked' : 'unknown', false);
        output.textContent = response.status === 403 || response.status === 429
          ? 'Gravatar could not be checked — blocked or rate limited.'
          : 'Gravatar is unavailable or the lookup was inconclusive. Try again later.';
        return;
      }
      const result = await response.json();
      if (current !== generation) return;
      output.replaceChildren();
      const messages = {
        profile_found: 'A public Gravatar profile was found for this email.',
        avatar_only: 'A public Gravatar avatar was found for this email, but no public profile resolved. Profile lookup only resolves for an account’s primary email, so this can happen for a secondary address.',
        no_public_result: 'No public Gravatar profile or avatar was found for this email — this does not prove there is no account.',
        unavailable: 'Gravatar is unavailable or the lookup was inconclusive. Try again later.',
      };
      const blocked = [result.provenance?.profileStatus, result.provenance?.avatarStatus].some(code => code === 403 || code === 429);
      line(blocked && result.state === 'unavailable'
        ? 'Gravatar could not be checked — blocked or rate limited.'
        : messages[result.state] || messages.unavailable);
      callback?.(blocked ? 'blocked' : ['profile_found', 'avatar_only'].includes(result.state) ? 'found' : 'unknown',
        ['profile_found', 'avatar_only', 'no_public_result'].includes(result.state) && !blocked
          && result.avatarState !== 'unavailable');
      if (result.retryHint) line(result.retryHint);
      if (typeof result.avatar === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(result.avatar)) {
        const image = document.createElement('img');
        image.src = result.avatar;
        image.alt = result.profile?.avatar_alt_text || 'Public Gravatar avatar';
        image.width = 128;
        image.height = 128;
        output.appendChild(image);
      }
      const profile = result.profile || {};
      for (const key of ['display_name', 'avatar_alt_text', 'location', 'description', 'job_title', 'company', 'pronunciation', 'pronouns']) {
        if (typeof profile[key] === 'string') line(`${key.replace(/_/g, ' ')}: ${profile[key]}`);
      }
      if (profile.profile_url) link('Open Gravatar profile', profile.profile_url);
      if (Array.isArray(profile.verified_accounts)) {
        for (const account of profile.verified_accounts) link(account.service_label || account.service_type || 'Verified account', account.url);
      }
      const provenance = result.provenance || {};
      line(`Source: ${provenance.source || 'gravatar'}; method: ${provenance.method || 'investigator_supplied_email_hash'}; observed: ${provenance.observedAt || 'unknown'}; profile HTTP: ${provenance.profileStatus ?? 'unavailable'}; avatar HTTP: ${provenance.avatarStatus ?? 'unavailable'}.`);
      line('Public GET/hash lookup, no account form submitted; mailbox canary unperformed.');
      line(provenance.qualifier || 'A clue only; this does not show that an account belongs to any person.');
    } catch (_) {
      if (current === generation) {
        output.textContent = 'Gravatar is unavailable or the lookup was inconclusive. Try again later.';
        callback?.('unknown', false);
      }
    } finally {
      bytes.fill(0);
      hash = '';
      if (current === generation) { pending = null; submit.disabled = false; }
    }
  }
  startEmailGravatarLookup = (email, callback) => checkGravatar(email, callback);
  form.addEventListener('submit', event => {
    event.preventDefault();
    return checkGravatar(input.value);
  });
});

document.addEventListener('DOMContentLoaded', async () => {
  const panel = document.getElementById('paid');
  if (!panel) return;
  const element = id => document.getElementById(id);
  const notice = element('paidStatus');
  const optIn = element('paidOptIn');
  const sheet = element('sessionSheet');
  const pill = element('sessionPill');
  let sheetOpener;
  function openSessionSheet() {
    if (sheet.open) return;
    sheetOpener = document.activeElement;
    sheet.showModal();
    element('sessionClose').focus();
  }
  pill.addEventListener('click', openSessionSheet);
  element('sessionClose').addEventListener('click', () => sheet.close());
  sheet.addEventListener('close', () => sheetOpener?.focus());
  sheet.addEventListener('click', event => {
    const rect = sheet.getBoundingClientRect();
    if (event.target === sheet && (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom)) sheet.close();
  });
  sheet.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const focusable = [...sheet.querySelectorAll('button, input, select, a[href], summary, iframe, [tabindex]:not([tabindex="-1"])')]
      .filter(node => !node.matches(':disabled') && node.getClientRects().length);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  const paidTurnstile = () => sheet.open
    ? acquireTurnstileToken('paidSession', 'sessionTurnstile')
    : acquireTurnstileToken('paid', 'turnstileContainerPaid');
  const legacyMessage = 'This is a preserved, frozen AUD session. No amounts have been converted. Use a separate browser profile for a new USD session; contact the operator about the old record.';
  let config;
  let csrf;
  let state = 'new';
  let sessionEnabled = false;
  let busy = false;
  let collectibleDebt = false;
  let debtBelowMinimum = false;
  let recoveryComplete = false;
  // /recover#token=... : keep the single-use token in memory only and
  // clear the fragment so it never persists in history or logs.
  let recoveryEmailToken = null;
  if (window.location.pathname === '/recover') {
    const match = window.location.hash.match(/^#token=([A-Za-z0-9_-]{43})$/);
    if (match) recoveryEmailToken = match[1];
    window.history.replaceState(null, '', '/recover');
    openSessionSheet();
  }
  const sync = () => {
    const sessionStates = {
      new: ['Session setup', 'warning'],
      consent_required: ['Consent required', 'warning'],
      action_required: ['Action required', 'warning'],
      revoked: ['Session revoked', 'error'],
      legacy_frozen: ['Session frozen', 'error'],
      session_missing: ['Session missing', 'warning'],
    };
    const presentation = !sessionEnabled ? ['No session', 'none'] :
      state === 'active' ? (csrf ? ['Session active', 'active'] : ['No session', 'none']) :
        state === 'new' && !csrf ? ['No session', 'none'] :
          sessionStates[state] || ['Session unavailable', 'warning'];
    element('sessionLabel').textContent = presentation[0];
    element('sessionDot').dataset.state = presentation[1];
    element('paidRun').disabled = busy || !optIn.checked || state !== 'active';
    element('paidSetup').disabled = busy || !optIn.checked || !['new', 'consent_required'].includes(state);
    element('paidRevoke').disabled = busy || !csrf || state === 'revoked';
    element('paidSaveCap').disabled = busy || !csrf;
    const recoveryConsent = element('paidRecoveryConsent').checked;
    element('paidReplace').disabled = busy || !csrf || !recoveryConsent || state !== 'action_required';
    element('paidSettle').disabled = busy || !csrf || !recoveryConsent || !collectibleDebt || debtBelowMinimum ||
      !['action_required', 'revoked'].includes(state);
    element('paidResume').disabled = busy || !optIn.checked || state !== 'action_required' || !recoveryComplete;
    element('paidCreateCode').disabled = busy || state === 'legacy_frozen' || !element('paidCodeReplaceConsent').checked;
    element('paidRestoreSession').disabled = busy || state === 'legacy_frozen' || Boolean(csrf);
    element('paidCopyCode').disabled = busy || !element('paidNewCode').value;
    element('paidRevealCode').disabled = busy || !element('paidNewCode').value;
    const emailAvailable = Boolean(config?.prepaid?.emailRecoveryAvailable);
    element('paidAttachRecoveryEmail').disabled = busy || !csrf || !emailAvailable ||
      !element('paidRecoveryEmailConsent').checked;
    element('paidRemoveRecoveryEmail').disabled = busy || !csrf || !emailAvailable;
    element('paidRequestRecoveryEmailBtn').disabled = busy || Boolean(csrf) || !emailAvailable;
    element('paidRedeemRecoveryEmail').hidden = !recoveryEmailToken;
    element('paidRedeemRecoveryEmail').disabled = busy || !emailAvailable;
    element('paidConfirmCode').disabled = busy || !csrf ||
      element('paidCodeOutput').hidden || !element('paidCodeSaved').checked;
    const paidCountry = element('paidCountry').value;
    element('paidBuyPack').disabled = busy || paidPackPurchaseUnderReview || !paidCheckoutAvailable(config) ||
      !paidCountryAvailable(paidCountry) ||
      !element('paidPackConsent').checked || (!paidRecoveryCodeConfigured &&
        (element('paidCodeOutput').hidden || !element('paidCodeSaved').checked));
    const checkoutStatus = paidCountry === 'OTHER'
        ? 'Paid credit packs are currently unavailable for this country. No charge will be made.'
        : !paidCheckoutAvailable(config) ? 'Credit pack checkout is currently unavailable.' :
          !paidCountry ? 'Select Australia, New Zealand, the United States, or Other before checkout.' :
          paidRecoveryCodeConfigured ? '' : paidRecoveryPrompt;
    element('paidPackStatus').textContent = paidPackPurchaseUnderReview
      ? 'Pack purchase is under review. No additional credits have been added; a refund may be pending. Please do not buy again while this review is open.'
      : [paidPackPurchaseTerminalOutcome
        ? 'Purchase was not credited; a refund may be pending or completed. Contact support if needed.' : '',
      checkoutStatus].filter(Boolean).join(' ');
  };
  document.addEventListener('paid-recovery-code-change', sync);
  async function api(path, body) {
    const response = await fetch(`/api/paid/${path}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', ...(csrf ? { 'X-Probe-CSRF': csrf } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error || 'Paid service unavailable.');
      error.httpStatus = response.status;
      error.endpoint = path;
      if (['AU', 'NZ', 'US'].includes(data.originalCountry)) error.originalCountry = data.originalCountry;
      throw error;
    }
    return data;
  }
  async function refresh() {
    let status;
    try { status = await api('status'); }
    catch (error) {
      if (error.httpStatus === 401) {
        csrf = undefined;
        setPaidRecoveryCodeConfigured(false);
        state = 'session_missing';
        optIn.checked = false;
        element('paidSessionHelp').open = true;
        element('paidSessionStatus').textContent = 'Session missing or expired. Restore with your saved recovery code. If both cookie and code are lost, contact the operator; debt is not erased.';
        sync();
      }
      if (error.message === 'legacy_currency_frozen') {
        csrf = undefined;
        setPaidRecoveryCodeConfigured(false);
        state = 'legacy_frozen';
        optIn.checked = false;
        sync();
      }
      throw error;
    }
    csrf = status.csrf;
    setPaidRecoveryCodeConfigured(status.recoveryCodeConfigured);
    state = status.state === 'active' && status.termsHash !== config.termsHash ? 'consent_required' : status.state;
    collectibleDebt = BigInt(status.debtMicros) >= 10000n;
    debtBelowMinimum = collectibleDebt && BigInt(status.debtMicros) < 500000n;
    recoveryComplete = !collectibleDebt && BigInt(status.reservedMicros) === 0n &&
      !status.collections?.length && !['creating', 'ready', 'uncertain'].includes(status.recovery?.state);
    element('paidRecovery').hidden = !['action_required', 'revoked'].includes(state);
    element('paidRecoveryStatus').textContent = status.recovery
      ? `Hosted recovery: ${status.recovery.state}; ${paidUsd(BigInt(status.recovery.amount_cents) * 10000n)}. Refresh after Stripe finishes. New spending stays paused until explicitly resumed; revoked spending cannot resume.`
      : 'Replace a declined card, or review the fixed debt amount in Stripe checkout. Unknown payments require operator review; do not pay twice.';
    if (debtBelowMinimum) {
      element('paidRecoveryStatus').textContent += ' Debt is below Stripe’s USD 0.50 minimum. It carries forward without rounding up or forgiveness; failed-payment spending remains paused.';
    }
    if (element('paidCodeOutput').hidden) {
      element('paidSessionStatus').textContent = status.recoveryCodeConfigured
        ? 'A private recovery code is configured. Keep your saved copy; PROBE cannot display it again. Restoring replaces browser access but never clears debt or reverses revocation.'
        : 'No recovery code is configured. Create and save one before losing access to this browser session.';
    }
    // Generic pending only: status never shows a pending address,
    // so it cannot reveal whether an attach succeeded or conflicted.
    element('paidRecoveryEmailStatus').textContent = status.recoveryEmail
      ? `Recovery email ${status.recoveryEmail.maskedEmail} is verified.${status.recoveryEmailPending ? ' A replacement is pending verification; the verified address stays valid until the replacement is verified.' : ''}`
      : status.recoveryEmailPending
        ? 'A recovery email is pending verification. If that address can be used, open the confirmation link while signed in; until verified it cannot restore your balance.'
        : 'No recovery email is configured.';
    if (status.credits) {
      element('paidPackBalance').textContent =
        `Prepaid balance: ${status.credits.balanceCredits} credits` +
        `${status.credits.reservedCredits ? ` (${status.credits.reservedCredits} reserved)` : ''}.`;
      const packPurchase = status.credits.packPurchase;
      paidPackPurchaseUnderReview = Boolean(packPurchase &&
        packPurchase.state === 'uncertain' &&
        typeof packPurchase.reviewReason === 'string' && packPurchase.reviewReason.length > 0);
      paidPackPurchaseTerminalOutcome = Boolean(packPurchase &&
        ['refunded', 'disputed'].includes(packPurchase.state) &&
        typeof packPurchase.reviewReason === 'string' && packPurchase.reviewReason.length > 0);
    } else {
      paidPackPurchaseUnderReview = false;
      paidPackPurchaseTerminalOutcome = false;
    }
    notice.textContent = `${paidModePrefix(config)}${state}. A return from Stripe never authorizes spending by itself.`;
    element('paidMeter').textContent = `Confirmed debt ${paidUsd(status.debtMicros)}; reserved pending usage ${paidUsd(status.reservedMicros)}; collected ${paidUsd(status.paidMicros)}. Lifetime cap: ${status.capMicros === null ? 'none (credit limit still applies)' : paidUsd(status.capMicros)}. Sub-cent balances carry forward.${status.remainder && status.remainder.numerator !== '0' ? ` Additional exact fractional usage carried: ${status.remainder.numerator}/${status.remainder.denominator} of one USD millionth.` : ''}`;
    element('paidJobs').replaceChildren();
    for (const job of status.jobs) {
      const item = document.createElement('li');
      item.textContent = `${job.source}: ${job.result?.status || 'pending'} — ${job.state}; ${paidUsd(job.reservation_micros)} maximum reserved. ${job.result?.reasonCodes?.join(', ') || ''}`;
      element('paidJobs').append(item);
    }
    sync();
  }
  async function session() {
    if (csrf) return;
    const cfToken = await paidTurnstile();
    if (!cfToken) throw new Error('Security check failed; try again.');
    const created = await api('session', { cfToken });
    csrf = created.csrf;
    if (created.recoveryCode) showRecoveryCode(created.recoveryCode);
  }
  function showRecoveryCode(code) {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('Invalid recovery code response.');
    element('paidNewCode').value = code;
    element('paidNewCode').type = 'password';
    element('paidCodeOutput').hidden = false;
    element('paidCodeSaved').checked = false;
    element('paidCodeReplaceConsent').checked = false;
    element('paidSessionHelp').open = true;
    element('paidSessionStatus').textContent = 'Save this code privately now. It is shown only in this response, not stored in the browser. Keep it out of messages, URLs and screenshots.';
    openSessionSheet();
  }
  function action(id, callback) {
    element(id).addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      sync();
      try { await callback(); }
      catch (error) {
        const messages = {
          recovery_pending_operator_review: 'Recovery is pending or uncertain. Refresh; if unresolved, contact the operator before another payment.',
          payment_uncertain_operator_review: 'The earlier payment outcome is unresolved. Contact the operator; do not pay twice.',
          recovery_not_complete: 'Debt, pending usage or a hosted checkout still needs resolution before spending can resume.',
          debt_below_stripe_minimum: 'This debt is below Stripe’s USD 0.50 minimum. It remains owed; contact the operator rather than attempting another payment.',
          payment_already_settled_refresh: 'Stripe already settled this payment. Refresh the meter; no second payment was created.',
          spending_suspended: 'Spending cannot resume for this session. Revocation cannot be reversed.',
          invalid_recovery_code: 'Recovery code not recognized. Check your saved copy. If both code and cookie are lost, contact the operator; never send card details or the code.',
          existing_session_present: 'This browser already has a billing session, so the link was not used. Open it in a private window or a different browser profile to restore the other session; the link stays valid until it expires.',
          session_invalid: 'The browser session is invalid or expired. Restore it with your saved recovery code.',
          session_required: 'Restore your billing session with its saved recovery code.',
          recovery_code_required: paidRecoveryPrompt,
          invalid_email: 'Enter a valid email address.',
          email_recovery_unavailable: 'Email recovery is not available yet; your recovery code still works.',
          invalid_email_token: 'That recovery link is invalid, expired or already used. Request a new one or use your recovery code.',
          session_required_for_verification: 'Sign in or restore your session first, then confirm the recovery email link.',
          explicit_recovery_email_consent_required: 'Confirm storing the email only to restore access to your balance.',
          territory_unavailable: 'Paid credit packs are unavailable for this territory. No charge was made.',
          invalid_billing_country: 'Paid credit packs are unavailable for this territory. No charge was made.',
          pack_purchase_pending_operator_review: 'An earlier checkout is still pending; contact support before trying again.',
          pack_checkout_country_mismatch: `Your earlier checkout was started for ${{ AU: 'Australia', NZ: 'New Zealand', US: 'the United States' }[error.originalCountry] || 'a different country'}. If that is wrong, do not pay it. Contact support or try again after it expires. Checkout normally expires after 24 hours, but processing may take longer.`,
          pack_checkout_legacy_country: 'Your earlier checkout has no recorded billing country. Do not pay it. Contact support or try again after it expires. Checkout normally expires after 24 hours, but processing may take longer.',
          pack_checkout_legacy_address: 'Your earlier checkout cannot collect the required billing address. Do not pay it. Contact support or try again after it expires. Checkout normally expires after 24 hours, but processing may take longer.',
          legacy_currency_frozen: legacyMessage,
        };
        if (error.message === 'recovery_code_required') setPaidRecoveryCodeConfigured(false);
        const honestPackMessage = ['territory_unavailable', 'invalid_billing_country', 'pack_purchase_pending_operator_review',
          'pack_checkout_country_mismatch', 'pack_checkout_legacy_country', 'pack_checkout_legacy_address'].includes(error.message);
        const message = honestPackMessage
          ? messages[error.message]
          : error.endpoint === 'pack' && error.message !== 'recovery_code_required'
            ? 'Credit pack checkout is unavailable. Check your eligibility and try again later'
            : messages[error.message] || error.message;
        notice.textContent = `${paidModePrefix(config)}${message}. No automatic paid retry.`;
        if (sheet.open) element('paidSessionStatus').textContent = notice.textContent;
      }
      finally { busy = false; sync(); }
    });
  }
  optIn.addEventListener('change', sync);
  element('paidRecoveryConsent').addEventListener('change', sync);
  element('paidCodeReplaceConsent').addEventListener('change', sync);
  action('paidCreateCode', async () => {
    if (!element('paidCodeReplaceConsent').checked) throw new Error('Explicit code replacement confirmation required.');
    const hadSession = Boolean(csrf);
    await session();
    if (hadSession || element('paidCodeOutput').hidden) {
      showRecoveryCode((await api('recovery-code', { replaceRecoveryCode: true })).recoveryCode);
    }
    await refresh();
  });
  action('paidRevealCode', async () => {
    element('paidNewCode').type = element('paidNewCode').type === 'password' ? 'text' : 'password';
  });
  action('paidCopyCode', async () => {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable. Reveal and save the code privately instead.');
    await navigator.clipboard.writeText(element('paidNewCode').value);
    element('paidSessionStatus').textContent = 'Code copied. Save it in your password manager and clear your clipboard when finished.';
  });
  element('paidCodeSaved').addEventListener('change', sync);
  action('paidConfirmCode', async () => {
    if (!element('paidCodeSaved').checked) {
      throw new Error('Save the new code privately and confirm it is saved first; your old code stays valid until then.');
    }
    await api('recovery-code/confirm', { confirmRecoveryCode: true });
    setPaidRecoveryCodeConfigured(true);
    element('paidNewCode').value = '';
    element('paidCodeOutput').hidden = true;
    element('paidCodeSaved').checked = false;
    await refresh();
    element('paidSessionStatus').textContent = 'New recovery code confirmed; the previous code no longer works.';
  });
  action('paidRestoreSession', async () => {
    const recoveryCode = element('paidRestoreCode').value.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(recoveryCode)) throw new Error('Enter the complete 43-character recovery code.');
    const cfToken = await paidTurnstile();
    if (!cfToken) throw new Error('Security check failed; try again.');
    const restored = await api('restore-session', { restore: true, recoveryCode, cfToken });
    csrf = restored.csrf;
    element('paidRestoreCode').value = '';
    element('paidNewCode').value = '';
    element('paidCodeOutput').hidden = true;
    optIn.checked = false;
    await refresh();
    element('paidSessionStatus').textContent = 'Billing session restored; old browser access was replaced. Keep the same saved code. Debt/cap/revocation are unchanged and spending is not resumed automatically.';
  });
  element('paidRecoveryEmailConsent').addEventListener('change', sync);
  action('paidAttachRecoveryEmail', async () => {
    if (!element('paidRecoveryEmailConsent').checked) {
      throw new Error('Confirm storing the email only to restore access to your balance.');
    }
    await api('recovery-email', { email: element('paidRecoveryEmail').value.trim(), consent: true });
    element('paidRecoveryEmail').value = '';
    element('paidRecoveryEmailConsent').checked = false;
    element('paidSessionStatus').textContent = 'If that email can be used for recovery, a confirmation link is on its way. Open it while signed in to verify; until then it cannot restore your balance.';
    await refresh();
  });
  action('paidRemoveRecoveryEmail', async () => {
    await api('recovery-email/remove', { removeRecoveryEmail: true });
    element('paidSessionStatus').textContent = 'Recovery email removed. Your recovery code still works.';
    await refresh();
  });
  action('paidRequestRecoveryEmailBtn', async () => {
    const cfToken = await paidTurnstile();
    if (!cfToken) throw new Error('Security check failed; try again.');
    await api('recovery-email/request',
      { email: element('paidRequestRecoveryEmail').value.trim(), cfToken });
    element('paidRequestRecoveryEmail').value = '';
    element('paidSessionStatus').textContent = 'If that email is verified for recovery, a single-use link is on its way. Anyone with the link can restore the balance.';
  });
  async function redeemRecoveryEmailLink() {
    if (!recoveryEmailToken) return;
    const cfToken = await paidTurnstile();
    if (!cfToken) throw new Error('Security check failed; try again.');
    const result = await api('recovery-email/redeem', { token: recoveryEmailToken, cfToken });
    recoveryEmailToken = null;
    if (result.verified) {
      element('paidSessionStatus').textContent = `Recovery email ${result.maskedEmail} verified. It can now restore access to your balance.`;
      await refresh();
    } else if (result.restored) {
      csrf = result.csrf;
      optIn.checked = false;
      await refresh();
      element('paidSessionStatus').textContent = 'Balance access restored by email; old browser access was replaced. Save or rotate your recovery code now. Debt/cap/revocation are unchanged.';
    }
  }
  action('paidRedeemRecoveryEmail', redeemRecoveryEmailLink);
  const consent = () => ({ consent: true, consentVersion: config.consentVersion, termsHash: config.termsHash });
  function goToStripe(value) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com' || url.username || url.password) {
      throw new Error('Invalid Stripe checkout URL.');
    }
    window.location.assign(url.href);
  }
  element('paidPackConsent').addEventListener('change', sync);
  element('paidCountry').addEventListener('change', sync);
  action('paidBuyPack', async () => {
    const inviteCode = element('paidInviteCode').value.trim();
    const country = element('paidCountry').value;
    if (!paidCheckoutAvailable(config)) throw new Error('Credit pack checkout is currently unavailable.');
    if (!paidCountryAvailable(country)) {
      throw new Error(country === 'OTHER'
        ? 'Paid credit packs are unavailable for this country. No charge will be made.'
        : 'Select a country before checkout.');
    }
    if (!element('paidPackConsent').checked) {
      throw new Error('Agree to the Terms and Privacy Policy before buying a pack.');
    }
    if (paidPackPurchaseUnderReview) {
      throw new Error('This pack purchase is under review. No additional credits have been added; do not buy again while review is open.');
    }
    element('paidInviteCode').value = '';
    await session();
    if (!element('paidCodeOutput').hidden && !element('paidCodeSaved').checked) {
      throw new Error('Save your private recovery code and confirm it is saved, then click buy again.');
    }
    if (!element('paidCodeOutput').hidden) {
      await api('recovery-code/confirm', { confirmRecoveryCode: true });
      setPaidRecoveryCodeConfigured(true);
      element('paidNewCode').value = '';
      element('paidCodeOutput').hidden = true;
      element('paidCodeSaved').checked = false;
    }
    const cfToken = await paidTurnstile();
    if (!cfToken) throw new Error('Security check failed; try again.');
    const pack = await api('pack', { consent: true,
      consentVersion: config.prepaid.consentVersion,
      termsRevision: config.prepaid.termsRevision, cfToken, country,
      ...(inviteCode ? { inviteCode } : {}) });
    element('paidPackConsent').checked = false;
    goToStripe(pack.url);
  });
  action('paidSetup', async () => {
    if (!optIn.checked) throw new Error('Explicit consent required.');
    await session();
    if (!element('paidCodeOutput').hidden && !element('paidCodeSaved').checked) {
      throw new Error('Save your private recovery code and confirm it is saved, then click payment setup again.');
    }
    if (!element('paidCodeOutput').hidden) {
      await api('recovery-code/confirm', { confirmRecoveryCode: true });
      setPaidRecoveryCodeConfigured(true);
      element('paidNewCode').value = '';
      element('paidCodeOutput').hidden = true;
      element('paidCodeSaved').checked = false;
    }
    const setup = await api('setup', consent());
    goToStripe(setup.url);
  });
  for (const [id, endpoint] of [['paidReplace', 'replacement'], ['paidSettle', 'recovery']]) {
    action(id, async () => {
      if (!element('paidRecoveryConsent').checked) throw new Error('Explicit recovery consent required.');
      const result = await api(endpoint, { ...consent(), ...(endpoint === 'recovery' ? { settleDebt: true } : {}) });
      goToStripe(result.url);
    });
  }
  action('paidResume', async () => {
    if (!optIn.checked) throw new Error('Explicit consent to new spending required.');
    await api('resume', consent());
    element('paidRecoveryConsent').checked = false;
    await refresh();
  });
  action('paidSaveCap', async () => {
    await session();
    await api('cap', { capMicros: paidCapMicros(element('paidCap').value) });
    await refresh();
  });
  action('paidRefresh', async () => { await refresh(); });
  action('paidRevoke', async () => {
    await api('revoke', {});
    optIn.checked = false;
    await refresh();
  });
  action('paidRun', async () => {
    if (!optIn.checked || state !== 'active') throw new Error('Verified consent and payment required.');
    const username = element('usernameInput').value.trim();
    const invalid = validateUsername(username);
    if (invalid) throw new Error(invalid);
    await api('jobs', { sourceId: element('paidSource').value, username, requestKey: crypto.randomUUID() });
    await refresh();
  });
  try {
    config = await api('config');
    notice.textContent = config.reason;
    const prepaidOnly = Boolean(config.prepaid?.enabled) && !config.enabled;
    // Postpaid terms are never shown in prepaid mode (Brief G): set
    // the visible terms before unhiding the panel.
    element('paidTerms').textContent = prepaidOnly
      ? config.prepaid.consentText : config.consentText;
    element('paidTerms').hidden = prepaidOnly;
    element('paidCheckTermsDetails').hidden = prepaidOnly;
    optIn.closest('label').hidden = prepaidOnly;
    if (config.prepaid?.enabled) {
      element('paidPack').hidden = false;
      element('paidInviteLabel').hidden = !config.prepaid.admissionRequired;
      element('paidPackTerms').textContent = config.prepaid.consentText;
      element('paidPackSummary').textContent =
        `USD ${(config.prepaid.packPriceCents / 100).toFixed(2)} = ${config.prepaid.creditsPerPack} credits · capture 1–2 credits · failed capture or screenshot refunded · USD ${(config.prepaid.capCents / 100).toFixed(2)} balance cap · losing the session and recovery methods loses access to the balance.${config.prepaid.admissionRequired && !config.prepaid.admissionEnabled ? ' New admissions are currently unavailable; previously admitted sessions may still buy packs.' : ''}`;
      element('paidBuyPack').textContent =
        `Buy ${config.prepaid.creditsPerPack} credits for USD ${(config.prepaid.packPriceCents / 100).toFixed(2)} with Stripe`;
    }
    paidCaptureEnabled = paidCaptureAvailable(config);
    paidZyteEnabled = config.prepaid?.zyteEnabled === true;
    if (!revealPaidPanelIfEnabled(panel, config)) return;
    sessionEnabled = true;
    element('sessionUnavailable').hidden = true;
    element('sessionControls').hidden = false;
    element('sessionControls').disabled = false;
    optIn.disabled = !config.enabled;
    element('paidControls').hidden = false;
    if (paidCaptureEnabled) updateNotepad();
    if (prepaidOnly) {
      for (const id of ['paidSetup', 'paidCap', 'paidSaveCap', 'paidSource',
        'paidRun', 'paidRevoke', 'paidRecovery']) {
        element(id).hidden = true;
        const label = element(id).closest('label');
        if (label) label.hidden = true;
      }
    }
    if (!config.enabled) {
      element('paidRates').textContent = paidCaptureEnabled
        ? `Prepaid capture is available${paidZyteEnabled ? '' : ' for regular sources only; hard-source capture and screenshots are unavailable'}; postpaid paid checks are disabled.`
        : 'Prepaid capture is currently unavailable; postpaid paid checks are disabled.';
      sync();
      try { await refresh(); }
      catch (error) { if (error.httpStatus !== 401) throw error; }
      // No auto-redeem: a recovery link is used only via the
      // explicit confirm button (or the dedicated /recover page).
      if (recoveryEmailToken) {
        element('paidSessionStatus').textContent =
          'Recovery link received. Use the confirm button to finish; nothing has been redeemed yet.';
        sync();
      }
      return;
    }
    element('paidRates').textContent = `${config.rates.map(rate => `${rate.source} (${rate.mode}, ${rate.ipType || 'supplier-selected'} IP): supplier share up to ${paidUsd(rate.supplierMicros)} + margin ${paidUsd(rate.marginMicros)} per Zyte request, up to ${rate.maxRequests} requests per source`).join('; ')}. Credit ${paidUsd(config.creditMicros)}, collection threshold ${paidUsd(config.thresholdMicros)}, minimum collection ${paidUsd(config.minimumCents * 10000)}. Measured pre-credit domain/window usage is shared equally, not priced from rounded individual dashboard rows or PROBE verdicts. PROBE absorbs its own test, duplicate and error shares.`;
    for (const rate of config.rates) {
      const option = document.createElement('option');
      option.value = rate.sourceId;
      option.textContent = rate.source;
      element('paidSource').append(option);
    }
    sync();
    try { await refresh(); }
    catch (error) { if (error.httpStatus !== 401) throw error; }
    if (recoveryEmailToken && config.prepaid?.enabled) {
      element('paidSessionStatus').textContent =
        'Recovery link received. Use the confirm button to finish; nothing has been redeemed yet.';
      sync();
    }
  } catch (error) {
    notice.textContent = error.message === 'legacy_currency_frozen' ? legacyMessage :
      error.httpStatus === 404 ? 'Paid infrastructure is staging-only. Free scans are unchanged.' : 'Paid infrastructure unavailable. Free scans are unchanged.';
    optIn.disabled = true;
    element('paidControls').hidden = true;
    if (state !== 'legacy_frozen') {
      sessionEnabled = false;
      csrf = undefined;
      element('sessionUnavailable').hidden = false;
      element('sessionControls').hidden = true;
      element('sessionControls').disabled = true;
    }
    sync();
  }
});

/* ── Constants ───────────────────────────────────────────────────────── */
const STATUS_LABEL = {
  found       : 'FOUND',
  not_found   : 'NOT FOUND',
  skipped     : 'SKIPPED',
  deleted     : 'SOURCE REPORTED DELETED/SUSPENDED',
  error       : 'ERROR',
  timeout     : 'TIMEOUT',
  unknown     : 'UNKNOWN',
  manual      : 'MANUAL — NOT CHECKED',
  auth_required: 'LOGIN REQ',
  link        : 'OPEN',
};

const CATEGORY_SHORT = {
  social: 'SOC', developer: 'DEV', gaming: 'GAME', content: 'CONT',
  forum: 'FOR', professional: 'PRO', shopping: 'SHOP', misc: 'MISC',
  intel: 'INT',
};

const REASON_LABEL = {
  requires_authentication: 'Requires login — manual check needed',
  datacenter_ip_blocked: "Blocked from PROBE's server — check this one by hand",
  blocked_http_403: "The site refused PROBE's server (HTTP 403 — access denied)",
  blocked_http_429: 'The site asked PROBE to slow down (HTTP 429 — rate-limited)',
  source_cooldown: "Recently blocked from PROBE's server — skipped briefly to avoid repeated requests",
  title_blocked_pattern: 'Bot-check page detected (Cloudflare or similar)',
  body_blocked_pattern: 'Bot-check content detected (Cloudflare or similar)',
  client_side_check_pending: 'Server skipped — browser will verify directly',
  username_format_incompatible: 'Username format not valid for this platform',
  probe_timeout: 'Site did not respond within 15 seconds',
  body_guard_username_match: 'Username matched on page',
  body_guard_no_username_match: 'Username was not detected in the response',
  site_positive_message: 'Site-specific positive signal matched',
  site_positive_message_missing: 'Required profile signal absent - cannot confirm account',
  site_positive_message_missing_incomplete_body: 'Response ended before the profile signal could be confirmed',
  site_marker_conflict: 'Conflicting account-present and account-missing signals',
  redirect_location_missing: 'Redirect had no destination - account could not be confirmed',
  redirect_location_invalid: 'Redirect destination was invalid',
  redirect_hop_limit: 'Redirect chain exceeded the check limit',
  redirect_requires_follow: 'Redirect alone does not confirm an account',
  redirect_profile_identity_lost: 'Redirect destination no longer identifies the requested profile',
  site_redirect_identity_marker: 'Redirect destination names the requested account',
  redirect_to_site_root: 'Profile URL redirected to the site home page',
  redirect_to_not_found_path: 'Profile URL redirected to a not-found page',
  redirect_bot_challenge: 'Redirected to a bot-check page',
  body_authentication_required: 'Page requires authentication - account existence is unclear',
  body_rate_limited: 'Page reports rate limiting',
  site_auth_redirect_found: 'Source-specific login redirect treated as an account-present signal',
  site_auth_redirect_not_found: 'Source-specific login redirect treated as an account-missing signal',
  control_probe_also_found: 'A made-up username also appeared present on this source, so this result could not be confirmed — manual check needed',
  adapter_json_positive: "The site's data feed showed the account exists (JSON evidence matched)",
  adapter_json_negative: "The site's data feed showed the account does not exist (JSON evidence matched)",
  adapter_predicate_conflict: "Conflicting evidence in the site's data feed (JSON)",
  adapter_json_inconclusive: "The site's data feed did not show whether the account exists (JSON inconclusive)",
  adapter_json_invalid: 'The site returned incomplete or invalid data (JSON)',
  adapter_head_without_body_evidence: 'Header-only reply gave no evidence about the account',
  adapter_head_expected_status: 'Header-only reply matched the verified status for this site',
  adapter_head_status_unexpected: 'Header-only reply did not match the verified status for this site',
  stackexchange_exact_display_name: 'One user has exactly this display name (display names are not unique handles)',
  stackexchange_no_exact_display_name: 'No user has exactly this display name',
  stackexchange_multiple_exact_matches: 'Several users have exactly this display name, so none is picked',
  stackexchange_results_truncated: 'Too many partial matches to check them all',
  stackexchange_quota_exceeded: 'Stack Exchange API quota or rate limit reached',
  stackexchange_api_error: 'Stack Exchange API did not give a usable answer',
  stackexchange_response_invalid: 'Stack Exchange API reply was incomplete or invalid',
  instagram_profile_identity_unconfirmed: 'Instagram did not confirm that this page belongs to the requested username.',
  instagram_absence_unconfirmed: 'Instagram did not confirm whether this account is absent.',
  wikipedia_local_account_match: 'English Wikipedia local account confirmed; this does not establish a user page',
  wikipedia_local_account_missing: 'No English Wikipedia local account was reported',
  wikipedia_local_account_inconclusive: 'English Wikipedia local account could not be confirmed',
  wikimedia_global_account_match: 'Wikimedia global account confirmed; this does not establish a user page',
  wikimedia_global_account_missing: 'No Wikimedia global account was reported',
  wikimedia_global_account_inconclusive: 'Wikimedia global account could not be confirmed',
  invalid_source_request: 'Source request configuration could not be used',
  site_expected_status: 'Expected status matched; no missing or blocked pattern was reported',
  site_status_code_200: 'HTTP 200 matched; no missing or blocked pattern was reported',
  site_redirect_found: 'Source-specific redirect treated as an account-present signal',
  skip_body_check_enabled: 'HTTP 200 matched; username body check was skipped',
  username_present_in_body: 'Username explicitly present in page content',
  username_missing_in_body: 'Username missing from expected page content',
  title_not_found_pattern: 'Page title indicates account not found',
  body_not_found_pattern: 'Page content indicates account not found',
  body_deleted_pattern: 'Page content indicates a deleted or suspended account',
  redirect_auth_login: 'Redirected to login or auth flow',
  redirect_reachable: 'Profile URL remained reachable after redirect',
  title_blocked_pattern: 'Bot-check page detected (Cloudflare or similar)',
  body_blocked_pattern: 'Bot-check content detected (Cloudflare or similar)',
  browser_fallback: 'Resolved after browser rendering',
  site_specific_not_found_status: 'Site returned a known not-found status',
  http_404: 'Profile page not found (HTTP 404)',
  http_410: 'Profile page gone (HTTP 410)',
  site_error_message: 'Site-specific missing-account message matched',
  request_timeout: 'Request timed out',
  request_error: 'Request failed',
  inconclusive_result: 'Automatic check was inconclusive',
  gravatar_profile_found: 'Public Gravatar data appears available',
  gravatar_profile_not_found: 'No public Gravatar profile was found',
  gravatar_inconclusive: 'Gravatar response was inconclusive',
  domain_mx_present: 'Mail exchange records were found for this domain',
  domain_mx_missing: 'No mail exchange records were detected for this domain',
  manual_breach_lookup: 'Open a breach search for this email',
  manual_search_pivot: 'Open a web search for this email (search pivot)',
  manual_intel_pivot: 'Open a deeper investigation link (intel pivot)',
  hibp_page_pwned: 'Breach page indicates exposure',
  hibp_page_no_pwnage: 'Breach page indicates no known pwnage',
  hibp_page_inconclusive: 'Breach page could not be classified automatically',
  duckduckgo_email_hits: 'DuckDuckGo found indexed references',
  duckduckgo_email_no_hits: 'DuckDuckGo returned no strong indexed references',
  bing_email_hits: 'Bing found indexed references',
  bing_email_no_hits: 'Bing returned no strong indexed references',
  github_email_hits: 'GitHub search found indexed references',
  github_email_no_hits: 'GitHub search returned no strong indexed references',
  email_source_inconclusive: 'Email source response was inconclusive',
  name_results_pattern_matched: 'People-finder page matched result signals',
  name_no_results_message: 'People-finder page matched no-result signals',
  name_search_inconclusive: 'People-finder source was inconclusive',
  phone_format_valid: 'Phone format appears valid',
  phone_format_unknown: 'Phone format could not be fully validated',
  phone_search_hits: 'Indexed references were found for this phone number',
  phone_search_no_hits: 'No strong indexed phone references were detected',
  domain_dns_present: 'Domain DNS records were detected',
  domain_dns_missing: 'Domain DNS records were not detected',
  domain_https_reachable: 'HTTPS endpoint responded',
  domain_http_only: 'Only HTTP endpoint responded',
  domain_unreachable: 'Domain web endpoint was not reachable',
  crtsh_hits: 'Certificate transparency records were detected',
  crtsh_no_hits: 'No certificate transparency records were detected',
  cloudflare_or_challenge_detected: 'Challenge or protection page detected',
  http_fallback_results_pattern: 'HTTP fallback found expected result patterns',
  http_fallback_no_results: 'HTTP fallback found explicit no-result signals',
  http_fallback_not_found: 'HTTP fallback returned not-found status',
};

/* ── State ───────────────────────────────────────────────────────────── */
let results       = [];   // all result objects from this scan
let manualResults = [];   // undetectable sites routed to manual panel
let evtSource     = null; // kept for cancelScan compat — not used in static mode
let activeFilter  = 'all';
let foundOnly     = true;
let scanActive    = false;
let scanTotal     = 0;
let scanPlannedTotal = 0;
let scanManualPlanned = null;
let plannedManualTotal = null;
let foundInsertIdx = 0;   // grid insertion cursor for found/deleted cards
let manualOpen    = false;
let currentMode   = 'username'; // 'username' | 'email' | 'phone' | 'domain'
let quickCheckTimer = null;
let quickCheckAbort = null;
let caseEvents = [];
let pinnedItems = [];       // cards pinned to case notepad
let captures    = {};       // { [url]: { metadata, screenshot, mimeType } }
let currentCaseId = null;
let caseStorageWarning = '';
let analystState = { analystVersion: 3, requirement: null, actions: [], ach: emptyAchState(),
  caseHandling: null, caseHandlingNote: '', clusters: [], nextProbeTasks: [],
  nextProbeDismissals: [], clusterSuggestionDismissals: [], pivotLeadReviews: [] };
let analystBaselineRequirement = null;
let analystBaselineAch = null;
let analystBaselineState = null;
let analystCorruptRaw = null;

function localId(prefix = 'local') {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return `${prefix}-${globalThis.crypto.randomUUID()}`;
    }
  } catch (_) {}
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function ensureCurrentCaseId() {
  if (!currentCaseId) {
    try { currentCaseId = localStorage.getItem('probe_case_id') || localId('case'); }
    catch (_) { currentCaseId = localId('case'); }
  }
  try { localStorage.setItem('probe_case_id', currentCaseId); } catch (_) {}
  return currentCaseId;
}

function ensurePinId(pin) {
  if (!pin.localId) pin.localId = localId('pin');
  return pin.localId;
}

function showCaseWarning(message) {
  caseStorageWarning = String(message || '');
  const warning = typeof $ === 'function' ? $('npCaseWarning') : null;
  if (warning) {
    warning.textContent = caseStorageWarning === 'Not saved in this browser — export your case bundle.'
      ? 'Not saved in this browser — export your case file (case bundle).' : caseStorageWarning;
    warning.style.display = caseStorageWarning ? '' : 'none';
  }
}

/* Pin + capture persistence (IndexedDB, client-side only). */
const PIN_RETENTION_DAYS = 90;
const CAPTURE_PER_ITEM_CAP_BYTES = 2 * 1024 * 1024;
const CAPTURE_TOTAL_CAP_BYTES = 25 * 1024 * 1024;
function captureBytes(c) {
  return (c.screenshot ? c.screenshot.length : 0) + JSON.stringify(c.metadata || {}).length;
}
function planEviction(records, incomingBytes, totalCap = CAPTURE_TOTAL_CAP_BYTES) {
  const sorted = [...records].filter(r => r.screenshot && !r.screenshotEvicted)
    .sort((a, b) => (a.capturedAt || 0) - (b.capturedAt || 0));
  let total = records.reduce((sum, r) => sum + (r.bytes || captureBytes(r)), 0) + incomingBytes;
  const evict = [];
  for (const r of sorted) {
    if (total <= totalCap) break;
    evict.push(r.url); total -= (r.screenshot ? r.screenshot.length : 0);
  }
  return evict;
}
const pinStore = (() => {
  let dbPromise = null;
  function open() {
    if (!window.indexedDB) return Promise.reject(new Error('indexeddb_unavailable'));
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('probe-case', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('pins', { keyPath: 'key' });
        req.result.createObjectStore('captures', { keyPath: 'url' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const pinKey = pin => {
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    pin.key = pin.localId;
    return pin.key;
  };
  return {
    async putPin(pin) {
      if (typeof ensurePinId === 'function') ensurePinId(pin);
      else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      try {
        await tx('pins', 'readwrite', st => st.put({ ...pin, key: pinKey(pin), pinnedAt: pin.pinnedAt || Date.now() }));
        return { ok: true };
      } catch (error) {
        caseStorageWarning = 'Not saved in this browser — export your case file (case bundle).';
        showCaseWarning(caseStorageWarning);
        return { ok: false, error };
      }
    },
    async deletePin(pin) {
      try {
        await tx('pins', 'readwrite', st => st.delete(pin.key || pin.localId || pin.id));
        return { ok: true };
      } catch (error) {
        caseStorageWarning = 'Not saved in this browser — export your case file (case bundle).';
        showCaseWarning(caseStorageWarning);
        return { ok: false, error };
      }
    },
    async migrateLegacyPin(pin) {
      ensurePinId(pin);
      pin.key = pin.localId;
      try {
        await tx('pins', 'readwrite', st => {
          if (pin.legacyKey && pin.legacyKey !== pin.localId) st.delete(pin.legacyKey);
          st.put({ ...pin, key: pin.localId, pinnedAt: pin.pinnedAt || Date.now() });
        });
        return { ok: true };
      } catch (error) {
        showCaseWarning('Not saved in this browser — export your case file (case bundle).');
        return { ok: false, error };
      }
    },
    async putCapture(url, capture, onTooLarge) {
      ensureCurrentCaseId();
      if (!capture.captureId) capture.captureId = localId('capture');
      try {
        const record = { url, metadata: capture.metadata || {}, mimeType: capture.mimeType || '',
          captureId: capture.captureId,
          capturedAt: Date.parse(capture.metadata?.capturedAt) || Date.now(),
          screenshot: capture.screenshot || '', screenshotEvicted: !!capture.screenshotEvicted };
          const recordMime = safeImageMime(record.mimeType);
          if (!recordMime) record.mimeType = '';
          if (record.screenshot && (!recordMime || !validBase64(record.screenshot))) {
            record.screenshot = '';
            record.screenshotEvicted = true;
            capture.screenshot = '';
            capture.screenshotEvicted = true;
          }
        if (record.screenshot.length > CAPTURE_PER_ITEM_CAP_BYTES) {
          record.screenshot = ''; record.screenshotEvicted = true;
          if (onTooLarge) onTooLarge();
        }
        record.bytes = captureBytes(record);
        const existing = await tx('captures', 'readonly', st => st.getAll()) || [];
        const others = existing.filter(r => r.url !== url);
        for (const evictUrl of planEviction(others, record.bytes)) {
          const old = others.find(r => r.url === evictUrl);
          if (old) { old.screenshot = ''; old.screenshotEvicted = true; old.bytes = captureBytes(old);
            if (captures[evictUrl]) captures[evictUrl].screenshotEvicted = true;
            await tx('captures', 'readwrite', st => st.put(old)); }
        }
        try { await tx('captures', 'readwrite', st => st.put(record)); }
        catch (e) {
          if (e && e.name === 'QuotaExceededError') {
            record.screenshot = ''; record.screenshotEvicted = true; record.bytes = captureBytes(record);
            await tx('captures', 'readwrite', st => st.put(record));
            if (onTooLarge) onTooLarge();
            capture.screenshot = '';
            capture.screenshotEvicted = true;
              caseStorageWarning = 'Not saved in this browser — export your case file (case bundle).';
              showCaseWarning(caseStorageWarning);
              return { ok: true, screenshotEvicted: true };
            } else throw e;
        }
        return { ok: true, screenshotEvicted: record.screenshotEvicted };
      } catch (_) { /* persistence failure never fails a capture */ }
        caseStorageWarning = 'Not saved in this browser — export your case file (case bundle).';
        showCaseWarning(caseStorageWarning);
        return { ok: false, screenshotEvicted: !!capture.screenshotEvicted };
    },
    async deleteCapture(url) {
      try { await tx('captures', 'readwrite', st => st.delete(url)); } catch (_) {}
    },
    async loadAll() {
      const cutoff = Date.now() - PIN_RETENTION_DAYS * 86400000;
      const pins = await tx('pins', 'readonly', st => st.getAll()) || [];
      const caps = await tx('captures', 'readonly', st => st.getAll()) || [];
      for (const pin of pins) if ((pin.pinnedAt || 0) < cutoff) await this.deletePin(pin);
      for (const cap of caps) if ((cap.capturedAt || 0) < cutoff) await this.deleteCapture(cap.url);
      return { pins: pins.filter(p => (p.pinnedAt || 0) >= cutoff),
        captures: caps.filter(c => (c.capturedAt || 0) >= cutoff) };
    },
    async clearAll() {
      try { await tx('pins', 'readwrite', st => st.clear()); } catch (_) {}
      try { await tx('captures', 'readwrite', st => st.clear()); } catch (_) {}
    },
  };
})();
async function restorePins() {
  try {
    const { pins, captures: caps } = await pinStore.loadAll();
    for (const pin of pins) {
      const legacyKey = pin.key && pin.key !== pin.localId ? pin.key : null;
      pin.legacyKey = legacyKey;
      if (typeof pin.confidence === 'number') {
        pin.confidenceKind = 'uncalibrated_evidence_strength_bucket';
        Object.assign(pin, exportEvidenceBridge(pin, null, Boolean(exportCalibration(pin.calibration, pin.status))));
      }
      if (typeof pin.provenance?.decision?.confidence === 'number') {
        pin.provenance.decision.confidenceKind = 'uncalibrated_evidence_strength_bucket';
        const sameDecision = pin.provenance.decision.status === pin.status &&
          pin.provenance.decision.reasonCodes?.[0] === pin.reasonCodes?.[0];
        Object.assign(pin.provenance.decision, exportEvidenceBridge(pin.provenance.decision, sameDecision ? pin : null,
          sameDecision && Boolean(exportCalibration(pin.calibration, pin.status)), sameDecision ? null : pin));
      }
      if (typeof ensurePinId === 'function') ensurePinId(pin);
      else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      pin.key = pin.localId;
      if (typeof sanitiseAnalystClusterRef === 'function') {
        pin.analystCluster = sanitiseAnalystClusterRef(pin.analystCluster);
      }
      if (typeof sanitiseAnalystHandling === 'function') {
        pin.analystHandling = sanitiseAnalystHandling(pin.analystHandling);
        pin.analystHandlingNote = pin.analystHandling === 'share_with_conditions'
          && typeof pin.analystHandlingNote === 'string'
          ? stripControls(pin.analystHandlingNote, 500).trim().slice(0, 500) : '';
      }
      if (!pinnedItems.some(existing => existing.localId === pin.localId)) pinnedItems.push(pin);
      await pinStore.migrateLegacyPin(pin);
    }
    for (const c of caps) {
      const captureId = c.captureId || localId('capture');
      captures[c.url] = {
      metadata: c.metadata || {}, screenshot: c.screenshot || '', mimeType: c.mimeType || '',
      captureId, screenshotEvicted: !!c.screenshotEvicted,
      capturedAt: c.capturedAt || null,
      };
      if (!c.captureId) pinStore.putCapture(c.url, captures[c.url]);
    }
    updateNotepad();
  } catch (_) {
    showCaseWarning('Saved items and page copies (pins and captures) could not be restored. Browser storage may be unavailable.');
  }
}
document.addEventListener('DOMContentLoaded', restorePins);

let lastScannedTarget = ''; // current dork panel target
let activeDorkEngine  = 'google'; // active tab in dork panel
let activePivotMode = 'email';
let dorkResults = [];
let dorkProvider = '';
const dorkResultsCache = new Map();
let dorkSearchGeneration = 0;
let activeStatusFilter = null; // null = no filter, else a status string

/* ── Turnstile state ─────────────────────────────────────────────────── */
const TURNSTILE_SITEKEY = '0x4AAAAAADFTcr011fUWBkXS';
const TURNSTILE_ACTIONS = { scan: 'scan', contact: 'contact', report: 'report', paid: 'paid', paidSession: 'paid', aux: 'aux', publicData: 'aux', domainData: 'aux' };
let turnstileSitekeyPromise;

function loadTurnstileSitekey() {
  if (!turnstileSitekeyPromise) {
    turnstileSitekeyPromise = Promise.resolve().then(() => fetch('/api/public-config', {
      cache: 'no-store', signal: AbortSignal.timeout(2500),
    })).then(response => {
      if (!response.ok) throw new Error('Public config request failed');
      return response.json();
    }).then(config => {
      if (typeof config.turnstileSitekey !== 'string' || !config.turnstileSitekey.trim()) {
        throw new Error('Public config sitekey is missing');
      }
      return config.turnstileSitekey;
    }).catch(() => {
      console.warn('[turnstile] public config unavailable; using the production sitekey fallback.');
      return TURNSTILE_SITEKEY;
    });
  }
  return turnstileSitekeyPromise;
}

// Per-surface widget state: token from the callback, widget handle (for
// reset()), mount/error status, and the shared in-flight token wait.
const _ts = {
  scan   : { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  contact: { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  report : { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  paid   : { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  paidSession: { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  aux    : { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  publicData: { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
  domainData: { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
};

// Mounts the widget for `surface` into
// `containerId` the first time it's needed, rather than at page load, so
// visitors aren't shown a verification box before they've interacted with
// that form. `theme: 'light'` keeps it on a plain white card matching the
// page background instead of following OS dark mode. `size: 'flexible'`
// is only used for the narrow contact/report containers — the scan
// widget's container is full-width so it uses the default 'normal' size
// (flexible mode occasionally fails to render if the container's width
// isn't fully resolved yet at render time). `error-callback` logs to the
// console so a silent widget failure isn't mistaken for "still waiting".
// `action` is cross-checked server-side against siteverify's response.
function mountTurnstile(surface, containerId, sitekey) {
  const state = _ts[surface];
  if (state.rendered) return;
  const container = document.getElementById(containerId);
  if (!container || !window.turnstile) return;
  state.widgetId = window.turnstile.render(container, {
    sitekey             : sitekey,
    action              : TURNSTILE_ACTIONS[surface] || surface,
    callback            : (token) => { state.token = token; },
    'expired-callback'  : ()      => { state.token = null; },
    'error-callback'    : (code)  => { console.error(`[turnstile] widget error on "${surface}":`, code); state.token = null; state.error = true; },
    appearance          : 'interaction-only',
    theme               : 'light',
    size                : surface === 'scan' ? 'normal' : 'flexible',
  });
  if (state.widgetId == null) throw new Error('Turnstile did not return a widget ID');
  state.rendered = true;
}

// Ensures window.turnstile is loaded, mounts (if needed) the widget for
// `surface`, waits up to 60 seconds for a token — giving the user time to complete
// an interactive challenge if Cloudflare decides to show one — then
// returns it. Overlapping waits share the challenge; the next attempt resets it.
function acquireTurnstileToken(surface, containerId) {
  const state = _ts[surface];
  if (state.inFlight) return state.inFlight;
  state.error = false;
  state.loadFailed = false;
  const container = document.getElementById(containerId);
  state.inFlight = (async () => {
    let polls = 0;
    const deadline = Date.now() + 60000;
    const loadDeadline = Date.now() + 10000;
    container?.classList.add('turnstile-active');
    container?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    const sitekeyPromise = loadTurnstileSitekey();
    while (polls < 100 && Date.now() < loadDeadline && !window.turnstile) {
      await new Promise(r => setTimeout(r, 100));
      polls++;
    }
    if (!window.turnstile || !container) return '';
    if (state.rendered && window.turnstile && state.widgetId !== null) {
      state.token = null;
      window.turnstile.reset(state.widgetId);
    } else {
      const sitekey = await sitekeyPromise;
      if (Date.now() >= deadline) return '';
      mountTurnstile(surface, containerId, sitekey);
    }
    if (!state.rendered) return '';
    while (polls < 600 && Date.now() < deadline && !state.token && !state.error) {
      await new Promise(r => setTimeout(r, 100));
      polls++;
    }
    return state.error ? '' : state.token || '';
  })().catch(error => {
    console.error(`[turnstile] unable to mount or reset widget on "${surface}":`, error);
    return '';
  }).then(token => {
    state.loadFailed = state.error;
    if (surface === 'scan' && state.loadFailed) {
      const error = document.getElementById('searchError');
      if (error) {
        error.textContent = 'The security check could not load. Please retry or refresh the page.';
        error.style.display = 'block';
      }
    }
    if (!token && state.rendered && state.widgetId !== null) {
      try { window.turnstile?.reset(state.widgetId); } catch (_) {
        try { window.turnstile?.remove(state.widgetId); } catch (_) {}
        state.widgetId = null;
        state.rendered = false;
      }
    }
    return token;
  }).finally(() => {
    state.token = null;
    state.error = false;
    container?.classList.remove('turnstile-active');
    state.inFlight = null;
  });
  return state.inFlight;
}
/* ── DOM refs ────────────────────────────────────────────────────────── */
const $  = (id) => document.getElementById(id);
const usernameInput     = $('usernameInput');
const scanBtn           = $('scanBtn');
const bulkScanStatus    = $('bulkScanStatus');
const includeEngineSourcesToggle = $('includeEngineSources');
const quickChecks       = $('quickChecks');
const searchError       = $('searchError');
const scanProgressSec   = $('scanProgressSection');
const resultsSec        = $('resultsSection');
const progressBarFill   = $('progressBarFill');
const progressStatus    = $('progressStatus');
const currentUsername   = $('currentUsername');
const cancelBtn         = $('cancelBtn');
const statChecked       = $('statChecked');
const statTotal         = $('statTotal');
const statFound         = $('statFound');
const statBlocked       = $('statBlocked');
const statNotFound      = $('statNotFound');
const statSkipped       = $('statSkipped');
const statError         = $('statError');
const statUnknown       = $('statUnknown');
const statManual        = $('statManual');
const statAutomatic     = $('statAutomatic');
const statAuthRequired  = $('statAuthRequired');
const statOther         = $('statOther');
const resultsGrid       = $('resultsGrid');
const foundOnlyToggle   = $('foundOnlyToggle');
const platformsGrid     = $('platformsGrid');
const manualCheckPanel  = $('manualCheckPanel');
const manualCheckBody   = $('manualCheckBody');
const manualCheckCount  = $('manualCheckCount');
const manualLinksList   = $('manualLinksList');
const manualChevron     = $('manualChevron');
const manualCheckToggle = $('manualCheckToggle');
const caseTimeline      = $('caseTimeline');
const evidencePanel     = $('evidencePanel');
const filterCategories  = $('filterCategories');
const hamburger         = $('hamburger');
const navMenu           = $('navMenu');
const researchToggle    = $('researchToggle');
const researchBody      = $('researchBody');
let bulkScan = null;

function parseBulkUsernames(value) {
  const usernames = [];
  const seen = new Set();
  const entries = String(value || '').split(',').map(username => username.trim()).filter(Boolean);
  if (entries.length > 3) return { usernames: [], error: 'Up to 3 usernames at a time — remove one and scan again.' };
  for (const username of entries) {
    const key = username.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      usernames.push(username);
    }
  }
  if (!usernames.length) return { usernames: [], error: validateUsername('') };
  const invalid = usernames.find(username => validateUsername(username));
  if (invalid) return { usernames: [], error: `${invalid}: ${validateUsername(invalid)}` };
  return { usernames, error: '' };
}

function finishBulkSearch() {
  if (!bulkScan) return;
  const completed = bulkScan;
  bulkScan = null;
  const total = Math.max(scanPlannedTotal, completed.batches.reduce((sum, batch) => sum + batch.total, 0));
  if (bulkScanStatus) {
    bulkScanStatus.textContent = `Searched ${completed.batches.length} usernames; ${automaticSummary(results, plannedManualTotal === null ? null : total - plannedManualTotal)} · ${manualSummary(results, plannedManualTotal)} (${total} total planned).`;
  }
  updateStats(completed.batches.reduce((sum, batch) => sum + batch.done, 0), total);
  populateManualPanel(completed.batches);
}

function retainPartialBulkBatch() {
  if (!bulkScan || bulkScan.startIndex === undefined || bulkScan.index >= bulkScan.usernames.length) return;
  const partial = results.slice(bulkScan.startIndex);
  if (partial.length) {
    bulkScan.batches.push({
      username: bulkScan.usernames[bulkScan.index],
      results: partial,
      done: partial.length,
      total: scanTotal || partial.length,
      manualPlanned: scanManualPlanned,
    });
  }
}

async function beginBulkSearch(usernames) {
  if (scanActive || !usernames.length || usernames.length > 3) return;
  bulkScan = { usernames, index: 0, batches: [] };
  if (bulkScanStatus) bulkScanStatus.textContent = `Searching 1 of ${usernames.length}: @${usernames[0]}`;
  scanBtn.disabled = true;
  const token = await acquireTurnstileToken('scan', 'turnstileContainer');
  scanBtn.disabled = false;
  if (!bulkScan) return;
  if (_ts.scan.loadFailed) {
    bulkScan = null;
    if (bulkScanStatus) bulkScanStatus.textContent = '';
    return;
  }
  startScan(usernames[0], token);
}

function setResearchOpen(open) {
  if (!researchToggle || !researchBody) return;
  researchToggle.setAttribute('aria-expanded', String(open));
  researchBody.classList.toggle('open', open);
  researchBody.inert = !open;
}

function statusBadgeHtml(status) {
  const label = statusText(status);
  const help = status === 'deleted' ? 'The source page reported deleted or suspended at check time; this is not proof of deletion.' : label;
  return `<span class="status-badge ${escHtml(status || 'unknown')}" role="img" aria-label="${escHtml(help)}" title="${escHtml(help)}">${escHtml(label)}</span>`;
}

function statusText(status) {
  return STATUS_LABEL[status] || String(status || 'unknown').toUpperCase();
}

function categoryBadgeHtml(category = 'misc') {
  const label = String(category);
  const short = CATEGORY_SHORT[label] || label.slice(0, 4).toUpperCase();
  return `<span class="category-badge" title="${escHtml(label)}" aria-label="${escHtml(label)}">${escHtml(short)}</span>`;
}

function cardHeadingHtml(result) {
  return `<div class="card-heading">${statusBadgeHtml(result.status)}<div class="site-name" title="${escHtml(result.name)}">${escHtml(result.name)}</div></div>`;
}

function setScanAction(done) {
  cancelBtn.textContent = done ? '✓' : '✕';
  const label = done ? 'Done - return to search' : 'Cancel scan';
  cancelBtn.setAttribute('aria-label', label);
  cancelBtn.title = label;
  cancelBtn.classList.toggle('btn-done', done);
}
const dorkTabs          = $('dorkTabs');
const dorkResultsList   = $('dorkResultsList');
const dorkStatus        = $('dorkStatus');
const dorkSearchBtn     = $('dorkSearchBtn');
const searchHint        = $('searchHint');

function saveCaseNotes(html) {
  const saved = sanitizeRichHtml(html);
  if (saved === null) {
    showCaseWarning('Notes exceed 100 KiB after formatting and were not saved in this browser. Export your case file (case bundle) or shorten the notes.');
    return false;
  }
  const previous = localStorage.getItem('probe_case_content');
  if (previous && sanitizeRichHtml(previous) === null &&
      !window.confirm('Previously saved notes exceed 100 KiB and could not be loaded. Replace those saved notes with the current editor contents? The previous notes will be lost. Cancel to keep them.')) {
    showCaseWarning('Previously saved oversized notes are preserved. Current notes were not saved. Export the current case file (case bundle) before leaving.');
    return false;
  }
  localStorage.setItem('probe_case_content', saved);
  return true;
}

function humanizeReasons(reasonCodes = [], status) {
  return reasonCodes.map(code => code === 'site_positive_message' && status !== 'found'
    ? 'Required account-present marker was not found'
    : REASON_LABEL[code] || code.replace(/_/g, ' '));
}

const STATUS_EVIDENCE_NOTE = "Evidence concerns this source's status only. It does not show that accounts belong to the same person.";
const STATUS_BUCKET_NOTE = 'Numeric confidence values are uncalibrated evidence-strength buckets, not probabilities.';

function signalDescription(result) {
  const reason = typeof result.evidenceStrengthReason === 'string' ? result.evidenceStrengthReason : '';
  const codes = Array.isArray(result.reasonCodes) ? result.reasonCodes : [];
  if (result.status === 'unknown' && codes.includes('instagram_profile_identity_unconfirmed'))
    return REASON_LABEL.instagram_profile_identity_unconfirmed;
  if (result.status === 'unknown' && codes.includes('instagram_absence_unconfirmed'))
    return REASON_LABEL.instagram_absence_unconfirmed;
  if (result.status === 'unknown' && result.name === 'Wikipedia')
    return REASON_LABEL.wikipedia_local_account_inconclusive;
  if (result.status === 'unknown' && result.name === 'Meta-Wiki (Wikimedia)')
    return REASON_LABEL.wikimedia_global_account_inconclusive;
  const weakFound = result.status === 'found' && result.evidenceStrengthBucket !== 'strong' && codes.some(code =>
    ['site_expected_status', 'site_status_code_200', 'skip_body_check_enabled', 'adapter_head_expected_status',
      'site_error_message_absent', 'site_not_found_marker_absent'].includes(code));
  const signal = reason || humanizeReasons(codes, result.status)[0] || '';
  return signal + (weakFound ? `${signal ? ' ' : ''}This alone does not confirm an account.` : '');
}

function isManualLane(result) {
  return result.lane === 'manual' || (!result.lane && result.status === 'manual');
}

function manualCounts(items) {
  const manual = items.filter(isManualLane);
  const counts = { total: manual.length, attempted: 0, found: 0, blocked: 0, unknown: 0, prohibited: 0, deadline: 0, robotsUnverified: 0, notAttempted: 0 };
  for (const result of manual) {
    if (result.attempted === true) {
      counts.attempted++;
      counts[['found', 'blocked'].includes(result.status) ? result.status : 'unknown']++;
    } else {
      const reason = typeof result.reason === 'string' ? result.reason.toLowerCase() : '';
      const codes = Array.isArray(result.reasonCodes) ? result.reasonCodes : [];
      const legacyProhibited = !result.outcome && (
        codes.includes('not_attempted_prohibited') ||
        /^(?:prohibited|disallowed|not permitted|forbidden)\b/.test(reason) ||
        /\b(?:terms|policy|rules|automation|automated requests?|robots\.txt)\s+(?:explicitly\s+)?(?:prohibit(?:s|ed)?|disallow(?:s|ed)?|forbid(?:s|den)?)\b/.test(reason));
      if (result.outcome === 'not_attempted_prohibited' || legacyProhibited) counts.prohibited++;
      else if (result.outcome === 'not_attempted_deadline' || (!result.outcome && /\bdeadline\b/.test(reason))) counts.deadline++;
      else if (result.outcome === 'not_attempted_robots_unverified') counts.robotsUnverified++;
      else counts.notAttempted++;
    }
  }
  return counts;
}

function manualSummary(items, planned = null) {
  const c = manualCounts(items);
  return `Manual-attempted ${c.attempted}/${planned ?? c.total}: found ${c.found} · blocked ${c.blocked} · unknown ${c.unknown} · not attempted (prohibited) ${c.prohibited}`
    + (c.deadline ? ` · not attempted (deadline) ${c.deadline}` : '')
    + (c.robotsUnverified ? ` · not attempted (robots unverified) ${c.robotsUnverified}` : '')
    + (c.notAttempted ? ` · not attempted (other) ${c.notAttempted}` : '');
}

function compactManualSummary(items, planned = null) {
  const c = manualCounts(items);
  return `Manual attempted ${c.attempted}/${planned ?? c.total} · ${c.found} found · ${c.blocked} blocked · ${c.unknown} unknown · ${c.prohibited} prohibited`
    + (c.deadline ? ` · ${c.deadline} deadline` : '')
    + (c.robotsUnverified ? ` · ${c.robotsUnverified} robots unverified` : '')
    + (c.notAttempted ? ` · ${c.notAttempted} not attempted (other)` : '');
}

function automaticSummary(items, planned = null) {
  const automatic = items.filter(result => !isManualLane(result));
  const count = status => automatic.filter(result => result.status === status).length;
  const found = count('found'), notFound = count('not_found'), unknown = count('unknown'), blocked = count('blocked');
  const other = automatic.length - found - notFound - unknown - blocked;
  return `Found ${found} · Not found ${notFound} · Unknown ${unknown} · Blocked ${blocked} (of ${planned ?? automatic.length} automatic${planned !== null && planned !== automatic.length ? ' planned' : ''})`
    + (other ? ` · Other ${other}` : '');
}

function statusEvidenceStrength(result) {
  if (['strong', 'moderate', 'weak', 'none'].includes(result.evidenceStrengthBucket) && result.evidenceStrengthReason) {
    return `${result.evidenceStrengthBucket} — ${result.evidenceStrengthReason}`;
  }
  const reasons = Array.isArray(result.reasonCodes) ? result.reasonCodes : [];
  if (result.status === 'unknown' || result.status === 'skipped' || result.status === 'error') return 'Cannot decide';
  if (reasons.some(code => ['site_auth_redirect_found', 'site_auth_redirect_not_found', 'site_redirect_found'].includes(code))) return 'Redirect signal';
  if (result.status === 'found') {
    if (reasons.includes('site_expected_status')) return 'Expected-status signal';
    if (reasons.some(code => ['site_status_code_200', 'skip_body_check_enabled', 'adapter_head_expected_status'].includes(code))) return 'Status-only signal';
    if (reasons.some(code => ['site_positive_message', 'adapter_json_positive', 'username_present_in_body',
      'body_guard_username_match', 'engine_json_identity_match', 'engine_exact_member_link'].includes(code))) return 'Positive account signal';
  }
  return 'See reasons';
}

function pushCaseEvent(message, kind = 'info') {
  caseEvents.unshift({
    at: new Date().toISOString(),
    message,
    kind,
  });
  if (!caseTimeline) return;
  caseTimeline.innerHTML = caseEvents.slice(0, 25).map(evt => {
    const time = new Date(evt.at).toLocaleTimeString();
    return `<div class="case-event ${escHtml(evt.kind)}"><span class="case-time">${escHtml(time)}</span><span>${escHtml(evt.message)}</span></div>`;
  }).join('');
}

function renderEvidenceForResult(index) {
  if (!evidencePanel) return;
  const r = results[index];
  if (!r) {
    evidencePanel.textContent = 'Select a result card to see the evidence behind it.';
    return;
  }

  const reasons = humanizeReasons(Array.isArray(r.reasonCodes) ? r.reasonCodes : [], r.status);
  if (r.formatReason) reasons.push(r.formatReason);
  const lines = [
    `Source: ${r.name}`,
    `Result (status): ${r.status}`,
    ...(typeof r.confidence === 'number' || r.evidenceStrengthBucket ? [
      `Status evidence: ${statusEvidenceStrength(r)}`,
      STATUS_EVIDENCE_NOTE,
    ] : []),
    ...(signalDescription(r) ? [`Signal: ${signalDescription(r)}`] : []),
    ...(r.calibration ? [`Nightly control checks: ${r.calibration.sentence}`] : []),
    `URL: ${r.url || ''}`,
    `Why (reasons): ${reasons.join(' | ') || 'n/a'}`,
    `Checked: ${r.evidence && r.evidence.checkedAt ? r.evidence.checkedAt : 'n/a'}`,
    `How it was checked (method): ${r.evidence && r.evidence.method ? r.evidence.method : 'n/a'}`,
    `Site response code (HTTP): ${r.evidence && typeof r.evidence.statusCode !== 'undefined' ? r.evidence.statusCode : 'n/a'}`,
    `Page fingerprint (body hash): ${r.evidence && r.evidence.bodyHash ? r.evidence.bodyHash : 'n/a'}`,
  ];
  evidencePanel.textContent = lines.join('\n');
}

/* ── Quick checks (instant username pulse) ───────────────────────────── */
function renderQuickChecks(items = []) {
  if (!quickChecks) return;
  if (!items.length) {
    quickChecks.innerHTML = '';
    quickChecks.classList.remove('active');
    return;
  }

  const html = items.map(item => {
    const statusLabel = item.status === 'taken' ? 'taken'
      : item.status === 'available' ? 'available'
      : item.status === 'skipped' ? 'incompatible'
      : 'unclear';
    return `
      <span class="quick-pill ${escHtml(item.status)}" title="${escHtml(item.name)}: ${escHtml(item.formatReason || statusLabel)}">
        <span class="qp-name">${escHtml(item.name)}</span>
        <span class="qp-state">${escHtml(statusLabel)}</span>
      </span>
    `;
  }).join('');

  quickChecks.innerHTML = html;
  quickChecks.classList.add('active');
}

function queueQuickCheck(_username) {
  if (quickCheckTimer) clearTimeout(quickCheckTimer);
  if (quickCheckAbort) { quickCheckAbort.abort(); quickCheckAbort = null; }
  renderQuickChecks([]); /* static mode: no server-side quick-check */
}

/* fetchPinMeta — call /api/link-preview to resolve og:image for pinned URLs */
function fetchPinMeta(idx) {
  const p = pinnedItems[idx];
  if (!p || !p.url || captures[p.url] || p.imported || p.captureId) return;
  p.metaFetchPending = true;
  fetch(`/api/link-preview?url=${encodeURIComponent(p.url)}`)
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      if (!pinnedItems.includes(p) || captures[p.url]?.captureId || p.captureId || p.imported) return;
      // Store result (image may be null) — either way clears the loading state
      captures[p.url] = {
        metadata: data && data.image ? { ogImage: data.image } : {},
        screenshot: '',
        mimeType: '',
      };
      updateNotepad();
    })
    .catch(() => {
      if (captures[p.url]?.captureId || p.captureId || p.imported) return;
      captures[p.url] = { metadata: {}, screenshot: '', mimeType: '' };
      updateNotepad();
    });
}

/* ── Floating panel utilities ────────────────────────────────────────── */
function makeDraggable(panel, handle) {
  let dragging = false, ox = 0, oy = 0;
  handle.addEventListener('mousedown', (e) => {
    if (e.target.closest('.fp-btn') || e.target.closest('.np-icon-btn')) return;
    dragging = true;
    const rect = panel.getBoundingClientRect();
    panel.style.right  = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left   = rect.left + 'px';
    panel.style.top    = rect.top  + 'px';
    ox = e.clientX - rect.left;
    oy = e.clientY - rect.top;
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    panel.style.left = Math.max(0, Math.min(window.innerWidth - panel.offsetWidth, e.clientX - ox)) + 'px';
    panel.style.top  = Math.max(0, Math.min(window.innerHeight - panel.offsetHeight, e.clientY - oy)) + 'px';
  });
  document.addEventListener('mouseup', () => { dragging = false; });
}

function updateDorkPanel(target) {
  lastScannedTarget = target || '';
  const tabs = $('dorkTabs');
  if (dorkSearchBtn) dorkSearchBtn.disabled = !lastScannedTarget;
  if (!dorkStatus) {
    renderPivotSources();
    return;
  }
  if (target) {
    if (tabs) tabs.querySelectorAll('.dork-tab').forEach(b => b.disabled = false);
    dorkStatus.textContent = `Ready to search ${target}. Click Search web to continue.`;
  } else {
    if (tabs) tabs.querySelectorAll('.dork-tab').forEach(b => b.disabled = true);
    dorkStatus.textContent = 'Run a scan to choose a username.';
  }
  renderPivotSources();
  if (typeof renderNextProbe === 'function') renderNextProbe();
}

function pinIdentityKey(item) {
  const sourceId = typeof item?.sourceId === 'string' ? item.sourceId : '';
  const url = typeof item?.url === 'string' ? item.url : '';
  const username = typeof item?.username === 'string' ? item.username : '';
  if (sourceId) return `source:${sourceId}:${url || username || item?.name || ''}`;
  if (url) return `url:${url}`;
  if (username) return `username:${username}`;
  return `name:${item?.name || ''}`;
}

function samePinIdentity(a, b) {
  const aSource = typeof a?.sourceId === 'string' ? a.sourceId : '';
  const bSource = typeof b?.sourceId === 'string' ? b.sourceId : '';
  const aUrl = typeof a?.url === 'string' ? a.url : '';
  const bUrl = typeof b?.url === 'string' ? b.url : '';
  const aUsername = typeof a?.username === 'string' ? a.username : '';
  const bUsername = typeof b?.username === 'string' ? b.username : '';
  if (aSource && bSource) {
    if (aSource !== bSource) return false;
    if (aUsername && bUsername) return aUsername.toLowerCase() === bUsername.toLowerCase();
    if (aUrl && bUrl) return aUrl === bUrl;
    return a?.name === b?.name;
  }
  if (aUrl && bUrl) return aUrl === bUrl;
  if (aUsername && bUsername) return aUsername.toLowerCase() === bUsername.toLowerCase();
  return a?.name === b?.name;
}

function setPinButtonLabel(btn, pinned) {
  const label = btn.querySelector?.('.pin-label');
  if (label) label.textContent = pinned ? 'Unpin' : 'Pin';
  const text = pinned ? 'Unpin' : 'Pin';
  btn.setAttribute?.('aria-label', text);
  btn.title = text;
}

let captureHonestyEnabled = false;

function traceItemHtml(item) {
  return `<article class="np-pin-meta">
      <p>${escHtml(item.kind)} · ${escHtml(item.source)}</p>
      <p>Capture date: ${escHtml(item.captureDate)} · Query date: ${escHtml(item.queryDate)} · ${escHtml(item.pageAge)}</p>
      <p>Original URL: <a href="${escHtml(safeUrl(item.originalUrl))}" target="_blank" rel="noopener noreferrer">${escHtml(item.originalUrl)}</a></p>
      <p>Trace URL: <a href="${escHtml(safeUrl(item.traceUrl))}" target="_blank" rel="noopener noreferrer">${escHtml(item.traceUrl)}</a></p>
      <p>Query URL: <a href="${escHtml(safeUrl(item.queryUrl))}" target="_blank" rel="noopener noreferrer">${escHtml(item.queryUrl)}</a></p>
      ${item.sourceReportedDate ? `<p>Source-reported result date (not a capture date): ${escHtml(item.sourceReportedDate)}</p>` : ''}
      ${item.captureStatus ? `<p>HTTP status at capture: ${escHtml(item.captureStatus)}</p>` : ''}
      <p>${escHtml(item.label)}</p><p>${escHtml(item.coverage)}</p><p>${escHtml(item.reuseCaveat)}</p>
    </article>`;
}

function captureHonestyHtml(result) {
  const fields = captureHonestyFields(result);
  const reason = fields.captureEmptyReason;
  const trace = fields.archiveTrace;
  if (!trace) return '';
  return `<div class="capture-honesty" role="region" aria-label="Capture and archive trace details">
    ${reason ? `<p class="card-evidence-line" data-capture-empty-reason="${escHtml(reason.code)}">${escHtml(reason.message)}</p>` : ''}
    <h4>Archive/index traces</h4>
    <p>${escHtml(trace.message)}</p>
    ${trace.items.map(traceItemHtml).join('')}
  </div>`;
}

function captureHonestyText(result) {
  const fields = captureHonestyFields(result);
  if (!fields.archiveTrace) return '';
  return [
    ...(fields.captureEmptyReason ? [`${fields.captureEmptyReason.code}: ${fields.captureEmptyReason.message}`] : []),
    fields.archiveTrace.message,
    ...fields.archiveTrace.items.map(item => `${item.kind} · ${item.source}; Capture date: ${item.captureDate}; Query date: ${item.queryDate}; ${item.pageAge}; Original URL: ${item.originalUrl}; Trace URL: ${item.traceUrl}; Query URL: ${item.queryUrl}; ${item.label}; ${item.coverage}; ${item.reuseCaveat}${item.sourceReportedDate ? `; Source-reported result date (not a capture date): ${item.sourceReportedDate}` : ''}${item.captureStatus ? `; HTTP status at capture: ${item.captureStatus}` : ''}`),
  ].join('\n');
}

function refreshResultCard(result) {
  const index = results.indexOf(result);
  const card = [...document.querySelectorAll('.result-card')].find(item =>
    item.dataset.resultIndex === String(index));
  if (!card) return;
  const replacement = makeCard(result);
  replacement.dataset.resultIndex = card.dataset.resultIndex;
  if (card.dataset.scanUsername) replacement.dataset.scanUsername = card.dataset.scanUsername;
  replacement.style.display = card.style.display;
  replacement.hidden = card.hidden;
  replacement.classList.toggle('hidden', card.classList.contains('hidden'));
  card.replaceWith(replacement);
}

function recordTraceCheck(pin, source, status, queryDate) {
  const previous = captureHonestyFields(pin).archiveTrace?.checks || [];
  pin.archiveTrace = { checks: [...previous.filter(check => check.source !== source), { source, status, queryDate }] };
  Object.assign(pin, captureHonestyFields(pin));
  const result = results.find(item => samePinIdentity(item, pin));
  if (result) {
    result.archiveClues = pin.archiveClues;
    result.traceClues = pin.traceClues;
    result.indexedHandle = pin.indexedHandle;
    result.archiveTrace = pin.archiveTrace;
    refreshResultCard(result);
  }
}

function togglePin(r, btn, scanUsername = '') {
  const updateLabel = pinned => {
    const label = btn.querySelector?.('.pin-label');
    if (label) label.textContent = pinned ? 'Unpin' : 'Pin';
    const text = pinned ? 'Unpin' : 'Pin';
    btn.setAttribute?.('aria-label', text);
    btn.title = text;
  };
  const identity = pinIdentityKey(r);
  const idx = pinnedItems.findIndex(p => pinIdentityKey(p) === identity || samePinIdentity(p, r));
  if (idx >= 0) {
    const [removedPin] = pinnedItems.splice(idx, 1);
    pinStore.deletePin(removedPin);
    if (removedPin.url && !pinnedItems.some(p => p.url === removedPin.url)) {
      delete captures[removedPin.url]; pinStore.deleteCapture(removedPin.url);
    }
    btn.classList.remove('pinned');
    updateLabel(false);
  } else {
    const scanMetadata = r.status === 'found' && r.captureMetadata && r.captureMetadata.url === r.url ? r.captureMetadata : null;
    const profile = r.status === 'found' ? (profileView(r)?.profile || r.profile || null) : null;
    const picture = (profile && httpsUrl(profile.picture)) ||
      (scanMetadata && httpsUrl(scanMetadata.ogImage));
    const pinCaseId = (typeof ensureCurrentCaseId === 'function')
      ? ensureCurrentCaseId()
      : (typeof currentCaseId === 'string' && currentCaseId
        ? currentCaseId
        : `case-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
    const pinProvenance = r.provenance && typeof r.provenance === 'object'
      ? { ...r.provenance, caseId: pinCaseId,
        ...(r.provenance.decision && typeof r.provenance.decision === 'object'
          ? { decision: { ...r.provenance.decision } } : {}) }
      : null;
    if (typeof pinProvenance?.decision?.confidence === 'number') {
      pinProvenance.decision.confidenceKind = 'uncalibrated_evidence_strength_bucket';
    }
    const pin = { name: r.name, url: r.url || '', status: r.status, category: r.category || '',
      sourceId: r.sourceId || null,
      profile, evidence: r.evidence || null, provenance: pinProvenance,
      caseId: pinCaseId, captureId: r.captureId || null,
      evidenceStrengthBucket: r.evidenceStrengthBucket, evidenceStrengthReason: r.evidenceStrengthReason,
      evidenceSignal: r.evidenceSignal,
      lane: r.lane, attempted: r.attempted, attemptedAt: r.attemptedAt,
      finalUrl: r.finalUrl, reason: r.reason, outcome: r.outcome,
      marker: r.marker, identityMarker: r.identityMarker, sourceNeedsFix: r.sourceNeedsFix,
      calibration: r.calibration,
      enrichment: r.enrichment || null,
      profileProvenance: r.profileProvenance || null,
      reasonCodes: r.reasonCodes, statusCode: r.statusCode, detectionMethod: r.detectionMethod,
      displayName: r.displayName, resolvedBy: r.resolvedBy, verificationLabel: r.verificationLabel,
      scanMetadata,
      ...captureHonestyFields(r),
      archiveClues: r.archiveClues, traceClues: r.traceClues, indexedHandle: r.indexedHandle,
      username: r.username || scanUsername || lastScannedTarget || (usernameInput ? usernameInput.value.trim() : ''),
      analystCluster: null, analystHandling: null, analystHandlingNote: '' };
    if (typeof r.confidence === 'number') {
      pin.confidence = r.confidence;
      pin.confidenceKind = 'uncalibrated_evidence_strength_bucket';
      Object.assign(pin, exportEvidenceBridge(r, null, Boolean(exportCalibration(r.calibration, r.status))));
    }
    if (typeof pinProvenance?.decision?.confidence === 'number') {
      const sameDecision = pinProvenance.decision.status === r.status &&
        pinProvenance.decision.reasonCodes?.[0] === r.reasonCodes?.[0];
      Object.assign(pinProvenance.decision, exportEvidenceBridge(pinProvenance.decision, sameDecision ? r : null,
        sameDecision && Boolean(exportCalibration(r.calibration, r.status)), sameDecision ? null : r));
    }
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    pinnedItems.push(pin);
    pinStore.putPin(pin);
    btn.classList.add('pinned');
    updateLabel(true);
    if (r.url && picture && !captures[r.url]) {
      captures[r.url] = { metadata: { ogImage: picture }, screenshot: '', mimeType: '' };
      pinStore.putCapture(r.url, captures[r.url]);
    } else if (r.url && !picture) {
      fetchPinMeta(pinnedItems.length - 1);
    }
  }
  updateNotepad();
}

function paidCaptureControlsHtml(idx) {
  if (!paidCaptureEnabled) return '';
  return `
    ${paidRecoveryCodeConfigured ? '' : `<span>${paidRecoveryPrompt}</span>`}
    ${paidZyteEnabled ? '' : '<span>Hard-source capture and screenshots are unavailable.</span>'}
    <button class="np-capture-meta" data-capture-idx="${idx}" ${paidRecoveryCodeConfigured ? '' : 'disabled'}>Capture metadata paid (1–2 credits)</button>
    <button class="np-capture-shot" data-capture-idx="${idx}" ${paidRecoveryCodeConfigured && paidZyteEnabled ? '' : 'disabled'}>Screenshot page (2 credits)</button>
    <label class="np-read-limit">Paid read limit
      <select class="np-read-limit-select" data-capture-idx="${idx}">
        <option value="until-decision" selected>Read until found (up to 10 MiB)</option>
        <option value="512k">512 KiB</option>
        <option value="1m">1 MiB</option>
        <option value="5m">5 MiB</option>
      </select>
    </label>`;
}

function renderNextProbe() {
    const list = $('npNextProbeList');
    const tasksEl = $('npNextProbeTasks');
    const dismissalsEl = $('npNextProbeDismissals');
    if (!list || typeof analystState === 'undefined') return;
    const username = (typeof lastScannedTarget !== 'undefined' && lastScannedTarget)
      || ($('usernameInput') || {}).value || '';
    const computed = computeNextProbeRecommendations({
      results: typeof results !== 'undefined' ? results : [],
      manualResults: typeof manualResults !== 'undefined' ? manualResults : [],
      pins: pinnedItems, analystState, username,
    });
    const hasScan = Boolean((typeof lastScannedTarget !== 'undefined' && lastScannedTarget)
      || (typeof results !== 'undefined' && results.length)
      || (typeof manualResults !== 'undefined' && manualResults.length));
    if (!hasScan) list.innerHTML = '<p class="np-empty">Run a scan to see suggested next checks.</p>';
    else if (!computed.totalCandidates) list.innerHTML = '<p class="np-empty">No unchecked, manual-check, or undecided sources remain from the current scan.</p>';
    else {
      list.innerHTML = `${computed.totalCandidates > 10
        ? `<p class="np-analyst-note">Showing 10 of ${computed.totalCandidates} candidates.</p>` : ''}
        ${computed.recommendations.map((item, index) => {
          const href = item.url ? safeUrl(item.url) : '#';
          const link = href !== '#' ? `<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">Open source</a>` : '';
          const candidateLabel = `${item.name}${username ? ` @${normaliseProbeUsername(username)}` : ''}`;
          return `<article class="np-nextprobe-card">
            <strong>${index + 1}. ${escHtml(item.name)}</strong>
            <span>${escHtml(item.category)} · ${escHtml(item.status.charAt(0).toUpperCase() + item.status.slice(1))}</span>
            <ul>${item.reasons.map(reason => `<li>${escHtml(reason)}</li>`).join('')}</ul>
            <div class="np-analyst-actions">
              <button type="button" data-next-task="${escHtml(item.sourceKey)}">Add manual-check task</button>
              <button type="button" data-next-dismiss="${escHtml(item.sourceKey)}">Dismiss</button>
              <button type="button" data-next-annotate="${escHtml(item.sourceKey)}">Add note</button>
              ${link}
            </div>
            <span class="np-visually-hidden" data-next-label="${escHtml(candidateLabel)}"></span>
          </article>`;
        }).join('')}`;
      const findCandidate = key => computed.recommendations.find(item => item.sourceKey === key);
      list.querySelectorAll('[data-next-task]').forEach(button => button.addEventListener('click', () => {
        const item = findCandidate(button.dataset.nextTask);
        if (!item) return;
        const reason = window.prompt('Reason for this manual-check task (optional):') || '';
        taskNextProbe(item, reason);
        updateNotepad();
      }));
      list.querySelectorAll('[data-next-dismiss]').forEach(button => button.addEventListener('click', () => {
        const item = findCandidate(button.dataset.nextDismiss);
        if (!item) return;
        const reason = window.prompt('Reason for dismissing this recommendation:');
        if (reason === null || !reason.trim()) return;
        dismissNextProbe(item, reason);
        updateNotepad();
      }));
      list.querySelectorAll('[data-next-annotate]').forEach(button => button.addEventListener('click', () => {
        const item = findCandidate(button.dataset.nextAnnotate);
        if (!item) return;
        const note = window.prompt('Your note (analyst note):');
        if (!note || !note.trim()) return;
        recordAnalystAction({ type: 'annotate', targetLabel: `${item.name} @${normaliseProbeUsername(username)}`,
          reason: stripControls(note, 1000).trim() });
        updateNotepad();
      }));
    }
    if (tasksEl) {
      const tasks = analystState.nextProbeTasks.slice().sort((a, b) =>
        Number(Boolean(a.doneAt)) - Number(Boolean(b.doneAt)) || compareCodeUnits(a.username, b.username));
      const openTasks = tasks.filter(task => !task.doneAt);
      const doneTasks = tasks.filter(task => task.doneAt);
      const taskGroups = items => {
        const groups = new Map();
        for (const task of items) {
          if (!groups.has(task.username)) groups.set(task.username, []);
          groups.get(task.username).push(task);
        }
        return [...groups].map(([taskUsername, groupedTasks]) =>
          `<div><h5>${escHtml(taskUsername)}</h5><ul>${groupedTasks.map(taskHtml).join('')}</ul></div>`).join('');
      };
      const taskHtml = task => {
        const href = task.url ? safeUrl(task.url) : '#';
        return `<li><strong>${escHtml(task.label)}</strong>
          <span>${escHtml(task.category)} · ${escHtml(task.status)}</span>
          <time datetime="${escHtml(task.createdAt)}">Created: ${escHtml(task.createdAt)}</time>
          <span>${escHtml(task.reason)}</span>
          <div class="np-analyst-actions">
            <button type="button" data-task-done="${escHtml(task.id)}">${task.doneAt ? 'Reopen' : 'Mark done'}</button>
            ${href !== '#' ? `<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">Open source</a>` : ''}
          </div></li>`;
      };
      tasksEl.innerHTML = `<h4>Manual-check tasks</h4>
        ${openTasks.length ? taskGroups(openTasks) : '<p class="np-empty">No open tasks.</p>'}
        <details><summary>Completed tasks (${doneTasks.length})</summary>${taskGroups(doneTasks)}</details>`;
      tasksEl.querySelectorAll('[data-task-done]').forEach(button => button.addEventListener('click', () => {
        const task = tasks.find(item => item.id === button.dataset.taskDone);
        if (task) setNextProbeTaskDone(task.id, !task.doneAt);
        updateNotepad();
      }));
    }
    if (dismissalsEl) {
      const dismissed = analystState.nextProbeDismissals.filter(item => item.restoredAt === null);
      dismissalsEl.innerHTML = dismissed.length ? `<ul>${dismissed.map(item =>
        `<li>${escHtml(item.username)} · ${escHtml(item.label)} — ${escHtml(item.reason)}
          <button type="button" data-next-restore="${escHtml(item.key)}">Restore</button></li>`).join('')}</ul>`
        : '<p class="np-empty">No dismissed recommendations.</p>';
      dismissalsEl.querySelectorAll('[data-next-restore]').forEach(button => button.addEventListener('click', () => {
        restoreNextProbeDismissal(button.dataset.nextRestore);
        updateNotepad();
      }));
    }
}

const RESOLVED_PIVOT_LINK_LIMIT = 12;
let resolvedPivotLinks = [];
let discourseActivityPending = false;

function mergeResolvedPivotLinks(existing, incoming) {
  const merged = new Map();
  for (const result of [...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!result || typeof result !== 'object') continue;
    const sourceUrl = httpsUrl(result.sourceUrl);
    const url = httpsUrl(result.url);
    if (!sourceUrl || !url) continue;
    const pinId = typeof result.pinId === 'string' ? result.pinId : '';
    const key = JSON.stringify([pinId, sourceUrl, url]);
    if (merged.has(key)) merged.delete(key);
    merged.set(key, { ...result, pinId, sourceUrl, url });
  }
  return [...merged.values()].slice(-RESOLVED_PIVOT_LINK_LIMIT);
}

function plainEpistemicState(state) {
  switch (state) {
    case 'observed': return 'seen on the page';
    case 'extracted': return 'taken from page data';
    case 'inferred': return 'worked out from a link';
    default: return `(${state})`;
  }
}

function displayClueProvenance(provenance) {
  return provenance
    ? `where this came from (provenance): ${plainEpistemicState(provenance.epistemicState)} · ${provenance.schema} · ${provenance.host} · seen ${formatObservedAt(provenance.observedAt)}`
    : 'where this came from is unavailable (provenance unavailable) — unverified clue';
}

function displayCoverage(coverage) {
  return String(coverage || '').replace(/public\/indexed only, never all/i, 'public pages found by search engines only, never all (public/indexed only)')
    .replace(/denominator unknown/i, 'total unknown (denominator unknown)');
}

function pivotLinkCandidates() {
  const candidates = [];
  const seen = new Set();
  for (const pin of pinnedItems) {
    if (pin.status !== 'found' || ['excluded', 'rejected'].includes(pin.analystDisposition)) continue;
    const sourceUrl = httpsUrl(pin.url);
    const profile = profileView(pin)?.profile;
    if (!sourceUrl || !profile) continue;
    for (const { url, field } of capturedPublicProfileLinks(profile)) {
      const safe = httpsUrl(url);
      if (!safe) continue;
      const pinId = pin.localId || '';
      const key = JSON.stringify([pinId, sourceUrl, safe]);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ key, url: safe, sourceUrl, handle: pin.username,
        sourceId: pin.sourceId, pinId: pin.localId,
        label: `${pin.name || 'Saved profile'}${pin.username ? ` @${pin.username}` : ''} · ${field} · ${safe}` });
    }
  }
  return candidates;
}

function renderPivotLinkSelector() {
  const select = $('npResolveLinkSelect');
  if (!select) return;
  const candidates = pivotLinkCandidates();
  select.innerHTML = `<option value="">${candidates.length ? 'Select one captured link…' : 'No eligible public links'}</option>`
    + candidates.map(candidate =>
      `<option value="${escHtml(candidate.key)}">${escHtml(candidate.label)}</option>`).join('');
  select.value = '';
}

function renderPivotLeads() {
  renderPivotLinkSelector();
  const list = $('npPivotLeadsList');
  if (!list) return;
  const computed = computePivotLeads(pinnedItems, { currentUsername: lastScannedTarget,
    reviews: typeof analystState !== 'undefined' ? analystState.pivotLeadReviews : [],
    resolved: typeof resolvedPivotLinks !== 'undefined' ? resolvedPivotLinks : [] });
  if (!pinnedItems.length) {
    list.innerHTML = '<p class="np-empty">Save (pin) a Found result to see other accounts to check (pivot leads) from its saved profile.</p>';
    return;
  }
  if (!computed.totalLeads && !computed.totalRejected) {
    list.innerHTML = '<p class="np-empty">No other accounts to check (pivot leads) in saved profiles yet. Leads come only from captured public profile links, profile-field URLs, and bios.</p>';
    return;
  }
  const labels = { linked_handle: 'Linked handle', external_domain: 'External domain', bio_mention: 'Mentioned in bio' };
  list.innerHTML = `<p class="np-analyst-note">“Worth checking” (vetted) means you judged a lead worth scanning — it does not verify identity, existence, or that accounts belong to the same person. Rarity is a rough guide from the spelling pattern (heuristic), not measured frequency.</p>
    ${computed.totalLeads > 20 ? `<p class="np-analyst-note">Showing 20 of ${computed.totalLeads} leads.</p>` : ''}
    ${computed.leads.map(lead => {
      const href = lead.url ? safeUrl(lead.url) : '#';
      const link = href !== '#' ? `<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">Open ${lead.kind === 'external_domain' ? 'domain' : 'profile'}</a>` : '';
      return `<article class="np-nextprobe-card">
        <strong>${escHtml(labels[lead.kind])}: ${escHtml(lead.handle ? `@${lead.handle}` : lead.domain)}</strong>
        ${lead.kind !== 'bio_mention' ? `<p>${lead.reciprocal ? 'both profiles link to each other (reciprocal rel=me link, verified)' : lead.sameAsBacklink ? 'the linked page names this profile back (sameAs backlink; unverified, could be anyone)' : lead.resolved ? 'linked from profile (unverified, could be anyone)' : 'link not checked yet (not resolved) — unverified'}</p>` : ''}
        <p>${lead.vettingState === 'vetted' ? 'Marked by you as worth checking (vetted)' : 'Not reviewed yet'}</p>
        ${lead.rarity ? `<p>${escHtml(({ distinctive: 'Distinctive', ordinary: 'Ordinary', common_looking: 'Common-looking' })[lead.rarity.category])} spelling — ${escHtml(lead.rarity.reasons.join(', '))}. Spelling guide only (heuristic), not measured frequency.</p>` : ''}
        ${lead.reviewReason ? `<p>Review reason: ${escHtml(lead.reviewReason)}</p>` : ''}
        <ul>${lead.sources.map(source => {
          const provenance = displayClueProvenance(source.provenance);
          return `<li>from ${escHtml(source.pinLabel)} · ${escHtml(source.field)} · ${escHtml(provenance)}</li>`;
        }).join('')}</ul>
        ${lead.sourcesTruncated ? '<span>Additional sources omitted.</span>' : ''}
        <div class="np-analyst-actions">
          <button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="vetted">Mark as worth checking (vetted)</button>
          <button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="rejected">Reject</button>
          ${lead.vettingState !== 'unreviewed' ? `<button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="clear">Clear review</button>` : ''}
          ${lead.handle ? `<button type="button" data-pivot-probe="${escHtml(lead.handle)}">Scan @${escHtml(lead.handle)}</button>` : ''}
          ${link}
        </div>
      </article>`;
    }).join('')}
    ${computed.totalRejected ? `<details><summary>Rejected leads (${computed.totalRejected})</summary>
      ${computed.rejectedLeads.map(lead => `<article class="np-nextprobe-card">
        <strong>${escHtml(labels[lead.kind])}: ${escHtml(lead.handle ? `@${lead.handle}` : lead.domain)}</strong>
        <p>Rejected${lead.reviewReason ? `: ${escHtml(lead.reviewReason)}` : ''}</p>
        ${lead.rarity ? `<p>${escHtml(({ distinctive: 'Distinctive', ordinary: 'Ordinary', common_looking: 'Common-looking' })[lead.rarity.category])} spelling — ${escHtml(lead.rarity.reasons.join(', '))}. Spelling guide only (heuristic), not measured frequency.</p>` : ''}
        <ul>${lead.sources.map(source => `<li>from ${escHtml(source.pinLabel)} · ${escHtml(source.field)}</li>`).join('')}</ul>
        <button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="clear">Restore</button>
      </article>`).join('')}</details>` : ''}`;
  list.querySelectorAll('[data-pivot-probe]').forEach(button => button.addEventListener('click', () => {
    probePivotHandle(button.dataset.pivotProbe);
  }));
  list.querySelectorAll('[data-pivot-review]').forEach(button => button.addEventListener('click', () => {
    const lead = [...computed.leads, ...computed.rejectedLeads].find(item => item.key === button.dataset.pivotReview);
    if (!lead) return;
    const state = button.dataset.pivotState === 'clear' ? null : button.dataset.pivotState;
    const reason = state === 'rejected' ? window.prompt('Reason for rejecting this lead (required):') : '';
    if (reason === null) return;
    if (setPivotLeadReview(lead, state, reason)) renderPivotLeads();
  }));
}

function renderContentClues() {
  const list = $('npContentCluesList');
  if (!list) return;
  const computed = computeContentClues(pinnedItems);
  if (!pinnedItems.length) {
    list.innerHTML = '<p class="np-empty">Save (pin) Found results to compare their saved profile content.</p>';
    return;
  }
  if (computed.pinsConsidered < 2) {
    list.innerHTML = '<p class="np-empty">Save (pin) at least two Found profiles to compare.</p>';
    return;
  }
  const notices = `${computed.totalClues > 50 ? '<p class="np-analyst-note">Showing 50 of ' + computed.totalClues + ' clues.</p>' : ''}
    ${computed.pinsTruncated ? '<p class="np-analyst-note">Comparison limited to the first 100 eligible saved profiles (pins).</p>' : ''}`;
  if (!computed.totalClues) {
    list.innerHTML = `${notices}<p class="np-empty">No matching words or pictures (shared content clues) across saved profiles yet.</p>`;
    return;
  }
  const labels = {
    image_hash_match: 'Same or near-same avatar image',
    same_picture_reference: 'Same profile-picture link (picture reference)',
    shared_bio_phrase: 'Shared bio phrase',
    shared_display_name: 'Shared display name',
    shared_location: 'Shared location',
    shared_hashtags: 'Shared hashtag',
    shared_bio_terms: 'Shared bio terms',
    default_picture_reference: 'Default-looking profile-picture link (picture reference)',
  };
  list.innerHTML = `${notices}
    ${computed.clues.map(clue => `<article class="np-nextprobe-card">
      <strong>${escHtml(labels[clue.kind])}</strong>
      <p>${escHtml(clue.kind === 'image_hash_match'
        ? 'These profile pictures look alike. Similar pictures do not establish identity.'
        : clue.detail)}</p>
      <ul>${clue.sources.map(source => {
        const provenance = displayClueProvenance(source.provenance);
        return `<li>${escHtml(source.pinLabel)} · ${escHtml(source.field)} · ${escHtml(provenance)}</li>`;
      }).join('')}</ul>
      ${clue.sourcesTruncated ? '<span>Additional sources omitted.</span>' : ''}
    </article>`).join('')}`;
}

function probePivotHandle(handle) {
  if (scanActive || typeof handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(handle)) return;
  usernameInput.value = handle;
  scanBtn.click();
}

const HISTORICAL_LIVE_STATE = 'Live state not rechecked for this historical clue.';
const HISTORICAL_HOLDER_WARNING = 'The handle may now belong to someone else.';

function historicalOriginNotice(origins) {
  if (!Array.isArray(origins)) return '';
  const validOrigins = origins.flatMap(value => {
    if (typeof value !== 'string') return [];
    try { return [new URL(value).origin]; } catch (_) { return []; }
  });
  const distinct = new Set(validOrigins);
  return validOrigins.length > 1 && distinct.size === 1
    ? 'Single origin: returned items are not independent corroboration and do not establish one person.' : '';
}

function historicalPinState(pin) {
  if (pin.pinOrigin === 'user_added') return 'User-added URL; not scan-verified by PROBE.';
  if (pin.status === 'manual') return 'Pinned manual source: not checked by PROBE.';
  return pin.status ? `Pinned profile status at check: ${pin.status}; checked at ${pin.evidence?.checkedAt || pin.provenance?.observedAt || 'unknown'}.` : '';
}

function historicalProvenance(value) {
  const text = field => typeof value?.[field] === 'string' && value[field].trim() ? value[field] : null;
  const url = field => {
    const raw = text(field);
    return raw && safeCaseUrl(raw) !== '#' ? raw : null;
  };
  const observedAt = text('observedAt');
  return { source: text('source'), observedAt: observedAt && !Number.isNaN(Date.parse(observedAt)) ? observedAt : null,
    epistemicState: text('epistemicState'), sourceUrl: url('sourceUrl'), url: url('url') };
}

function renderArchiveClues() {
  if (typeof renderSelectedIndexedPins === 'function') renderSelectedIndexedPins();
  const select = $('npArchivePin');
  const list = $('npArchiveList');
  if (!select || !list) return;
  const selected = select.value;
  select.innerHTML = pinnedItems.filter(pin => pin.url && safeCaseUrl(pin.url) !== '#')
    .map(pin => `<option value="${escHtml(ensurePinId(pin))}">${escHtml(pin.name || pin.url)}</option>`).join('');
  if (selected && [...select.options].some(option => option.value === selected)) select.value = selected;
  const archives = pinnedItems.flatMap(pin => sanitiseArchiveClues(pin.archiveClues, pin.url).map(clue => ({ pin, clue })));
  const archiveNotice = historicalOriginNotice(archives.map(({ clue }) => clue.provenance?.sourceUrl));
  list.innerHTML = `${archiveNotice ? `<p class="np-analyst-note">${escHtml(archiveNotice)}</p>` : ''}${archives.map(({ pin, clue }) => {
    const p = clue.payload;
    const provenance = historicalProvenance(clue.provenance);
    const sourceUrl = provenance.sourceUrl;
    return `<article class="np-nextprobe-card"><strong>Capture date: ${escHtml(p.timestamp || 'unknown')} · ${escHtml(p.source || 'source unknown')}</strong>
      <p>${escHtml(pin.name || 'Saved profile')} · ${escHtml(p.label)}</p><p>${escHtml(p.tier === 'archive_capture' ? 'old saved copy (archive capture)' : p.tier)} · ${escHtml(plainEpistemicState(clue.epistemicState))} · ${escHtml(displayCoverage(p.coverage))}</p>
      <p>Original: ${escHtml(p.originalUrl)} · ${p.captureStatus ? `saved-copy status (capture HTTP ${escHtml(p.captureStatus)}) · ` : ''}lookup observed: ${escHtml(provenance.observedAt || 'unknown')} · origin ${sourceUrl ? `<a href="${escHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(sourceUrl)}</a>` : 'unavailable'}</p>
      <p>${escHtml(historicalPinState(pin))} ${HISTORICAL_LIVE_STATE} ${HISTORICAL_HOLDER_WARNING}</p>
      <a href="${escHtml(p.archivedUrl)}" target="_blank" rel="noopener noreferrer">Old saved copy (archived URL)</a>
      ${typeof TracePresentation !== 'undefined' ? traceItemHtml(TracePresentation.traceFields(clue, pin.url)) : ''}</article>`;
  }).join('')}`;
  const indexedList = $('npIndexedList');
  const indexed = pinnedItems.flatMap(pin => sanitiseTraceClues(pin.traceClues, pin.url).map(clue => ({ pin, clue })));
  const indexedNotice = historicalOriginNotice(indexed.map(({ clue }) => clue.provenance?.sourceUrl));
  if (indexedList) indexedList.innerHTML = `${indexedNotice ? `<p class="np-analyst-note">${escHtml(indexedNotice)}</p>` : ''}${indexed.map(({ pin, clue }) => {
      const p = clue.payload;
      const provenance = historicalProvenance(clue.provenance);
      const sourceUrl = provenance.sourceUrl;
      return `<article class="np-nextprobe-card"><strong>Source-reported result date: ${escHtml(p.timestamp || 'unknown')} · ${escHtml(p.source || 'source unknown')}</strong>
        <p>${escHtml(pin.name || 'Saved item')} · ${escHtml(p.label)}</p><p>${escHtml(displayCoverage(p.coverage))} · ${escHtml(plainEpistemicState(clue.epistemicState))} · lookup observed: ${escHtml(provenance.observedAt || 'unknown')}</p>
        <p>Index origin: ${escHtml(sourceUrl || 'unavailable')}</p><p>${escHtml(historicalPinState(pin))} ${HISTORICAL_LIVE_STATE}</p>
        ${p.excerpt ? `<blockquote>${escHtml(p.excerpt)}</blockquote>` : ''}
        <a href="${escHtml(p.url)}" target="_blank" rel="noopener noreferrer">${escHtml(p.url)}</a>
        ${sourceUrl ? ` · <a href="${escHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">Search that found this (index query provenance)</a>` : ''}
        ${typeof TracePresentation !== 'undefined' && indexedTraceMatchesProfile(clue, pin.url)
          ? traceItemHtml(TracePresentation.traceFields(clue, pin.url)) : ''}</article>`;
    }).join('')}`;
}

async function lookupArchiveClues() {
  const button = $('npArchiveLookup');
  const status = $('npArchiveStatus');
  const pin = pinnedItems.find(item => item.localId === $('npArchivePin')?.value);
  const handle = ($('npArchiveHandle')?.value || '').trim();
  if (!button || !status || button.disabled) return;
  if (!pin || !/^[A-Za-z0-9._-]{1,50}$/.test(handle)) {
    status.textContent = 'Select a saved profile (pin) and enter an exact username (handle).';
    return;
  }
  const profileUrl = pin.url;
  const queryDate = new Date().toISOString();
  const overrideHost = $('npArchiveOverride')?.checked ? new URL(profileUrl).hostname.toLowerCase() : null;
  button.disabled = true;
  status.textContent = 'Complete the security check for one archive index request.';
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken) throw new Error('Security check failed or timed out.');
    const response = await fetch('/api/trace-archive', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileUrl, handle, sourceId: pin.sourceId || 'manual', ...(overrideHost ? { overrideHost } : {}), cfToken }) });
    const data = await readApiResponse(response);
    if (!response.ok || !Array.isArray(data.clues)) throw new Error(data.error || 'Archive lookup unavailable.');
    if (!pinnedItems.includes(pin) || pin.url !== profileUrl) return;
    pin.archiveClues = sanitiseArchiveClues(data.clues, profileUrl);
    recordTraceCheck(pin, 'Wayback CDX', 'complete', queryDate);
    await pinStore.putPin(pin);
    status.textContent = data.reason === 'checked_empty'
      ? 'Archive checked: 0 returned items (old saved copies); total unknown (denominator unknown).'
      : `Archive checked: ${pin.archiveClues.length} returned items (old saved copies); total unknown (denominator unknown).`;
    renderArchiveClues();
    updateNotepad();
  } catch (error) {
    status.textContent = error.message || 'Archive lookup unavailable.';
    if (pinnedItems.includes(pin) && pin.url === profileUrl) {
      recordTraceCheck(pin, 'Wayback CDX', 'unavailable', queryDate);
      await pinStore.putPin(pin);
      updateNotepad();
    }
  } finally { button.disabled = false; }
}

async function lookupIndexedTraces() {
  const button = $('npIndexedLookup');
  const status = $('npIndexedStatus');
  const pin = pinnedItems.find(item => item.localId === $('npArchivePin')?.value);
  const handle = ($('npArchiveHandle')?.value || '').trim();
  if (!button || !status || button.disabled) return;
  if (!pin || !/^[A-Za-z0-9._-]{1,50}$/.test(handle)) {
    status.textContent = 'Select a saved profile (pin) and enter an exact username (handle).';
    return;
  }
  const platforms = ['instagram.com', 'x.com', 'reddit.com', 'tiktok.com',
    'threads.net', 'bsky.app', 'tumblr.com', 'medium.com'];
  const checksProfile = ['Instagram', 'X', 'Reddit'].some(source =>
    indexedTraceMatchesProfile({ target: { handle }, payload: { source } }, pin.url));
  const engine = activeDorkEngine;
  const queryDate = new Date().toISOString();
  button.disabled = true;
  status.textContent = `This batch makes up to ${platforms.length} requests to ${engine}; one selected engine per platform.`;
  const clues = [];
  let requests = 0;
  try {
    for (const site of platforms) {
      if (!pinnedItems.includes(pin)) throw new Error('Selected pin was removed.');
      const query = new URLSearchParams({ target: handle, engine, site, sourceId: pin.sourceId || 'manual' });
      const response = await fetch(`/api/dork-search?${query}`, { signal: AbortSignal.timeout(15000) });
      requests++;
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || `${site} lookup failed.`);
      if (data.requestedEngine !== engine || data.engine !== engine || data.site !== site) {
        throw new Error(`${site} result was unavailable from the selected engine.`);
      }
      if (Array.isArray(data.clues)) clues.push(...data.clues);
    }
    if (!pinnedItems.includes(pin)) return;
    pin.traceClues = typeof sanitiseTraceClues === 'function'
      ? sanitiseTraceClues((pin.traceClues || []).concat(clues), pin.url) : [];
    if (checksProfile) {
      pin.indexedHandle = handle;
      recordTraceCheck(pin, engine, 'complete', queryDate);
    }
    await pinStore.putPin(pin);
    status.textContent = `${requests} of ${platforms.length} requests completed; ${clues.length} returned items before deduplication, public pages found by search engines only, never all (public/indexed only); total unknown (denominator unknown) unless stated.`;
    renderArchiveClues();
    updateNotepad();
  } catch (error) {
    status.textContent = `${error.message || 'Index lookup unavailable.'} Completed ${requests} of ${platforms.length}; no result is treated as an empty index if unavailable.`;
    if (checksProfile && pinnedItems.includes(pin)) {
      recordTraceCheck(pin, engine, 'unavailable', queryDate);
      await pinStore.putPin(pin);
      updateNotepad();
    }
  } finally { button.disabled = false; }
}

let indexedSearchConfigured = null;
let pendingIndexedResults = null;

function directProfilePin(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\#]/.test(value)) return null;
  const raw = /^https:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?$/i.exec(value);
  if (!raw || raw[2].includes('%')) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port || raw[1].toLowerCase() !== url.hostname ||
        (raw[2] || '/') !== url.pathname) return null;
    let sourceId, username, canonical;
    const host = url.hostname;
    let match;
    if (host === 'news.ycombinator.com' && /^\/user$/.test(url.pathname) &&
        /^\?id=[A-Za-z0-9._-]{1,50}$/.test(raw[3] || '')) {
      sourceId = 'Hacker News'; username = url.searchParams.get('id'); canonical = value;
    } else if (!raw[3] && (match = /^\/users\/([1-9]\d*)(?:\/[A-Za-z0-9_-]+)?\/?$/.exec(url.pathname)) && host === 'stackoverflow.com') {
      sourceId = 'StackOverflow'; username = match[1]; canonical = value;
    } else if ((match = /^\/([A-Za-z0-9._-]{1,50})\/?$/.exec(url.pathname))) {
      username = match[1];
      if (['x.com', 'www.x.com'].includes(host) && /^[A-Za-z0-9_]{1,15}$/.test(username)) {
        sourceId = 'X (Twitter)'; canonical = `https://x.com/${username}`;
      } else if (['instagram.com', 'www.instagram.com'].includes(host) && /^[A-Za-z0-9._]{1,30}$/.test(username)) {
        sourceId = 'Instagram'; canonical = `https://www.instagram.com/${username}`;
      } else if (!raw[3] && host === 'github.com') {
        sourceId = 'GitHub'; canonical = `https://github.com/${username}`;
      }
    } else if (!raw[3] && (match = /^\/user\/([A-Za-z0-9._-]{1,50})\/?$/.exec(url.pathname)) &&
        ['www.reddit.com', 'reddit.com'].includes(host)) {
      sourceId = 'Reddit'; username = match[1]; canonical = `https://www.reddit.com/user/${username}`;
    } else if (!raw[3] && (match = /^\/u\/([A-Za-z0-9._-]{1,50})\/?$/.exec(url.pathname))) {
      const discourse = {
        'meta.discourse.org': 'Discourse',
        'discourse.stashapp.cc': 'discourse.stashapp.cc forum',
        'discourse.mcneel.com': 'discourse.mcneel.com forum',
        'discourse.nixos.org': 'discourse.nixos.org forum',
        'discourse.threejs.org': 'discourse.threejs.org forum',
        'discourse.ubuntu.com': 'discourse.ubuntu.com forum',
        'discourse.llvm.org': 'discourse.llvm.org forum',
        'discourse.shapr3d.com': 'discourse.shapr3d.com forum',
      };
      sourceId = discourse[host]; username = match[1]; canonical = `https://${host}/u/${username}`;
    }
    return sourceId ? { name: sourceId, sourceId, username, url: canonical, status: 'manual', pinOrigin: 'user_added',
      category: 'manual', profile: null, evidence: null, provenance: null } : null;
  } catch (_) { return null; }
}

function indexedPinTarget(pin) {
  if (!pin || !(pin.status === 'found' || (pin.status === 'manual' && pin.pinOrigin === 'user_added')) || ['excluded', 'rejected'].includes(pin.analystDisposition) ||
      typeof pin.username !== 'string') return null;
  const sourceId = pin.sourceId || pin.name;
  const spec = sourceId === 'X (Twitter)' ? { site: 'x.com', host: 'x.com', re: /^[A-Za-z0-9_]{1,15}$/ }
    : sourceId === 'Instagram' ? { site: 'instagram.com', host: 'instagram.com', re: /^[A-Za-z0-9._]{1,30}$/ } : null;
  if (!spec || !spec.re.test(pin.username)) return null;
  try {
    const url = new URL(pin.url);
    if (url.protocol !== 'https:' || ![spec.host, `www.${spec.host}`].includes(url.hostname) || url.username || url.password || url.port ||
        /[?#]/.test(pin.url) || ![`/${pin.username}`.toLowerCase(), `/${pin.username}/`.toLowerCase()].includes(url.pathname.toLowerCase())) return null;
    url.hostname = sourceId === 'Instagram' ? 'www.instagram.com' : 'x.com';
    return { target: pin.username, sourceId, profileUrl: url.href, site: spec.site, pinStatus: pin.status };
  } catch (_) { return null; }
}

function renderSelectedIndexedPins() {
  const select = $('npSelectedIndexedPin');
  if (!select) return;
  const previous = select.value;
  select.innerHTML = pinnedItems.filter(indexedPinTarget).map(pin =>
    `<option value="${escHtml(ensurePinId(pin))}">${escHtml(pin.name || pin.url)}</option>`).join('');
  if (previous && [...select.options].some(option => option.value === previous)) select.value = previous;
}

function renderPendingIndexedResults() {
  const list = $('npSelectedIndexedResults');
  if (!list) return;
  const pending = pendingIndexedResults;
  if (!pending || !pinnedItems.includes(pending.pin) ||
      JSON.stringify(indexedPinTarget(pending.pin)) !== JSON.stringify(pending.target)) {
    pendingIndexedResults = null;
    list.innerHTML = '';
    return;
  }
  list.innerHTML = pending.clues.length ? `<p>Select index-only clues to save with ${escHtml(pending.pin.name)}. Selection does not verify authorship.</p>
    ${pending.clues.map((clue, index) => `<label><input type="checkbox" data-indexed-clue="${index}" checked> ${escHtml(clue.payload.excerpt || clue.payload.url)} · ${escHtml(clue.payload.url)}</label>`).join('')}
    <button type="button" id="npSaveIndexedClues">Save selected indexed clues</button>` : '';
  $('npSaveIndexedClues')?.addEventListener('click', saveSelectedIndexedClues);
}

async function saveSelectedIndexedClues() {
  const pending = pendingIndexedResults;
  const status = $('npSelectedIndexedStatus');
  const list = $('npSelectedIndexedResults');
  if (!pending || !status || !list || !pinnedItems.includes(pending.pin) ||
      JSON.stringify(indexedPinTarget(pending.pin)) !== JSON.stringify(pending.target)) {
    renderPendingIndexedResults();
    return;
  }
  const chosen = [...list.querySelectorAll('[data-indexed-clue]:checked')]
    .map(input => pending.clues[Number(input.dataset.indexedClue)]).filter(Boolean);
  if (!chosen.length) { status.textContent = 'Select at least one indexed clue to save.'; return; }
  pending.pin.traceClues = sanitiseTraceClues((pending.pin.traceClues || []).concat(chosen), pending.pin.url);
  pending.pin.indexedHandle = pending.target.target;
  if (pending.engine) recordTraceCheck(pending.pin, pending.engine, 'complete', pending.queryDate);
  await pinStore.putPin(pending.pin);
  pendingIndexedResults = null;
  status.textContent = `Saved ${chosen.length} selected index-only clues; these do not prove authorship.`;
  renderPendingIndexedResults();
  renderArchiveClues();
  updateNotepad();
}

async function lookupSelectedIndexedTraces() {
  const button = $('npSelectedIndexedLookup');
  const status = $('npSelectedIndexedStatus');
  const pin = pinnedItems.find(item => item.localId === $('npSelectedIndexedPin')?.value);
  if (!button || !status || button.disabled) return;
  const target = indexedPinTarget(pin);
  const queryDate = new Date().toISOString();
  if (!target) {
    status.textContent = 'Select a saved X or Instagram profile with its exact matching username.';
    return;
  }
  button.disabled = true;
  pendingIndexedResults = null;
  renderPendingIndexedResults();
  status.textContent = 'Complete the security check for one permitted indexed search API request.';
  let search = null;
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken || !pinnedItems.includes(pin) || JSON.stringify(indexedPinTarget(pin)) !== JSON.stringify(target)) {
      throw new Error('Security check failed or selected pin changed.');
    }
    const response = await fetch('/api/dork-search?mode=selected-indexed', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, cfToken }), signal: AbortSignal.timeout(15000), cache: 'no-store' });
    const data = await response.json();
    search = data.search;
    if (!response.ok || !data.ok) throw new Error(data.error || 'Indexed lookup unavailable.');
    if (data.site !== target.site || !Array.isArray(data.clues)) throw new Error('Indexed lookup unavailable.');
    if (!pinnedItems.includes(pin) || $('npSelectedIndexedPin')?.value !== pin.localId ||
        JSON.stringify(indexedPinTarget(pin)) !== JSON.stringify(target)) return;
    pendingIndexedResults = { pin, target, clues: sanitiseTraceClues(data.clues, pin.url), engine: search?.engine, queryDate };
    if (!data.clues.length && search?.engine) {
      recordTraceCheck(pin, search.engine, 'complete', queryDate);
      await pinStore.putPin(pin);
      updateNotepad();
    }
    const counts = search ? ` ${search.engine || 'Search'} requests: attempted ${search.attempted}, completed ${search.completed}, failed ${search.failed}.` : '';
    status.textContent = `${pendingIndexedResults.clues.length} index-only clues returned; incomplete, activity denominator unknown.${counts} Select clues to save. These are not first-party activity or proof of authorship.`;
    renderPendingIndexedResults();
  } catch (error) {
    const counts = search ? ` Requests: attempted ${search.attempted}, completed ${search.completed}, failed ${search.failed}.` : '';
    status.textContent = `${error.message || 'Indexed lookup unavailable.'}${counts} Unavailable does not mean no activity.`;
    if (search?.engine && pinnedItems.includes(pin)) {
      recordTraceCheck(pin, search.engine, 'unavailable', queryDate);
      await pinStore.putPin(pin);
      updateNotepad();
    }
  } finally { button.disabled = false; }
}

async function resolvePivotLinks() {
  const button = $('npResolveLinks');
  const status = $('npResolveLinksStatus');
  const select = $('npResolveLinkSelect');
  if (!button || !status || button.disabled) return;
  const candidates = pivotLinkCandidates();
  if (!candidates.length) { status.textContent = 'No eligible public links to resolve.'; return; }
  const selected = candidates.find(candidate => candidate.key === select?.value);
  if (!selected) { status.textContent = 'Select one captured public link before resolving it.'; return; }
  const input = {
    url: selected.url, sourceUrl: selected.sourceUrl, handle: selected.handle,
    sourceId: selected.sourceId, pinId: selected.pinId,
  };
  if (!window.confirm(`Resolve this one public link from ${selected.label}? This makes one link-resolution request; no username scan will run.`)) {
    status.textContent = 'Cancelled; no link was resolved.';
    return;
  }
  button.disabled = true;
  status.textContent = 'Complete the security check to resolve links.';
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken) throw new Error('Security check failed or timed out.');
    status.textContent = 'Resolving public links…';
    const response = await fetch('/api/link-graph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ links: [input], cfToken }) });
    const data = await readApiResponse(response);
    if (!response.ok || !Array.isArray(data.results)) throw new Error(data.error || 'Unable to resolve links.');
    resolvedPivotLinks = mergeResolvedPivotLinks(resolvedPivotLinks,
      data.results.map(result => ({ ...result, pinId: input.pinId })));
    status.textContent = `Resolved ${data.results.filter(result => result.finalUrl).length} of 1 links.`;
    renderPivotLeads();
  } catch (error) {
    status.textContent = `${error.message || 'Unable to resolve links.'} Please retry.`;
  } finally { button.disabled = false; }
}

function isPinnedDiscourseProfile(pin) {
  if (!pin || !(pin.status === 'found' || (pin.status === 'manual' && pin.pinOrigin === 'user_added')) ||
      ['excluded', 'rejected'].includes(pin.analystDisposition) || typeof pin.username !== 'string') return false;
  const url = httpsUrl(pin.url);
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if ((pin.sourceId || pin.name) === 'Hacker News') {
      return parsed.href === `https://news.ycombinator.com/user?id=${encodeURIComponent(pin.username)}`;
    }
    if ((pin.sourceId || pin.name) === 'StackOverflow') {
      if (parsed.href === `https://api.stackexchange.com/2.3/users?order=desc&sort=name&inname=${encodeURIComponent(pin.username)}&site=stackoverflow`) return true;
    }
    if (parsed.search || parsed.hash) return false;
    if (['Stack Overflow', 'StackOverflow'].includes(pin.sourceId || pin.name)) {
      return parsed.origin === 'https://stackoverflow.com' && !parsed.username && !parsed.password &&
        (parsed.pathname === `/users/${encodeURIComponent(pin.username)}` ||
          /^\/users\/[1-9]\d*(?:\/[A-Za-z0-9_-]+)?\/?$/.test(parsed.pathname));
    }
    if ((pin.sourceId || pin.name) === 'GitHub') {
      return parsed.origin === 'https://github.com' &&
        parsed.pathname === `/${encodeURIComponent(pin.username)}`;
    }
    if (/discourse/i.test(pin.name || '')) {
      const target = typeof directProfilePin === 'function' ? directProfilePin(pin.url) : null;
      return target && target.sourceId === (pin.sourceId || pin.name) &&
        target.username === pin.username && parsed.pathname === `/u/${encodeURIComponent(pin.username)}`;
    }
    return (pin.sourceId || pin.name) === 'Reddit' && parsed.origin === 'https://www.reddit.com' &&
      parsed.pathname === `/user/${encodeURIComponent(pin.username)}`;
  } catch (_) { return false; }
}

function renderDiscourseActivity() {
  const select = $('npDiscoursePinSelect');
  const button = $('npFetchDiscourseActivity');
  const list = $('npDiscourseActivityList');
  if (!select || !button || !list) return;
  const eligible = pinnedItems.filter(isPinnedDiscourseProfile);
  const previous = select.value;
  select.innerHTML = eligible.map(pin =>
    `<option value="${escHtml(pin.localId)}">${escHtml(pin.name)} — ${escHtml(pin.username)}</option>`).join('');
  if (eligible.some(pin => pin.localId === previous)) select.value = previous;
  button.disabled = !eligible.length || discourseActivityPending;
  const pin = eligible.find(item => item.localId === select.value) || eligible[0];
  if (!pin) {
    list.innerHTML = '<p class="np-empty">Save (pin) a supported Found profile before fetching its public posts (authored activity).</p>';
    return;
  }
  const activity = typeof sanitiseAuthoredActivity === 'function'
    ? sanitiseAuthoredActivity(pin.authoredActivity, pin) : null;
  if (!activity) {
    list.innerHTML = '<p class="np-empty">No public-post clues saved for this profile yet.</p>';
    return;
  }
  const denominator = activity.coverage.total === null
    ? `${activity.coverage.returned} returned items; total unknown (denominator unknown)`
    : `${activity.coverage.returned} returned items; site-reported total (endpoint total) ${activity.coverage.total}`;
  const stackCoverage = ['Stack Overflow', 'StackOverflow'].includes(activity.sourceId)
    ? ` · users attempted ${activity.coverage.usersAttempted ?? 'unknown'}, matched ${activity.coverage.usersMatched ?? 'unknown'} · items scanned ${activity.coverage.scanned ?? 'unknown'}, shown ${activity.coverage.shown ?? 'unknown'}, truncated ${activity.coverage.truncated === true ? 'yes' : activity.coverage.truncated === false ? 'no' : 'unknown'} · keyless API quota remaining ${activity.quota?.remaining ?? 'unknown'}, state ${activity.quota?.state || 'unknown'}${activity.quota?.backoffUntil ? ` until ${activity.quota.backoffUntil}` : ''}` : '';
  const originNotice = historicalOriginNotice(activity.items.map(item => item.clue?.provenance?.sourceUrl));
  const acquisition = {
    'first-party': 'From the site itself (first-party)', indexed: 'Found through a search index (indexed)',
    'public-archive': 'From a public archive (public-archive)',
  };
  const typeLabels = {
    post: 'Post', topic: 'Topic', reply: 'Reply', comment: 'Comment', issue: 'Issue',
    pull_request: 'Pull request', issue_comment: 'Comment', review: 'Code review',
    review_comment: 'Code review comment', commit_comment: 'Commit comment',
  };
  list.innerHTML = `<p class="np-analyst-note">Recent public posts only, never all · ${escHtml(denominator + stackCoverage)} · lookup observed ${escHtml(formatObservedAt(activity.observedAt))}</p>
    ${activity.items.length ? `<p class="np-analyst-note">Supporting clues only (Tier B). They do not affect any verdict. ${escHtml(historicalPinState(pin))} ${HISTORICAL_LIVE_STATE}</p>` : ''}
    ${originNotice ? `<p class="np-analyst-note">${escHtml(originNotice)}</p>` : ''}
    ${activity.items.length ? activity.items.map(item => {
      const href = safeUrl(item.permalink);
      const provenance = historicalProvenance(item.provenance);
      const clueProvenance = historicalProvenance(item.clue?.provenance);
      const heading = item.context || item.excerpt || 'Public post';
      return `<article class="np-activity-item">
        <div class="np-activity-meta"><span>${escHtml(typeLabels[item.type] || 'Public post')}</span><time>Post date: ${escHtml(formatObservedAt(item.timestamp) || 'unknown')}</time>${Number.isSafeInteger(item.score) ? `<span>Public score: ${escHtml(item.score)}</span>` : ''}</div>
        ${href !== '#' ? `<a class="np-activity-title" href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">${escHtml(heading)}</a>` : `<span class="np-activity-title">${escHtml(heading)}</span>`}
        ${item.context && item.excerpt ? `<p>${escHtml(item.excerpt)}</p>` : ''}
        <details><summary>Source</summary><p>${escHtml(acquisition[item.acquisitionClass] || item.acquisitionClass)} · ${escHtml(provenance.source || 'source unknown')} · ${escHtml(plainEpistemicState(provenance.epistemicState || 'unknown'))} · lookup observed: ${escHtml(formatObservedAt(provenance.observedAt) || 'unknown')} · origin: ${escHtml(clueProvenance.sourceUrl || 'unavailable')}</p></details>
      </article>`;
    }).join('') : '<p class="np-empty">The site answered, but returned no recent public posts clearly attributed to this account.</p>'}`;
}

async function loadDiscourseActivityConfig() {
  const section = $('npAuthoredActivity');
  if (!section) return;
  try {
    const response = await fetch('/api/public-config', {
      cache: 'no-store', signal: AbortSignal.timeout(2500),
    });
    const config = response.ok ? await response.json() : null;
    section.hidden = config?.authoredActivityEnabled !== true;
    indexedSearchConfigured = typeof config?.indexedSearchConfigured === 'boolean' ? config.indexedSearchConfigured : null;
    if ($('npSelectedIndexedStatus') && indexedSearchConfigured === false) {
      $('npSelectedIndexedStatus').textContent = 'Indexed comments unavailable because the search backend is not configured. This does not mean there is no activity.';
    }
  } catch (_) {
    section.hidden = true;
  }
  updateNotepad();
}

async function fetchPinnedDiscourseActivity() {
  const select = $('npDiscoursePinSelect');
  const button = $('npFetchDiscourseActivity');
  const status = $('npDiscourseActivityStatus');
  const pin = pinnedItems.find(item => item.localId === select?.value && isPinnedDiscourseProfile(item));
  if (!pin || !button || !status || discourseActivityPending) return;
  discourseActivityPending = true;
  button.disabled = true;
  status.textContent = 'Complete the extra security check to request public posts.';
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken) throw new Error('Security check failed.');
    status.textContent = 'Requesting one limited page of public posts…';
    const response = await fetch('/api/discourse-activity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: pin.sourceId || pin.name, username: pin.username, profileUrl: pin.url, cfToken }),
    });
    const data = await readApiResponse(response);
    if (response.ok && data?.status === 'unknown') {
      status.textContent = 'Unknown: the account or public activity could not be uniquely verified or is unavailable. Users attempted: unknown; users matched: unknown; items scanned: unknown. This does not mean there is no activity.';
      return;
    }
    const activity = response.ok && typeof sanitiseAuthoredActivity === 'function'
      ? sanitiseAuthoredActivity(data, pin) : null;
    if (!activity) throw new Error(data?.error || 'Public activity could not be verified for this pin.');
    pin.authoredActivity = activity;
    await pinStore.putPin(pin);
    status.textContent = activity.items.length
      ? `Saved ${activity.items.length} public ${activity.items.length === 1 ? 'post' : 'posts'} with this pin.`
      : 'The site answered, but there was nothing new to save.';
    renderDiscourseActivity();
  } catch (error) {
    status.textContent = error.message || 'Public activity is unavailable.';
  } finally {
    discourseActivityPending = false;
    button.disabled = false;
    renderDiscourseActivity();
  }
}

async function compareAvatars() {
  const button = $('npCompareAvatars');
  const status = $('npCompareAvatarsStatus');
  if (!button || !status || button.disabled) return;
  const inputs = [];
  const groups = [];
  for (const pin of pinnedItems) {
    if (pin.status !== 'found' || ['excluded', 'rejected'].includes(pin.analystDisposition)) continue;
    const pictureUrl = httpsUrl(profileView(pin)?.profile?.picture);
    const sourceUrl = httpsUrl(pin.url);
    if (!pictureUrl || !sourceUrl) continue;
    const key = JSON.stringify([pictureUrl, sourceUrl]);
    let index = groups.findIndex(group => group.key === key);
    if (index < 0) {
      if (inputs.length >= 12) continue;
      index = inputs.length;
      inputs.push({ pictureUrl, sourceUrl, handle: pin.username, sourceId: pin.sourceId });
      groups.push({ key, pins: [] });
    }
    groups[index].pins.push(pin);
  }
  if (!inputs.length) { status.textContent = 'No eligible public profile pictures (avatars) to compare.'; return; }
  const results = inputs.map((input, index) => {
    const reference = contentPictureReference(input.pictureUrl);
    const savedPin = groups[index].pins.find(pin => pin.avatarHash &&
      (!Object.hasOwn(pin.avatarHash, 'status') || pin.avatarHash.status === 'ok') &&
      /^[0-9a-f]{16}$/.test(pin.avatarHash.hash || '') &&
      isIsoTimestamp(pin.avatarHash.observedAt) &&
      pin.avatarHash.pictureReference === reference);
    return savedPin ? {
      status: 'ok',
      hash: savedPin.avatarHash.hash,
      observedAt: savedPin.avatarHash.observedAt,
      width: savedPin.avatarHash.width,
      height: savedPin.avatarHash.height,
      format: savedPin.avatarHash.format,
      reused: true,
    } : null;
  });
  const missingIndexes = results.flatMap((result, index) => result ? [] : [index]);
  const reusedSaved = inputs.length - missingIndexes.length;
  button.disabled = true;
  status.textContent = missingIndexes.length
    ? 'Complete the security check to compare profile pictures (avatar images).'
    : 'Comparing saved profile picture hashes…';
  try {
    if (missingIndexes.length) {
      const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
      if (!cfToken) throw new Error('Security check failed.');
      status.textContent = 'Comparing profile pictures…';
      const missingInputs = missingIndexes.map(index => inputs[index]);
      const response = await fetch('/api/avatar-hash', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: missingInputs, cfToken }) });
      const data = await readApiResponse(response);
      if (!response.ok || !Array.isArray(data.results) || data.results.length !== missingInputs.length) {
        throw new Error(data.error || 'Unable to compare profile pictures.');
      }
      missingIndexes.forEach((inputIndex, responseIndex) => { results[inputIndex] = data.results[responseIndex]; });
    }
    const counts = { compared: 0, matched: 0, defaultSuppressed: 0, lowInformation: 0, unsupported: 0, unavailable: 0 };
    const reasons = { invalid_url: 0, redirect_loop: 0, redirect_limit: 0, unsafe_redirect: 0,
      http_error: 0, too_large: 0, timeout: 0, content_mismatch: 0, decode_error: 0,
      network_error: 0, ineligible: 0, other: 0 };
    const formats = { png: 0, jpeg: 0 };
    const unsupportedFormats = { png: 0, jpeg: 0, webp: 0, gif: 0, svg: 0, avif: 0, other: 0 };
    const hashes = results.map(result => result && result.status === 'ok'
      && /^[0-9a-f]{16}$/.test(result.hash || '') && isIsoTimestamp(result.observedAt) ? result.hash : null);
    for (let index = 0; index < inputs.length; index++) {
      const result = results[index] || {};
      if (hashes[index]) {
        counts.compared++;
        if (Object.hasOwn(formats, result.format)) formats[result.format]++;
        if (hashes.some((hash, other) => other !== index && hash && avatarHashDistance(hashes[index], hash) <= 10)) counts.matched++;
      } else if (result.status === 'default_suppressed') counts.defaultSuppressed++;
      else if (result.status === 'low_information') counts.lowInformation++;
      else if (result.status === 'unsupported_format') {
        counts.unsupported++;
        unsupportedFormats[Object.hasOwn(unsupportedFormats, result.format) ? result.format : 'other']++;
      } else {
        counts.unavailable++;
        reasons[Object.hasOwn(reasons, result.reason) ? result.reason : 'other']++;
      }
      const reference = contentPictureReference(inputs[index].pictureUrl);
      for (const pin of groups[index].pins) {
        if (!pinnedItems.includes(pin) || httpsUrl(pin.url) !== inputs[index].sourceUrl
            || pin.status !== 'found' || ['excluded', 'rejected'].includes(pin.analystDisposition)
            || pin.username !== inputs[index].handle || pin.sourceId !== inputs[index].sourceId
            || httpsUrl(profileView(pin)?.profile?.picture) !== inputs[index].pictureUrl) continue;
        if (hashes[index]) {
          pin.avatarHash = { hash: hashes[index], pictureReference: reference, observedAt: result.observedAt,
            width: result.width, height: result.height, format: result.format };
        } else delete pin.avatarHash;
        await pinStore.putPin(pin);
      }
    }
    const limitations = [
      counts.defaultSuppressed && 'default pictures were excluded',
      counts.lowInformation && 'some pictures lacked enough detail',
      counts.unsupported && 'some picture formats are not supported',
      counts.unavailable && 'some pictures could not be retrieved or decoded',
    ].filter(Boolean);
    status.textContent = `${counts.matched ? 'Some profile pictures look alike; see the matching profiles below.' : counts.compared ? 'No similar profile pictures were found among those compared.' : 'No profile pictures could be compared.'}${reusedSaved ? ` Reused saved hashes ${reusedSaved}.` : ''}${limitations.length ? ` Some could not be compared: ${limitations.join('; ')}.` : ''}`;
    renderContentClues();
  } catch (error) {
    status.textContent = error.message || 'Unable to compare profile pictures.';
  } finally { button.disabled = false; }
}

function renderClusters() {
    const summaryEl = $('npClusterSummary');
    const listEl = $('npClusterList');
    const suggestionsEl = $('npClusterSuggestions');
    const dismissedEl = $('npClusterSuggestionDismissals');
    if (!summaryEl || typeof analystState === 'undefined') return;
    const summary = computeClusterSummary(pinnedItems, analystState.clusters);
    summaryEl.innerHTML = `<p>${summary.clusteredPinCount} saved items (pins) in ${summary.distinctClusterCount} groups that may share one source (independence clusters); ${summary.unclusteredPinCount} not grouped (unclustered).</p>
      ${summary.singleClusterCorroboration ? '<p class="np-analyst-warning">All confirmed saved items sit in one group (independence cluster). The supporting evidence (corroboration) may rest on one origin; treat it as one source until independence is established.</p>' : ''}
      ${summary.unclusteredConfirmed ? `<p class="np-analyst-note">${pinnedItems.filter(pin => pin.analystDisposition === 'confirmed' && !pin.analystCluster?.id).length} confirmed saved item(s) are not in a group yet. Supporting-evidence counts (corroboration) are incomplete until they are grouped or marked independent.</p>` : ''}`;
    if (listEl) {
      listEl.innerHTML = analystState.clusters.map(cluster => {
        const members = pinnedItems.filter(pin => pin.analystCluster?.id === cluster.id);
        return `<article class="np-cluster-card"><strong>${escHtml(cluster.label)}</strong>
          <span>${members.length} pin(s)</span>
          <ul>${members.map(pin => `<li>${escHtml(`${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`)}</li>`).join('')}</ul>
          <button type="button" data-cluster-rename="${escHtml(cluster.id)}">Rename</button></article>`;
      }).join('') || '<p class="np-empty">No groups (clusters) yet.</p>';
      listEl.querySelectorAll('[data-cluster-rename]').forEach(button => button.addEventListener('click', () => {
        const cluster = analystState.clusters.find(item => item.id === button.dataset.clusterRename);
        if (!cluster) return;
        const label = window.prompt('Group label (cluster):', cluster.label);
        if (label === null || !label.trim()) return;
        const reason = window.prompt('Reason for renaming (optional):') || '';
        renameCluster(cluster.id, label, reason);
        updateNotepad();
      }));
    }
    if (suggestionsEl) {
      const suggestions = computeClusterSuggestions(pinnedItems, analystState);
      suggestionsEl.innerHTML = `<h4>Suggested groupings</h4>${suggestions.length ? suggestions.map(item =>
        `<article class="np-cluster-card"><strong>${escHtml(item.basis.replace(/_/g, ' '))}</strong>
          <p>${escHtml(item.detail)}</p><ul>${item.pinLabels.map(label => `<li>${escHtml(label)}</li>`).join('')}</ul>
          ${item.mergesClusters ? '<p class="np-analyst-warning">Confirming this suggestion moves saved items (pins) between existing groups (clusters).</p>' : ''}
          <p class="np-analyst-note">Suggestion only — signals of a shared origin do not prove the same person or account. Confirm only if you judge these pins share an origin.</p>
          <label>Assign to group <select data-suggestion-cluster="${escHtml(item.key)}">
            <option value="">Choose group (cluster)</option>${analystState.clusters.map(cluster => `<option value="${escHtml(cluster.id)}">${escHtml(cluster.label)}</option>`).join('')}
            <option value="__new__">New group (cluster)…</option></select></label>
          <button type="button" data-suggestion-confirm="${escHtml(item.key)}">Confirm grouping</button>
          <button type="button" data-suggestion-dismiss="${escHtml(item.key)}">Dismiss</button>
          <button type="button" data-suggestion-annotate="${escHtml(item.key)}">Annotate</button></article>`).join('')
        : '<p class="np-empty">No current suggestions.</p>'}`;
      const byKey = key => suggestions.find(item => item.key === key);
      suggestionsEl.querySelectorAll('[data-suggestion-confirm]').forEach(button => button.addEventListener('click', () => {
        const item = byKey(button.dataset.suggestionConfirm);
        const select = suggestionsEl.querySelector(`[data-suggestion-cluster="${CSS.escape(button.dataset.suggestionConfirm)}"]`);
        if (!item || !select?.value) return;
        let destination = select.value;
        if (destination === '__new__') {
          destination = window.prompt('New group label (cluster):') || '';
          if (!destination.trim()) return;
        }
        confirmClusterSuggestion(item, destination);
        updateNotepad();
      }));
      suggestionsEl.querySelectorAll('[data-suggestion-dismiss]').forEach(button => button.addEventListener('click', () => {
        const item = byKey(button.dataset.suggestionDismiss);
        const reason = window.prompt('Reason for dismissing this suggestion:');
        if (item && reason && reason.trim()) dismissClusterSuggestion(item, reason);
        updateNotepad();
      }));
      suggestionsEl.querySelectorAll('[data-suggestion-annotate]').forEach(button => button.addEventListener('click', () => {
        const item = byKey(button.dataset.suggestionAnnotate);
        const reason = window.prompt('Your note (analyst note):');
        if (item && reason && reason.trim()) recordAnalystAction({ type: 'annotate',
          targetLabel: item.pinLabels.join(', '), reason: stripControls(reason, 1000).trim() });
        updateNotepad();
      }));
    }
    if (dismissedEl) {
      const dismissed = analystState.clusterSuggestionDismissals.filter(item => item.restoredAt === null);
      dismissedEl.innerHTML = dismissed.length ? `<ul>${dismissed.map(item =>
        `<li>${escHtml(item.basis.replace(/_/g, ' '))} suggestion
          <button type="button" data-cluster-suggestion-restore="${escHtml(item.key)}">Restore</button></li>`).join('')}</ul>`
        : '<p class="np-empty">No dismissed suggestions.</p>';
      dismissedEl.querySelectorAll('[data-cluster-suggestion-restore]').forEach(button => button.addEventListener('click', () => {
        restoreClusterSuggestionDismissal(button.dataset.clusterSuggestionRestore);
        updateNotepad();
      }));
    }
}

function renderHandling() {
    if (typeof analystState === 'undefined') return;
    const state = analystState;
    const select = $('npCaseHandling');
    const note = $('npCaseHandlingNote');
    const summaryEl = $('npHandlingSummary');
    const checkpoint = $('npExportCheckpoint');
    if (select && document.activeElement !== select) select.value = state.caseHandling || '';
    if (note && document.activeElement !== note) note.value = state.caseHandlingNote || '';
    const plan = planHandlingExport(pinnedItems, state);
    if (summaryEl) summaryEl.innerHTML = `<p>Sharing rules (handling): ${plan.localOnlyPins.length} keep on this device only (local-only) · ${plan.conditionsPins.length} share with conditions · ${plan.shareableCount} shareable · ${plan.unmarkedCount} not marked (unmarked).</p>
      <p class="np-analyst-note">Unmarked does not mean cleared to share. CSV and scan JSON exports are not handling-checked.</p>`;
    if (checkpoint && checkpoint.dataset.exportKind && plan.requiresCheckpoint) {
      checkpoint.innerHTML = `<div role="group" aria-label="Before you export: sharing rules (handling checkpoint)">
        <p>${plan.localOnlyPins.length
          ? 'This export includes items marked local only. A full export contains them, marked.'
          : 'No local-only pins are currently marked; review any conditions and the unmarked count before export.'}
          A redacted export leaves out keep-on-this-device items (local-only pins), their saved page copies, and log entries about them. Free-text notes, “what you need to decide” text (requirement), and possible-explanation text (hypothesis) are not scrubbed and may mention excluded items — review them before sharing. Markings are handling instructions, not encryption.</p>
        <ul>${state.caseHandling ? `<li>Sharing rule for this case (case handling): ${escHtml(state.caseHandling)}</li>` : ''}
          ${plan.localOnlyPins.map(pin => `<li>Keep on this device only (local only): ${escHtml(pin.label)}</li>`).join('')}
          ${plan.conditionsPins.map(pin => `<li>${escHtml(pin.label)} — conditions: ${escHtml(pin.note)}</li>`).join('')}
          <li>${plan.unmarkedCount} pin(s) are unmarked; unmarked is not clearance to share.</li></ul>
        <div class="np-analyst-actions">
          <button type="button" data-checkpoint-cancel>Cancel</button>
          ${plan.redactionAvailable ? '<button type="button" data-checkpoint-mode="redacted">Export redacted copy</button>' : ''}
          <button type="button" data-checkpoint-mode="full">Export full copy anyway</button>
        </div></div>`;
    } else if (checkpoint) {
      if (!plan.requiresCheckpoint) delete checkpoint.dataset.exportKind;
      checkpoint.innerHTML = '';
    }
    if (checkpoint) {
      checkpoint.querySelector('[data-checkpoint-cancel]')?.addEventListener('click', () => {
        delete checkpoint.dataset.exportKind;
        checkpoint.innerHTML = '';
      });
      checkpoint.querySelectorAll('[data-checkpoint-mode]').forEach(button => button.addEventListener('click', () => {
        const mode = button.dataset.checkpointMode;
        const kind = checkpoint.dataset.exportKind;
        delete checkpoint.dataset.exportKind;
        checkpoint.innerHTML = '';
        if (kind === 'markdown') exportMarkdown(mode); else exportCaseBundle(mode);
      }));
    }
    if (select && !select.dataset.bound) {
      select.dataset.bound = '1';
      select.addEventListener('change', () => {
        let code = select.value || null;
        let conditions = note?.value || '';
        const currentHandling = analystState.caseHandling;
        if (code === 'share_with_conditions') {
          conditions = window.prompt('Conditions for sharing (required):', conditions) || '';
          if (!conditions.trim()) { select.value = currentHandling || ''; return; }
        }
        const reason = window.prompt('Reason for changing the sharing rule for this case (case handling) (required for restrictive markings or downgrades):') || '';
        if ((code === 'local_only' || code === 'share_with_conditions'
            || (currentHandling && (!code || handlingRank(code) < handlingRank(currentHandling)))) && !reason.trim()) {
          select.value = currentHandling || '';
          return;
        }
        setCaseHandling(code, conditions, reason);
        updateNotepad();
      });
    }
}

function hasAnalystStateEntries() {
    if (typeof analystState === 'undefined') return false;
    const ach = analystState.ach || emptyAchState();
    return Boolean(analystState.requirement || analystState.actions?.length || analystState.caseHandling
      || analystState.clusters?.length || analystState.nextProbeTasks?.length
      || analystState.nextProbeDismissals?.length || analystState.clusterSuggestionDismissals?.length
      || analystState.pivotLeadReviews?.length
      || Object.keys(ach.ratings || {}).length || Object.keys(ach.diagnosticity || {}).length
      || Object.keys(ach.hypothesisNotes || {}).length || ach.assumptions?.length || ach.sensitivity?.length);
}

function pinEvidenceActionsHtml(pin, index) {
  if (!(pin.status === 'found' || (pin.status === 'manual' && pin.pinOrigin === 'user_added'))) return '';
  const validHandle = /^[A-Za-z0-9._-]{1,50}$/.test(pin.username || '');
  const excluded = ['excluded', 'rejected'].includes(pin.analystDisposition);
  const archiveAvailable = !excluded && $('npArchiveSection')?.hidden === false && pin.url && safeCaseUrl(pin.url) !== '#' && validHandle;
  const activityAvailable = !excluded && $('npAuthoredActivity')?.hidden === false && isPinnedDiscourseProfile(pin);
  const selectedIndexedAvailable = !excluded && $('npArchiveSection')?.hidden === false && Boolean(indexedPinTarget(pin));
  const profile = profileView(pin)?.profile;
  const avatarAvailable = !excluded && httpsUrl(pin.url) && httpsUrl(profile?.picture);
  const actions = [
    [activityAvailable, 'activity', 'See public posts/comments'],
    [archiveAvailable, 'archive', 'Look up archived captures'],
    [archiveAvailable, 'indexed', 'Search indexed mentions'],
    [selectedIndexedAvailable, 'selectedIndexed', 'Search indexed comments for this profile'],
    [avatarAvailable, 'avatars', 'Compare profile pictures'],
  ].filter(([available]) => available);
  return `<details class="np-pin-evidence"><summary>More evidence from this profile</summary>
    <p class="np-analyst-note">Opens the matching tool below. Nothing is fetched until you confirm there. Clues only, not proof of identity.</p>
    ${excluded ? '<p class="np-analyst-note">Include this saved profile before using these shortcuts.</p>' : ''}
    ${actions.map(([, action, label]) => `<button type="button" data-pin-evidence="${action}" data-pin-idx="${index}">${label}</button>`).join('')}
    ${selectedIndexedAvailable && indexedSearchConfigured === false ? '<p class="np-analyst-note">Indexed comments unavailable because the search backend is not configured. This does not mean there is no activity.</p>' : ''}
    ${!activityAvailable && !excluded ? '<p class="np-analyst-note">Public posts can only be fetched for GitHub, Hacker News, Reddit, Stack Overflow and Discourse profiles.</p>' : ''}
  </details>`;
}

function openPinEvidenceAction(pin, action) {
  if (!pin || !(pin.status === 'found' || (pin.status === 'manual' && pin.pinOrigin === 'user_added')) ||
      ['excluded', 'rejected'].includes(pin.analystDisposition) || !pinnedItems.includes(pin)) return;
  const available = {
    activity: $('npAuthoredActivity')?.hidden === false && isPinnedDiscourseProfile(pin),
    archive: $('npArchiveSection')?.hidden === false && pin.url && safeCaseUrl(pin.url) !== '#' && /^[A-Za-z0-9._-]{1,50}$/.test(pin.username || ''),
    indexed: $('npArchiveSection')?.hidden === false && pin.url && safeCaseUrl(pin.url) !== '#' && /^[A-Za-z0-9._-]{1,50}$/.test(pin.username || ''),
    selectedIndexed: $('npArchiveSection')?.hidden === false && Boolean(indexedPinTarget(pin)),
    avatars: true,
  };
  if (!available[action]) return;
  const sectionId = { activity: 'npAuthoredActivity', archive: 'npArchiveDetails', indexed: 'npArchiveDetails', selectedIndexed: 'npArchiveDetails', avatars: 'npCompareSection' }[action];
  const section = $(sectionId);
  if (!section) return;
  const group = $('npEvidenceGroup');
  if (group) {
    group.open = true;
    group.querySelectorAll('details').forEach(details => { details.open = false; });
  }
  section.open = true;
  if (action === 'activity') {
    const select = $('npDiscoursePinSelect');
    if (!select || ![...select.options].some(option => option.value === pin.localId)) return;
    select.value = pin.localId;
    renderDiscourseActivity();
  } else if (action === 'archive' || action === 'indexed') {
    const select = $('npArchivePin');
    if (!select || ![...select.options].some(option => option.value === pin.localId)) return;
    select.value = pin.localId;
    if ($('npArchiveHandle')) $('npArchiveHandle').value = pin.username;
  } else if (action === 'selectedIndexed') {
    const select = $('npSelectedIndexedPin');
    if (!select || ![...select.options].some(option => option.value === pin.localId)) return;
    select.value = pin.localId;
  }
  const target = $({ activity: 'npFetchDiscourseActivity', archive: 'npArchiveLookup', indexed: 'npIndexedLookup', selectedIndexed: 'npSelectedIndexedLookup', avatars: 'npCompareAvatars' }[action]);
  target?.focus();
  target?.scrollIntoView({ block: 'nearest' });
}

function updateNotepad() {
  const npPins     = $('npPins');
  const npPinCount = $('npPinCount');
  if (!npPins) return;
  if (typeof renderRequirement === 'function') renderRequirement();
  if (typeof renderAchWorksheet === 'function') renderAchWorksheet();
  if (typeof renderAnalystLog === 'function') renderAnalystLog();
  if (typeof renderPivotLeads === 'function') renderPivotLeads();
  if (typeof renderContentClues === 'function') renderContentClues();
  if (typeof renderDiscourseActivity === 'function') renderDiscourseActivity();
  if (typeof renderArchiveClues === 'function') renderArchiveClues();
  if (typeof renderNextProbe === 'function') renderNextProbe();
  if (typeof renderClusters === 'function') renderClusters();
  if (typeof renderHandling === 'function') renderHandling();
  const analystControlsEnabled = typeof ANALYST_AXES !== 'undefined'
    && typeof ANALYST_DISPOSITIONS !== 'undefined'
    && typeof sanitiseAnalystGrade === 'function';
  npPinCount.textContent = pinnedItems.length;
  if (!pinnedItems.length) {
    npPins.innerHTML = '<span class="np-empty">No saved items yet — click 📌 on a result card to save (pin) it</span>';
    const clearBtn = $('npClearSaved');
    const hasAnalystState = hasAnalystStateEntries();
    if (clearBtn) clearBtn.style.display = (Object.keys(captures).length || hasAnalystState) ? '' : 'none';
    renderCaptures();
    return;
  }
  npPins.innerHTML = pinnedItems.map((p, i) => {
    const view = p.status === 'found' && p.profile ? profileView(p) : null;
    const profile = view?.profile || null;
    const enrichment = view?.enrichment || null;
    const href = p.url ? escHtml(safeUrl(p.url)) : '#';
    const linkHtml = (href !== '#' && p.url)
      ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${escHtml(p.name)}</a>`
      : `<span>${escHtml(p.name)}</span>`;
    const cap = p.url ? captures[p.url] : (captures[p.captureId] || captures[p.localId]);
    const m   = cap ? (cap.metadata || {}) : null;
    const metaHtml = m ? (() => {
      const title = (m.title || m.ogTitle || '').slice(0, 80);
      const desc  = (m.description || '').slice(0, 120);
      return `<div class="np-pin-meta">${title ? `<div class="np-pin-meta-title">${escHtml(title)}</div>` : ''}${desc ? `<div class="np-pin-meta-desc">${escHtml(desc)}</div>` : ''}</div>`;
    })() : (p.url && !cap ? '<div class="np-pin-meta np-pin-meta-loading">◌ fetching…</div>' : '');
    const evidenceParts = [];
    if (Array.isArray(p.reasonCodes) && p.reasonCodes.length) evidenceParts.push(`Reasons: ${p.reasonCodes.join(', ')}`);
    if (p.evidence && p.evidence.checkedAt) evidenceParts.push(`Checked: ${p.evidence.checkedAt}`);
    const pinHandling = analystControlsEnabled ? sanitiseAnalystHandling(p.analystHandling) : null;
    const displayValue = value => {
      const text = value.replace(/_/g, ' ');
      return text.charAt(0).toUpperCase() + text.slice(1);
    };
    const caseHandling = typeof analystState !== 'undefined' ? analystState.caseHandling || null : null;
    const pinHandlingRank = ({ local_only: 3, share_with_conditions: 2, shareable: 1 })[pinHandling] || 0;
    const caseHandlingRank = ({ local_only: 3, share_with_conditions: 2, shareable: 1 })[caseHandling] || 0;
    const effectiveHandling = caseHandling === 'local_only' ? 'local_only'
      : pinHandlingRank > caseHandlingRank ? pinHandling : caseHandling;
    const handlingDiffers = caseHandling !== pinHandling;
    const handlingLabel = effectiveHandling
      ? handlingDiffers
        ? `${displayValue(effectiveHandling)} (${effectiveHandling === caseHandling ? 'case-level' : 'pin-level'}); ${effectiveHandling === caseHandling ? 'pin' : 'case'} ${effectiveHandling === caseHandling ? (pinHandling ? displayValue(pinHandling) : 'unmarked') : (caseHandling ? displayValue(caseHandling) : 'unmarked')}`
        : displayValue(effectiveHandling) : '';
    const disposition = analystControlsEnabled && ANALYST_DISPOSITIONS.includes(p.analystDisposition)
      ? p.analystDisposition : 'unreviewed';
    return `<div class="np-pin-item${disposition === 'excluded' ? ' np-analyst-excluded' : ''}">
      <div class="np-pin-row">
        <span class="np-pin-status ${escHtml(p.status)}">${escHtml(p.status)}</span>
        ${linkHtml}
        <button class="np-unpin" data-unpin-idx="${i}" title="Remove">✕</button>
      </div>
      ${p.pinOrigin === 'user_added' ? '<div class="np-analyst-note">User-added URL; not scan-verified. This does not establish that the account exists or belongs to anyone.</div>' : ''}
      ${profile ? profileBlockHtml(profile, p.profileProvenance || {}, enrichment, Object.prototype.hasOwnProperty.call(p, 'enrichment')) : ''}
      ${captureHonestyHtml(p)}
      ${pinEvidenceActionsHtml(p, i)}
      ${typeof p.confidence === 'number' || p.evidenceStrengthBucket ? `<div class="np-pin-meta"><strong>Status evidence:</strong> ${escHtml(statusEvidenceStrength(p))}. ${escHtml(STATUS_EVIDENCE_NOTE)}</div>` : ''}
      ${signalDescription(p) ? `<div class="np-pin-meta">${escHtml(signalDescription(p))}</div>` : ''}
      ${typeof exportCalibration === 'function' && exportCalibration(p.calibration, p.status) ? `<div class="np-pin-meta">${escHtml(p.calibration.sentence)}</div>` : ''}
      ${evidenceParts.length ? `<div class="np-pin-meta">${evidenceParts.map(escHtml).join(' · ')}</div>` : ''}
      ${disposition !== 'unreviewed' ? `<div class="np-analyst-note">Your decision on this item (analyst disposition): ${escHtml(displayValue(disposition))}</div>` : ''}
      ${effectiveHandling ? `<span class="np-handling-badge${effectiveHandling === 'local_only' ? ' is-local-only' : ''}">${escHtml(handlingLabel)}</span>` : ''}
      ${analystControlsEnabled ? `<div class="np-analyst-grade np-analyst-markings">
        <label>Sharing rule (handling marking)
          <select data-pin-handling="${i}">
            <option value=""${!pinHandling ? ' selected' : ''}>Unmarked</option>
            ${ANALYST_HANDLING.map(code => `<option value="${code}"${pinHandling === code ? ' selected' : ''}>${escHtml(displayValue(code))}</option>`).join('')}
          </select></label>
      </div>
      <div class="np-analyst-actions">
        ${[['confirmed', 'Confirm'], ['rejected', 'Reject'], ['excluded', 'Exclude']]
          .map(([value, label]) => `<button type="button" data-disposition="${value}" data-pin-idx="${i}"${disposition === value ? ' disabled' : ''}>${label}</button>`).join('')}
        ${disposition !== 'unreviewed' ? `<button type="button" data-disposition="unreviewed" data-pin-idx="${i}">Include</button>` : ''}
        <button type="button" data-annotate-pin="${i}">Annotate</button>
      </div>` : ''}
      ${metaHtml}
      ${cap && cap.screenshot && safeImageMime(cap.mimeType) && validBase64(cap.screenshot)
        ? `<img class="np-pin-shot" alt="Page screenshot" src="data:${escHtml(cap.mimeType)};base64,${cap.screenshot}">${p.url ? `<button class="np-capture-dl" data-dl-pin-image="${escHtml(p.url)}">↓ image</button>` : ''}`
        : ''}
      ${cap && cap.screenshotEvicted ? '<div class="np-pin-meta">screenshot cleared to save space — download to keep</div>' : ''}
      ${p.captureError ? `<div class="np-pin-meta np-pin-capture-error">${escHtml(p.captureError)}</div>` : ''}
      <button class="np-capture-free" data-capture-idx="${i}">Capture metadata free (512 KiB)</button>
      ${paidCaptureControlsHtml(i)}
    </div>`;
  }).join('');
  npPins.querySelectorAll('[data-pin-evidence]').forEach(button => {
    button.addEventListener('click', () => openPinEvidenceAction(pinnedItems[Number(button.dataset.pinIdx)], button.dataset.pinEvidence));
  });
  npPins.querySelectorAll('[data-dl-pin-image]').forEach(btn => {
    btn.addEventListener('click', () => downloadCaptureImage(btn.dataset.dlPinImage));
  });
  const clearBtn = $('npClearSaved');
  const hasAnalystState = hasAnalystStateEntries();
  if (clearBtn) clearBtn.style.display = (pinnedItems.length || Object.keys(captures).length || hasAnalystState) ? '' : 'none';
  renderCaptures();
  npPins.querySelectorAll('.np-capture-meta').forEach(btn => {
    btn.addEventListener('click', () => captureMetadataPin(Number(btn.dataset.captureIdx), btn, 'metadata'));
  });
  npPins.querySelectorAll('.np-capture-shot').forEach(btn => {
    btn.addEventListener('click', () => captureMetadataPin(Number(btn.dataset.captureIdx), btn, 'screenshot'));
  });
  npPins.querySelectorAll('.np-capture-free').forEach(btn => {
    btn.addEventListener('click', () => captureFreePin(Number(btn.dataset.captureIdx), btn));
  });
  npPins.querySelectorAll('[data-grade-axis]').forEach(select => {
    select.addEventListener('change', () => {
      const pin = pinnedItems[Number(select.dataset.pinIdx)];
      if (pin) setPinGradeAxis(pin, select.dataset.gradeAxis, select.value || null);
      updateNotepad();
    });
  });
  npPins.querySelectorAll('[data-pin-cluster]').forEach(select => {
    select.addEventListener('change', () => {
      const pin = pinnedItems[Number(select.dataset.pinCluster)];
      if (!pin) return;
      let clusterId = select.value || null;
      if (clusterId === '__new__') {
        if (analystState.actions.length + 2 > ANALYST_MAX_ACTIONS) {
          showCaseWarning('Analyst action limit reached in this browser — export your case file (case bundle) before adding more.');
          updateNotepad();
          return;
        }
        const label = window.prompt('New group label (independence cluster):');
        if (label === null || !label.trim()) { updateNotepad(); return; }
        const cluster = createCluster(label);
        if (!cluster) { updateNotepad(); return; }
        clusterId = cluster.id;
      }
      assignPinCluster(pin, clusterId);
      updateNotepad();
    });
  });
  npPins.querySelectorAll('[data-pin-handling]').forEach(select => {
    select.addEventListener('change', () => {
      const pin = pinnedItems[Number(select.dataset.pinHandling)];
      if (!pin) return;
      const code = select.value || null;
      let note = pin.analystHandlingNote || '';
      if (code === 'share_with_conditions') {
        note = window.prompt('Conditions for sharing (required):', note) || '';
        if (!note.trim()) { updateNotepad(); return; }
      }
      const reason = window.prompt('Reason for changing the sharing rule for this saved item (pin handling) (required for restrictive markings or downgrades):') || '';
      const previous = pin.analystHandling || null;
      if ((code === 'local_only' || code === 'share_with_conditions'
          || (previous && (!code || handlingRank(code) < handlingRank(previous)))) && !reason.trim()) {
        updateNotepad();
        return;
      }
      setPinHandling(pin, code, note, reason);
      updateNotepad();
    });
  });
  npPins.querySelectorAll('[data-disposition]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pin = pinnedItems[Number(btn.dataset.pinIdx)];
      if (!pin) return;
      let reason = '';
      if (btn.dataset.disposition !== 'unreviewed') {
        reason = window.prompt('Reason for this decision (analyst disposition):');
        if (reason === null || !reason.trim()) return;
      }
      setPinDisposition(pin, btn.dataset.disposition, reason);
      updateNotepad();
    });
  });
  npPins.querySelectorAll('[data-annotate-pin]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pin = pinnedItems[Number(btn.dataset.annotatePin)];
      if (!pin) return;
      const text = window.prompt('Your note (analyst note):');
      if (text === null || !text.trim()) return;
      annotatePin(pin, text);
      updateNotepad();
    });
  });
  npPins.querySelectorAll('.np-unpin').forEach(btn => {
    btn.addEventListener('click', () => {
      const removed = pinnedItems.splice(Number(btn.dataset.unpinIdx), 1)[0];
      if (removed) {
        pinStore.deletePin(removed);
        if (removed.url && !pinnedItems.some(p => p.url === removed.url)) {
          delete captures[removed.url]; pinStore.deleteCapture(removed.url);
        }
        const matchingResultIndex = results.findIndex(result => samePinIdentity(result, removed));
        const pb = matchingResultIndex < 0 ? null
          : resultsGrid.querySelector(`.result-card[data-result-index="${matchingResultIndex}"] .pin-btn`);
        if (pb) {
          pb.classList.remove('pinned');
          setPinButtonLabel(pb, false);
        }
      }
      updateNotepad();
    });
  });
}

function renderAchWorksheet() {
  const container = $('npAchWorksheet');
  if (!container) return;
  const ach = sanitiseAchState(analystState.ach);
  const pinRows = pinnedItems.map((pin, index) => {
    const id = ensurePinId(pin);
    const label = `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`;
    const verdict = ` [${STATUS_LABEL[pin.status] || String(pin.status || 'unknown').toUpperCase()}]`;
    const ratingOptions = value => `<option value="">Not rated</option>${ACH_RATINGS.map(rating =>
      `<option value="${escHtml(rating)}"${value === rating ? ' selected' : ''}>${escHtml(rating.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()))}</option>`).join('')}`;
    const diagnosticity = ach.diagnosticity[id] || '';
    return `<tr><td>${escHtml(label)}${escHtml(verdict)}${ACH_HYPOTHESES.map(hypothesis =>
      `<label>${escHtml(hypothesis.label)}<select data-ach-rating="${escHtml(id)}" data-ach-hypothesis="${escHtml(hypothesis.id)}" aria-label="${escHtml(label)} — ${escHtml(hypothesis.label)}">${ratingOptions(ach.ratings[id]?.[hypothesis.id])}</select></label>`).join('')}
      <label>How much this separates the explanations (diagnosticity)<select data-ach-diagnosticity="${escHtml(id)}" aria-label="${escHtml(label)} — How much this separates the explanations (diagnosticity)"><option value="">Not rated</option>${ACH_DIAGNOSTICITY.map(v =>
        `<option value="${v}"${diagnosticity === v ? ' selected' : ''}>${escHtml(v.charAt(0).toUpperCase() + v.slice(1))}</option>`).join('')}</select></label></td></tr>`;
  }).join('');
  let html = '';
  if (!pinnedItems.length) html += '<p class="np-empty">Save (pin) evidence first, then rate it against each possible explanation (hypothesis) here.</p>';
  else html += `<p class="np-analyst-note">High means this evidence sits very differently with different possible explanations (hypotheses). Low means it fits most of them about equally.</p>
    <details><summary>What each explanation means (hypothesis meanings)</summary><ul>${ACH_HYPOTHESIS_GLOSSES.map(item => `<li><strong>${escHtml(item.label)}:</strong> ${escHtml(item.gloss)}</li>`).join('')}</ul></details>
    <div class="np-analyst-log"><table><tbody>${pinRows}</tbody></table></div>
    <h4>Ratings summary</h4><p class="np-analyst-note">Counts of your ratings over pinned evidence. This is not a score and does not rank the possible explanations (hypotheses).</p>
    ${achSummaryHtml(ach)}`;
  html += `<details><summary>Notes on each possible explanation (hypothesis)</summary>`;
  for (const hypothesis of ACH_HYPOTHESES) {
    html += `<label>${escHtml(hypothesis.label)}<textarea maxlength="2000" data-ach-note="${escHtml(hypothesis.id)}">${escHtml(ach.hypothesisNotes[hypothesis.id] || '')}</textarea></label>
      <button type="button" data-ach-note-save="${escHtml(hypothesis.id)}">Save ${escHtml(hypothesis.label)} note</button>`;
  }
  html += `</details><details><summary>Key assumptions</summary>
    <p class="np-analyst-note">Things your assessment depends on that the evidence itself does not show.</p>`;
  for (const item of ach.assumptions) {
    html += `<div class="np-analyst-log-entry" data-assumption-entry="${escHtml(item.id)}">
      <label>Assumption<textarea maxlength="1000" data-assumption-text="${escHtml(item.id)}">${escHtml(item.text)}</textarea></label>
      <label>Note<input maxlength="1000" data-assumption-note="${escHtml(item.id)}" value="${escHtml(item.note)}"></label>
      <label>Status<select data-assumption-status="${escHtml(item.id)}">${ACH_ASSUMPTION_STATUSES.map(v =>
        `<option value="${v}"${item.status === v ? ' selected' : ''}>${escHtml(v.charAt(0).toUpperCase() + v.slice(1))}</option>`).join('')}</select></label>
      <details><summary>Saved items this rests on (basis pins)</summary>${pinnedItems.map(pin => `<label><input type="checkbox" data-assumption-basis="${escHtml(item.id)}" value="${escHtml(ensurePinId(pin))}"${item.basisPinIds.includes(ensurePinId(pin)) ? ' checked' : ''}>${escHtml(pin.name || 'Source')}</label>`).join('')}</details>
      <button type="button" data-assumption-save="${escHtml(item.id)}">Save assumption</button>
      <button type="button" data-assumption-remove="${escHtml(item.id)}">Remove</button></div>`;
  }
  html += `<form class="np-analyst-form" id="npAchAssumptionForm"><label>Assumption<input name="text" maxlength="1000" required></label>
    <label>Note<input name="note" maxlength="1000"></label><label>Status<select name="status">${ACH_ASSUMPTION_STATUSES.map(v =>
      `<option value="${v}">${escHtml(v.charAt(0).toUpperCase() + v.slice(1))}</option>`).join('')}</select></label>
    <details><summary>Saved items this rests on (basis pins)</summary>${pinnedItems.map(pin => `<label><input type="checkbox" name="basis" value="${escHtml(ensurePinId(pin))}">${escHtml(pin.name || 'Source')}</label>`).join('')}</details>
    <button type="submit">Add assumption</button></form></details>`;
  html += `<details><summary>What if key evidence is wrong? (sensitivity)</summary><p class="np-analyst-note">What would change if key evidence turned out to be wrong or was removed?</p>`;
  for (const item of ach.sensitivity) {
    html += `<div class="np-analyst-log-entry" data-sensitivity-entry="${escHtml(item.id)}">
      <label>What if<textarea maxlength="1000" data-sensitivity-text="${escHtml(item.id)}">${escHtml(item.text)}</textarea></label>
      <label>Outcome<select data-sensitivity-outcome="${escHtml(item.id)}">${ACH_SENSITIVITY_OUTCOMES.map(v =>
        `<option value="${v}"${item.outcome === v ? ' selected' : ''}>${escHtml(v.replace(/_/g, ' '))}</option>`).join('')}</select></label>
      <label>Saved item it targets (target pin)<select data-sensitivity-target="${escHtml(item.id)}"><option value="">None</option>${pinnedItems.map(pin =>
        `<option value="${escHtml(ensurePinId(pin))}"${item.targetPinId === ensurePinId(pin) ? ' selected' : ''}>${escHtml(pin.name || 'Source')}</option>`).join('')}</select></label>
      <label>Assumption<select data-sensitivity-assumption="${escHtml(item.id)}"><option value="">None</option>${ach.assumptions.map(a =>
        `<option value="${escHtml(a.id)}"${item.assumptionId === a.id ? ' selected' : ''}>${escHtml(a.text)}</option>`).join('')}</select></label>
      ${ACH_HYPOTHESES.map(h => `<label><input type="checkbox" data-sensitivity-affected="${escHtml(item.id)}" value="${h.id}"${item.affectedHypothesisIds.includes(h.id) ? ' checked' : ''}>${escHtml(h.label)}</label>`).join('')}
      <label>Note<input maxlength="1000" data-sensitivity-note="${escHtml(item.id)}" value="${escHtml(item.note)}"></label>
      <button type="button" data-sensitivity-save="${escHtml(item.id)}">Save what-if check</button>
      <button type="button" data-sensitivity-remove="${escHtml(item.id)}">Remove</button></div>`;
  }
  html += `<form class="np-analyst-form" id="npAchSensitivityForm"><label>What if<input name="text" maxlength="1000" required></label>
    <label>Outcome<select name="outcome">${ACH_SENSITIVITY_OUTCOMES.map(v => `<option value="${v}">${escHtml(v.replace(/_/g, ' '))}</option>`).join('')}</select></label>
    <label>Saved item it targets (target pin)<select name="target"><option value="">None</option>${pinnedItems.map(pin => `<option value="${escHtml(ensurePinId(pin))}">${escHtml(pin.name || 'Source')}</option>`).join('')}</select></label>
    <label>Assumption<select name="assumption"><option value="">None</option>${ach.assumptions.map(a => `<option value="${escHtml(a.id)}">${escHtml(a.text)}</option>`).join('')}</select></label>
    ${ACH_HYPOTHESES.map(h => `<label><input type="checkbox" name="affected" value="${h.id}">${escHtml(h.label)}</label>`).join('')}
    <label>Note<input name="note" maxlength="1000"></label><button type="submit">Add what-if check (sensitivity)</button></form></details>`;
  container.innerHTML = html;
  bindAchWorksheetEvents(container);
}

function achSummaryHtml(ach) {
  const summary = achRatingsSummary(ach, pinnedItems.map(pin => ensurePinId(pin)));
  return `<table><thead><tr><th>Hypothesis</th><th>Consistent</th><th>Inconsistent</th><th>Strongly inconsistent</th><th>Neutral / not applicable</th><th>Unrated</th></tr></thead><tbody>${summary.map(row =>
    `<tr><td>${escHtml(row.label)}</td><td>${row.counts.consistent}</td><td>${row.counts.inconsistent}</td><td>${row.counts.stronglyInconsistent}</td><td>${row.counts.neutralOrNotApplicable}</td><td>${row.counts.unrated}</td></tr>`).join('')}</tbody></table>`;
}

function bindAchWorksheetEvents(container) {
  container.querySelectorAll('[data-ach-rating]').forEach(select => select.addEventListener('change', () => {
    setAchRating(select.dataset.achRating, select.dataset.achHypothesis, select.value || null);
    updateNotepad();
  }));
  container.querySelectorAll('[data-ach-diagnosticity]').forEach(select => select.addEventListener('change', () => {
    setAchDiagnosticity(select.dataset.achDiagnosticity, select.value || null);
    updateNotepad();
  }));
  container.querySelectorAll('[data-ach-note-save]').forEach(button => button.addEventListener('click', () => {
    const textarea = container.querySelector(`[data-ach-note="${CSS.escape(button.dataset.achNoteSave)}"]`);
    if (textarea) setAchHypothesisNote(button.dataset.achNoteSave, textarea.value);
    updateNotepad();
  }));
  container.querySelectorAll('[data-assumption-status]').forEach(select => select.addEventListener('change', () => {
    updateAchAssumption(select.dataset.assumptionStatus, { status: select.value });
    updateNotepad();
  }));
  container.querySelectorAll('[data-assumption-remove]').forEach(button => button.addEventListener('click', () => {
    removeAchAssumption(button.dataset.assumptionRemove);
    updateNotepad();
  }));
  container.querySelectorAll('[data-assumption-save]').forEach(button => button.addEventListener('click', () => {
    const id = button.dataset.assumptionSave;
    const text = container.querySelector(`[data-assumption-text="${CSS.escape(id)}"]`);
    const note = container.querySelector(`[data-assumption-note="${CSS.escape(id)}"]`);
    const status = container.querySelector(`[data-assumption-status="${CSS.escape(id)}"]`);
    const basis = Array.from(container.querySelectorAll(`[data-assumption-basis="${CSS.escape(id)}"]:checked`)).map(input => input.value);
    updateAchAssumption(id, { text: text?.value || '', note: note?.value || '', status: status?.value || 'untested', basisPinIds: basis });
    updateNotepad();
  }));
  container.querySelectorAll('[data-sensitivity-remove]').forEach(button => button.addEventListener('click', () => {
    removeAchSensitivity(button.dataset.sensitivityRemove);
    updateNotepad();
  }));
  container.querySelectorAll('[data-sensitivity-save]').forEach(button => button.addEventListener('click', () => {
    const id = button.dataset.sensitivitySave;
    const text = container.querySelector(`[data-sensitivity-text="${CSS.escape(id)}"]`);
    const outcome = container.querySelector(`[data-sensitivity-outcome="${CSS.escape(id)}"]`);
    const target = container.querySelector(`[data-sensitivity-target="${CSS.escape(id)}"]`);
    const assumption = container.querySelector(`[data-sensitivity-assumption="${CSS.escape(id)}"]`);
    const note = container.querySelector(`[data-sensitivity-note="${CSS.escape(id)}"]`);
    const affected = Array.from(container.querySelectorAll(`[data-sensitivity-affected="${CSS.escape(id)}"]:checked`)).map(input => input.value);
    updateAchSensitivity(id, {
      text: text?.value || '', outcome: outcome?.value || 'unsure',
      targetPinId: target?.value || null, assumptionId: assumption?.value || null,
      affectedHypothesisIds: affected, note: note?.value || '',
    });
    updateNotepad();
  }));
  const assumptionForm = container.querySelector('#npAchAssumptionForm');
  if (assumptionForm) assumptionForm.addEventListener('submit', event => {
    event.preventDefault();
    addAchAssumption({
      text: assumptionForm.elements.text.value,
      note: assumptionForm.elements.note.value,
      status: assumptionForm.elements.status.value,
      basisPinIds: Array.from(assumptionForm.querySelectorAll('[name=basis]:checked')).map(input => input.value),
    });
    updateNotepad();
  });
  const sensitivityForm = container.querySelector('#npAchSensitivityForm');
  if (sensitivityForm) sensitivityForm.addEventListener('submit', event => {
    event.preventDefault();
    addAchSensitivity({
      text: sensitivityForm.elements.text.value,
      outcome: sensitivityForm.elements.outcome.value,
      targetPinId: sensitivityForm.elements.target.value || null,
      assumptionId: sensitivityForm.elements.assumption.value || null,
      affectedHypothesisIds: Array.from(sensitivityForm.querySelectorAll('[name=affected]:checked')).map(input => input.value),
      note: sensitivityForm.elements.note.value,
    });
    updateNotepad();
  });
}

function renderRequirement() {
  const form = $('npRequirement');
  if (!form) return;
  const requirement = sanitiseAnalystState(analystState).requirement;
  const snapshot = JSON.stringify(requirement);
  if (form.dataset.requirementSnapshot === snapshot) return;
  $('npReqDecision').value = requirement?.decision || '';
  $('npReqDeadline').value = requirement?.deadline || '';
  $('npReqStop').value = requirement?.stopCriteria || '';
  form.dataset.requirementSnapshot = snapshot;
}

function renderAnalystLog() {
  const container = $('npActionLog');
  const count = $('npActionCount');
  if (!container || !count) return;
  const actions = sanitiseAnalystState(analystState).actions;
  count.textContent = String(actions.length);
  const clearBtn = $('npClearSaved');
  if (clearBtn) clearBtn.style.display = (pinnedItems.length || Object.keys(captures).length || hasAnalystStateEntries()) ? '' : 'none';
  if (!actions.length) {
    container.innerHTML = '<span class="np-empty">No analyst actions yet.</span>';
    return;
  }
  container.innerHTML = actions.slice(-50).reverse().map(action => {
    const eligible = canRevertAnalystAction(action.id);
    let description = '';
    if (action.type === 'ach_rating_set') {
      const hypothesis = ACH_HYPOTHESES.find(h => h.id === action.hypothesisId);
      description = `Rated pinned evidence as ${escHtml(action.after ? action.after.replace(/_/g, ' ') : 'not rated')} against ${escHtml(hypothesis?.label || 'hypothesis')}`;
    } else if (action.type === 'ach_diagnosticity_set') description = `Set diagnosticity to ${escHtml(action.after || 'not rated')}`;
    else if (action.type === 'ach_hypothesis_note_set') description = 'Changed a hypothesis note';
    else if (action.type === 'ach_assumption_added') description = 'Added a key assumption';
    else if (action.type === 'ach_assumption_updated') description = 'Updated a key assumption';
    else if (action.type === 'ach_assumption_removed') description = 'Removed a key assumption';
    else if (action.type === 'ach_sensitivity_added') description = 'Added a sensitivity entry';
    else if (action.type === 'ach_sensitivity_updated') description = 'Updated a sensitivity entry';
    else if (action.type === 'ach_sensitivity_removed') description = 'Removed a sensitivity entry';
    else if (action.type === 'ach_cleared') description = 'Cleared the ACH worksheet';
    return `<div class="np-analyst-log-entry">
      <time datetime="${escHtml(action.at)}">${escHtml(action.at)}</time>
      <strong>${escHtml(action.type)}</strong>${action.targetLabel ? ` · ${escHtml(action.targetLabel)}` : ''}
      ${description ? `<p>${description}</p>` : ''}
      ${action.reason ? `<p>${escHtml(action.reason)}</p>` : ''}
      ${eligible ? `<button type="button" data-revert-action="${escHtml(action.id)}">Revert</button>` : ''}
    </div>`;
  }).join('');
  container.querySelectorAll('[data-revert-action]').forEach(button => {
    button.addEventListener('click', () => {
      const reason = window.prompt('Reason for reverting (optional):', '');
      if (reason === null) return;
      revertAnalystAction(button.dataset.revertAction, reason);
      updateNotepad();
    });
  });
}

/* Capture metadata on a pin: tiered prepaid credits (1 regular, 2 hard), confirmed with the
 * current balance first. The result attaches to this pin only and is
 * rendered escaped as untrusted text. Pins are not persisted (Part B
 * decision 3 is out of scope unless the operator approves it). */
async function captureFreePin(idx, btn) {
  const p = pinnedItems[idx];
  if (!p) return;
  let captureResponseReceived = false;
  btn.disabled = true;
  try {
    if (p.scanMetadata) {
      if (p.url) {
        captures[p.url] = { ...(captures[p.url] || {}), metadata: { ...(captures[p.url]?.metadata || {}), ...p.scanMetadata } };
        pinStore.putCapture(p.url, captures[p.url]);
      }
      p.captureError = '';
      p.capturedMetadata = p.scanMetadata;
      pinStore.putPin(p);
      return;
    }
    const res = await fetch('/api/capture/free', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: p.name, sourceId: p.sourceId, username: p.username }),
    });
    const data = await res.json().catch(() => null);
    if (!data) throw new Error(`Free capture is unavailable (HTTP ${res.status}). Try again later.`);
    captureResponseReceived = true;
    if (captureHonestyEnabled) {
      p.captureEmptyReason = CaptureHonesty.captureEmptyReason({
        profile: p.profile,
        captureEmptyReason: data.captureEmptyReason,
        captureAttempt: data.ok && !data.captureEmptyReason
          ? { attempted: false, reason: 'metadata_only' } : undefined,
      });
    }
    if (!res.ok) throw new Error(data.error === 'free_capture_automatic_sources_only'
      ? 'Free capture covers automatic catalogue sources only; use paid capture for this pin.'
      : (data.error || 'Free capture failed.'));
    let captureSaveWarning = '';
    if (p.url) {
      captures[p.url] = { ...(captures[p.url] || {}),
        metadata: { ...(captures[p.url]?.metadata || {}), ...data.metadata },
        ...captureHonestyFields(p) };
      if (!captures[p.url].captureId) captures[p.url].captureId = localId('capture');
      const saved = await pinStore.putCapture(p.url, captures[p.url]);
      if (!saved || saved.ok === false) captureSaveWarning = 'Capture was free, but it was not saved in this browser. Download important captures.';
    } else {
      ensurePinId(p);
      captures[p.localId] = { ...(captures[p.localId] || {}), metadata: data.metadata,
        captureId: p.captureId || localId('capture'), url: null, ...captureHonestyFields(p) };
      p.captureId = captures[p.localId].captureId;
      const saved = await pinStore.putCapture(p.localId, captures[p.localId]);
      if (!saved || saved.ok === false) captureSaveWarning = 'Capture was free, but it was not saved in this browser.';
    }
    p.captureError = [data.truncated ? 'Free capture truncated at 512 KiB.' : '', captureSaveWarning]
      .filter(Boolean).join(' ');
    p.capturedMetadata = data.metadata;
  } catch (error) {
    p.captureError = error.message;
    if (captureHonestyEnabled && !captureResponseReceived) {
      p.captureEmptyReason = CaptureHonesty.captureEmptyReason({
        profile: p.profile, captureAttempt: { fetchError: true },
      });
    }
  } finally {
    btn.disabled = false;
    if (captureHonestyEnabled) {
      const result = results.find(item => samePinIdentity(item, p));
      if (result) {
        if (p.captureEmptyReason) result.captureEmptyReason = p.captureEmptyReason;
        else delete result.captureEmptyReason;
        refreshResultCard(result);
      }
      await pinStore.putPin(p);
    }
    updateNotepad();
  }
}

async function captureMetadataPin(idx, btn, action = 'metadata') {
  const p = pinnedItems[idx];
  if (!p) return;
  btn.disabled = true;
  try {
    const configRes = await fetch('/api/paid/config', { credentials: 'same-origin' });
    const config = await configRes.json();
    if (!configRes.ok || !paidCaptureAvailable(config)) throw new Error('Prepaid capture is not enabled yet.');
    if (action === 'screenshot' && config.prepaid?.zyteEnabled !== true) throw new Error('Screenshots are currently unavailable.');
    const statusRes = await fetch('/api/paid/status', { credentials: 'same-origin' });
    const status = await statusRes.json();
    if (!statusRes.ok) throw new Error('Buy a credit pack first (paid panel), then capture.');
    setPaidRecoveryCodeConfigured(status.recoveryCodeConfigured);
    if (!paidRecoveryCodeConfigured) throw new Error(paidRecoveryPrompt);
    const balance = status.credits?.balanceCredits ?? 0;
    const prompt = action === 'screenshot'
      ? `Screenshot ${p.name} for 2 credits? Your balance is ${balance} credits.`
      : `Capture metadata for ${p.name}? 1 credit for a regular source, 2 for a hard source (2 reserved, 1 refunded if regular). Your balance is ${balance} credits.`;
    if (!window.confirm(prompt)) return;
    const readLimit = document.querySelector(`.np-read-limit-select[data-capture-idx="${idx}"]`)?.value || 'until-decision';
    const body = p.sourceId && p.username
      ? { action, requestKey: crypto.randomUUID(), sourceId: p.sourceId, username: p.username, readLimit }
      : { action, requestKey: crypto.randomUUID(), url: p.url, readLimit };
    const res = await fetch('/api/paid/capture', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Probe-CSRF': status.csrf },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.error === 'recovery_code_required') {
        setPaidRecoveryCodeConfigured(false);
        throw new Error(paidRecoveryPrompt);
      }
      if (data.error === 'paid_zyte_disabled') throw new Error('Hard-source capture and screenshots are currently unavailable.');
      throw new Error(data.error || 'Capture failed; no credit was charged.');
    }
    let screenshotTooLarge = false;
    if (p.url) {
      captures[p.url] = { ...(captures[p.url] || {}), metadata: data.metadata,
        screenshot: data.screenshot || captures[p.url]?.screenshot || '',
        mimeType: data.mimeType || captures[p.url]?.mimeType || '' };
      if (!captures[p.url].captureId) captures[p.url].captureId = localId('capture');
      const saved = await pinStore.putCapture(p.url, captures[p.url], () => {
        screenshotTooLarge = true;
      });
      if (!saved || saved.ok === false) {
        p.captureError = 'Capture was charged but not saved in this browser — download it now.';
      } else if (!p.captureError) {
        p.captureError = screenshotTooLarge
          ? 'Screenshot too large to save in browser — download it to keep it.' : '';
      }
    } else {
      ensurePinId(p);
      p.captureId = p.captureId || localId('capture');
      captures[p.localId] = {
        ...(captures[p.localId] || {}),
        metadata: data.metadata,
        screenshot: data.screenshot || captures[p.localId]?.screenshot || '',
        mimeType: data.mimeType || captures[p.localId]?.mimeType || '',
        captureId: p.captureId,
        url: null,
      };
      const saved = await pinStore.putCapture(p.localId, captures[p.localId], () => {
        screenshotTooLarge = true;
      });
      if (!saved || saved.ok === false) {
        p.captureError = 'Capture was charged but not saved in this browser — download it now.';
      } else if (!p.captureError) {
        p.captureError = screenshotTooLarge
          ? 'Screenshot too large to save in browser — download it to keep it.' : '';
      }
    }
    p.capturedMetadata = data.metadata;
  } catch (error) {
    p.captureError = error.message;
  } finally {
    btn.disabled = false;
    updateNotepad();
  }
}

async function capturePin(_idx, btn) {
  /* Metadata / screenshot capture requires a server-side renderer.
   * Not available in static mode — show a brief error on the button. */
  btn.textContent = '⚠';
  btn.title = 'Capture is not available in static mode.';
  setTimeout(() => { btn.textContent = '📷'; btn.title = 'Capture screenshot & metadata'; }, 3000);
}

/* Silently render a URL's HTML in a sandboxed iframe and capture via html2canvas */
async function silentCapture(pageUrl, html) {
  return new Promise((resolve) => {
    try {
      let origin = pageUrl;
      try { origin = new URL(pageUrl).origin; } catch (_) { /* keep raw */ }
      // Inject base href so relative resources resolve to the original host
      const injected = html.replace(/<head(\s[^>]*)?>/i,
        m => `${m}<base href="${origin}">`);
      const blob = new Blob([injected], { type: 'text/html' });
      const blobUrl = URL.createObjectURL(blob);

      const iframe = document.createElement('iframe');
      iframe.style.cssText = [
        'position:fixed', 'top:-9999px', 'left:-9999px',
        'width:1280px', 'height:800px', 'border:none',
        'pointer-events:none', 'opacity:0', 'z-index:-1',
      ].join(';');
      iframe.sandbox = 'allow-same-origin';
      document.body.appendChild(iframe);

      const cleanup = () => {
        try { URL.revokeObjectURL(blobUrl); } catch (_) {}
        try { iframe.remove(); } catch (_) {}
      };
      const safetyTimer = setTimeout(() => { cleanup(); resolve(''); }, 15000);

      iframe.onload = async () => {
        clearTimeout(safetyTimer);
        try {
          const doc = iframe.contentDocument;
          const canvas = await html2canvas(doc.documentElement, {
            useCORS: false,
            allowTaint: true,
            width: 1280,
            height: 800,
            scale: 0.75,
            logging: false,
            windowWidth: 1280,
            windowHeight: 800,
          });
          const b64 = canvas.toDataURL('image/png').replace('data:image/png;base64,', '');
          cleanup();
          resolve(b64);
        } catch (_) {
          cleanup();
          resolve('');
        }
      };
      iframe.onerror = () => { clearTimeout(safetyTimer); cleanup(); resolve(''); };
      iframe.src = blobUrl;
    } catch (_) {
      resolve('');
    }
  });
}

function renderCaptures() {
  const section = $('npCapturesSection');
  const container = $('npCaptures');
  const count = $('npCaptureCount');
  if (!section || !container) return;
  const keys = Object.keys(captures);
  count.textContent = keys.length;
  section.style.display = keys.length ? '' : 'none';
  container.innerHTML = keys.map(url => {
    const c = captures[url];
    const m = c.metadata || {};
    const domain = (() => { try { return new URL(url).hostname; } catch { return url; } })();
    const title = m.title || m.ogTitle || domain;
    const desc  = m.description || '';
    const safeDomain = escHtml(domain);
    const safeTitle  = escHtml(title.slice(0, 80));
    const safeDesc   = escHtml(desc.slice(0, 140));
    const extras = [
      m.author        ? `<span class="np-cap-field"><b>Author</b> ${escHtml(m.author)}</span>` : '',
      m.publishedTime ? `<span class="np-cap-field"><b>Published</b> ${escHtml(m.publishedTime.slice(0,10))}</span>` : '',
      m.ogSiteName    ? `<span class="np-cap-field"><b>Site</b> ${escHtml(m.ogSiteName)}</span>` : '',
    ].filter(Boolean).join('');
    return `<div class="np-capture-card" data-cap-url="${escHtml(url)}">
      ${httpsUrl(m.ogImage) ? `<img class="np-capture-thumb" src="${escHtml(httpsUrl(m.ogImage))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
      <div class="np-capture-info">
        <div class="np-capture-domain">${safeDomain}</div>
        ${title !== domain ? `<div class="np-capture-title">${safeTitle}</div>` : ''}
        ${desc ? `<div class="np-capture-desc">${safeDesc}</div>` : ''}
        ${extras ? `<div class="np-cap-extras">${extras}</div>` : ''}
        <div class="np-capture-dl-row">
          <button class="np-capture-dl" data-dl-meta="${escHtml(url)}" title="Download metadata JSON">↓ meta</button>
          ${c.screenshot && !c.screenshotEvicted && safeImageMime(c.mimeType) && validBase64(c.screenshot) ? `<button class="np-capture-dl" data-dl-image="${escHtml(url)}" title="Download screenshot">↓ image</button>` : ''}
          ${c.screenshotEvicted ? '<span class="np-cap-field">screenshot cleared to save space — download to keep</span>' : ''}
          <button class="np-capture-dl np-preview-btn" data-preview-url="${escHtml(url)}" title="Preview metadata">👁 preview</button>
        </div>
      </div>
    </div>`;
  }).join('');
  container.querySelectorAll('[data-dl-meta]').forEach(btn => {
    btn.addEventListener('click', () => downloadCaptureMeta(btn.dataset.dlMeta));
  });
  container.querySelectorAll('[data-dl-image]').forEach(btn => {
    btn.addEventListener('click', () => downloadCaptureImage(btn.dataset.dlImage));
  });
  container.querySelectorAll('[data-preview-url]').forEach(btn => {
    btn.addEventListener('click', () => previewMeta(btn.dataset.previewUrl));
  });
}

function downloadCaptureMeta(url) {
  const c = captures[url];
  if (!c) return;
  const safeUrlValue = typeof url === 'string' && safeCaseUrl(url) !== '#' ? safeCaseUrl(url) : null;
  const payload = JSON.stringify(exportCapture(c, safeUrlValue), null, 2);
  const blob = new Blob([payload], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `meta-${safeFilenameSlug(safeUrlValue ? (() => { try { return new URL(safeUrlValue).hostname; } catch (_) { return ''; } })() : 'capture', 'capture')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function downloadCaptureImage(url) {
  const c = captures[url];
  if (!c || !c.screenshot) return;
  const mime = safeImageMime(c.mimeType);
  if (!mime || !validBase64(c.screenshot)) return;
  const domain = (() => { try { return safeFilenameSlug(new URL(url).hostname, 'capture'); } catch { return 'capture'; } })();
  const bytes = Uint8Array.from(atob(c.screenshot), ch => ch.charCodeAt(0));
  const blob = new Blob([bytes], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `capture-${domain}.${mime === 'image/png' ? 'png' : 'jpg'}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function previewMeta(url) {
  const c = captures[url];
  if (!c) return;
  const m = c.metadata || {};
  const overlay = document.getElementById('metaPreviewOverlay');
  const body    = document.getElementById('metaPreviewBody');
  const domainEl = document.getElementById('metaPreviewDomain');
  if (!overlay || !body) return;

  const domain = (() => { try { return new URL(url).hostname; } catch (_) { return url; } })();
  domainEl.textContent = domain;

  const fields = [
    ['Title',        m.title],
    ['URL',          m.url],
    ['Description',  m.description],
    ['OG Title',     m.ogTitle],
    ['Site Name',    m.ogSiteName],
    ['OG Image',     m.ogImage],
    ['Author',       m.author],
    ['Keywords',     m.keywords],
    ['Published',    m.publishedTime],
    ['Twitter Card', m.twitterCard],
    ['Canonical',    m.canonical],
    ['Captured At',  m.capturedAt],
  ].filter(([, v]) => v);

  const isLink = k => k === 'URL' || k === 'Canonical' || k === 'OG Image';
  body.innerHTML = fields.map(([k, v]) => {
    const safeV = escHtml(v);
    const linkSafe = isLink(k) ? safeCaseUrl(v) : '#';
    const val = isLink(k)
      ? (linkSafe !== '#' ? `<a href="${escHtml(linkSafe)}" target="_blank" rel="noopener noreferrer">${escHtml(linkSafe)}</a>` : '<span>[url withheld]</span>')
      : safeV;
    return `<div class="meta-preview-row">
      <span class="meta-preview-key">${escHtml(k)}</span>
      <span class="meta-preview-val">${val}</span>
    </div>`;
  }).join('');

  // Add screenshot preview at top if available
  const previewMime = safeImageMime(c.mimeType);
  const hasScreenshot = c.screenshot && previewMime && validBase64(c.screenshot);
  if (hasScreenshot) {
    body.insertAdjacentHTML('afterbegin',
      `<div class="meta-preview-screenshot">
        <img src="data:${previewMime};base64,${c.screenshot}" alt="Page screenshot" style="width:100%;border-radius:6px;margin-bottom:10px;">
       </div>`);
  }
  if (!fields.length && !hasScreenshot) body.textContent = 'No captured metadata for this capture yet.';

  overlay.style.display = 'flex';
}

// Wire up preview modal close (runs once)
document.addEventListener('DOMContentLoaded', () => {
  const overlay = document.getElementById('metaPreviewOverlay');
  const closeBtn = document.getElementById('metaPreviewClose');
  if (overlay) {
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.style.display = 'none'; });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') overlay.style.display = 'none'; });
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', () => { if (overlay) overlay.style.display = 'none'; });
  }
});

function exportCaseBundle(mode = null) {
  try {
    const plan = typeof analystState !== 'undefined' && typeof planHandlingExport === 'function'
      ? planHandlingExport(pinnedItems, analystState)
      : { requiresCheckpoint: false, redactionAvailable: false, localOnlyPins: [] };
    if (!mode && plan.requiresCheckpoint) {
      const checkpoint = $('npExportCheckpoint');
      if (checkpoint) checkpoint.dataset.exportKind = 'bundle';
      renderHandling();
      if (checkpoint) checkpoint.scrollIntoView?.({ block: 'nearest' });
      return null;
    }
    mode = mode || 'full';
    if (mode === 'redacted' && !plan.redactionAvailable) return null;
    const bundle = buildCaseBundle(mode);
    const text = JSON.stringify(bundle, null, 2);
    if (new Blob([text]).size > CASE_BUNDLE_MAX_BYTES) {
      showCaseWarning('Case bundle exceeds 10 MiB and was not downloaded. Reduce notes or captures and try again.');
      return null;
    }
    downloadText(text, `${caseExportFilename(bundle.title)}-case-bundle.json`, 'application/json');
    if (typeof recordAnalystAction === 'function') {
      const localOnlyCount = plan.localOnlyPins.length;
      const detail = mode === 'redacted'
        ? `bundle export (redacted, ${localOnlyCount} local-only items excluded)`
        : `bundle export (full, ${localOnlyCount} local-only items included)`;
      try {
        if (!recordAnalystAction({ type: 'export', reason: detail })) {
          showCaseWarning('Export succeeded, but the analyst action could not be saved.');
        }
      }
      catch (_) { showCaseWarning('Export succeeded, but the analyst action could not be saved.'); }
    }
    const checkpoint = $('npExportCheckpoint');
    if (checkpoint) checkpoint.innerHTML = '';
    return bundle;
  } catch (error) {
    showCaseWarning(error.message || 'Case bundle could not be exported.');
    return null;
  }
}

async function importCaseBundle(file) {
  if (!file) return false;
  if (typeof file.size === 'number' && file.size > CASE_BUNDLE_MAX_BYTES) {
    showCaseWarning('Case bundle exceeds 10 MiB.');
    return false;
  }
  let text;
  try {
    text = typeof file.text === 'function' ? await file.text()
      : await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(reader.error || new Error('Could not read file.'));
          reader.readAsText(file);
        });
  } catch (error) {
    showCaseWarning(`Could not read case bundle: ${error.message || 'file read failed'}`);
    return false;
  }
  let bundle;
  try { bundle = parseCaseBundle(text); }
  catch (error) {
    showCaseWarning(error.message || 'Invalid case bundle.');
    return false;
  }
  let newActions = [];
  if (typeof analystState !== 'undefined' && bundle.analyst) {
    const existingIds = new Set(analystState.actions.map(action => action.id));
    newActions = bundle.analyst.actions.filter(action => !existingIds.has(action.id));
    if (analystState.actions.length + newActions.length > ANALYST_MAX_ACTIONS) {
      showCaseWarning('Import would exceed the analyst log limit — export your current case bundle first.');
      return false;
    }
  }
  const redactionNotice = bundle.redaction
    ? ` This bundle was redacted and excludes ${bundle.redaction.excludedLocalOnlyCount} local-only item(s).` : '';
  if (!window.confirm(`Merge this case bundle into the current case? Existing pins and captures are kept. Screenshots are not included. Analyst grades, clusters, markings, tasks, dismissals and action log merge into the current case. Case handling can only become more restrictive.${redactionNotice}`)) return false;
  const importedPins = bundle.pins.map(pin => {
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    pin.key = pin.localId;
    pin.imported = true;
    return pin;
  });
  let slice3Import = null;
  if (typeof analystState !== 'undefined' && bundle.analyst) {
    try { slice3Import = prepareSlice3Import(analystState, bundle.analyst); }
    catch (error) { showCaseWarning(error.message); return false; }
    for (const pin of importedPins) {
      if (pin.analystCluster?.id && slice3Import.clusterIdMap.has(pin.analystCluster.id)) {
        pin.analystCluster.id = slice3Import.clusterIdMap.get(pin.analystCluster.id);
      }
    }
  }
  const pinIdMap = new Map();
  const pinMerges = [];
  for (const pin of importedPins) {
    const existing = pinnedItems.find(item =>
      (pin.url && item.url === pin.url && pin.name === item.name
        && (!pin.username || !item.username || pin.username === item.username)) ||
      (!pin.url && pin.name === item.name && pin.username === item.username));
    if (existing) {
      pinIdMap.set(pin.localId, existing.localId);
      const handling = mergeHandlingPairs(
        existing.analystHandling ? { code: existing.analystHandling, note: existing.analystHandlingNote } : null,
        pin.analystHandling ? { code: pin.analystHandling, note: pin.analystHandlingNote } : null);
      const cluster = sanitiseAnalystClusterRef(existing.analystCluster)
        || sanitiseAnalystClusterRef(pin.analystCluster);
      pinMerges.push({ existing, handling, cluster, imported: pin });
    } else pinIdMap.set(pin.localId, pin.localId);
  }
  let mergedAnalyst = null;
  let achConflictCounts = { ratings: 0, diagnosticity: 0, hypothesisNotes: 0 };
  if (typeof analystState !== 'undefined' && bundle.analyst) {
    const remappedImportedAch = remapAchReferences(bundle.analyst.ach, pinIdMap);
    for (const review of slice3Import.pivotLeadReviews) {
      const incoming = (bundle.analyst.pivotLeadReviews || []).find(item => item.key === review.key);
      const existing = (analystState.pivotLeadReviews || []).find(item => item.key === review.key);
      if (incoming && (!existing || Date.parse(incoming.reviewedAt) > Date.parse(existing.reviewedAt))) {
        review.sourcePinIds = incoming.sourcePinIds.map(id => pinIdMap.get(id)).filter(Boolean);
      }
    }
    for (const action of bundle.analyst.actions) {
      if (action.targetPinId) action.targetPinId = pinIdMap.get(action.targetPinId) || null;
      for (const review of [action.beforeReview, action.afterReview]) {
        if (review) review.sourcePinIds = review.sourcePinIds.map(id => pinIdMap.get(id)).filter(Boolean);
      }
      if (slice3Import && action.field === 'cluster') {
        for (const value of [action.prev, action.next]) {
          if (value?.id && slice3Import.clusterIdMap.has(value.id)) {
            value.id = slice3Import.clusterIdMap.get(value.id);
          }
        }
      }
      if (action.after && action.after.basisPinIds) action.after.basisPinIds =
        action.after.basisPinIds.map(id => pinIdMap.get(id)).filter(Boolean);
      if (action.before && action.before.basisPinIds) action.before.basisPinIds =
        action.before.basisPinIds.map(id => pinIdMap.get(id)).filter(Boolean);
      if (action.after && Object.prototype.hasOwnProperty.call(action.after, 'targetPinId')) {
        action.after.targetPinId = action.after.targetPinId ? (pinIdMap.get(action.after.targetPinId) || null) : null;
      }
      if (action.before && Object.prototype.hasOwnProperty.call(action.before, 'targetPinId')) {
        action.before.targetPinId = action.before.targetPinId ? (pinIdMap.get(action.before.targetPinId) || null) : null;
      }
      if (action.type === 'ach_cleared' && action.before && typeof action.before === 'object') {
        const before = action.before;
        const ratings = {};
        for (const [pinId, cells] of Object.entries(before.ratings || {})) {
          const mapped = pinIdMap.get(pinId);
          if (mapped) ratings[mapped] = cells;
        }
        before.ratings = ratings;
        const diagnosticity = {};
        for (const [pinId, value] of Object.entries(before.diagnosticity || {})) {
          const mapped = pinIdMap.get(pinId);
          if (mapped) diagnosticity[mapped] = value;
        }
        before.diagnosticity = diagnosticity;
        before.assumptions = (before.assumptions || []).map(item => ({
          ...item,
          basisPinIds: (item.basisPinIds || []).map(id => pinIdMap.get(id) || null).filter(Boolean),
        }));
        before.sensitivity = (before.sensitivity || []).map(item => ({
          ...item,
          targetPinId: item.targetPinId ? (pinIdMap.get(item.targetPinId) || null) : null,
        }));
      }
    }
    const mergedActions = analystState.actions.concat(newActions).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (mergedActions.length > ANALYST_MAX_ACTIONS) {
      showCaseWarning('Import would exceed the analyst log limit — export your current case bundle first.');
      return false;
    }
    const achMerge = mergeAchStates(analystState.ach, remappedImportedAch);
    achConflictCounts = achMerge.conflicts;
    if (!achWithinStructuralCaps(achMerge.ach)) {
      showCaseWarning('Import would exceed the ACH worksheet limits.');
      return false;
    }
    for (const action of bundle.analyst.actions) {
      if (action.assumptionId) action.assumptionId = achMerge.assumptionIdMap.get(action.assumptionId) || action.assumptionId;
      if (action.sensitivityId) action.sensitivityId = achMerge.sensitivityIdMap.get(action.sensitivityId) || action.sensitivityId;
      if (action.before && action.before.id) {
        if (action.type.startsWith('ach_assumption_')) action.before.id =
          achMerge.assumptionIdMap.get(action.before.id) || action.before.id;
        if (action.type.startsWith('ach_sensitivity_')) action.before.id =
          achMerge.sensitivityIdMap.get(action.before.id) || action.before.id;
      }
      if (action.after && action.after.id) {
        if (action.type.startsWith('ach_assumption_')) action.after.id =
          achMerge.assumptionIdMap.get(action.after.id) || action.after.id;
        if (action.type.startsWith('ach_sensitivity_')) action.after.id =
          achMerge.sensitivityIdMap.get(action.after.id) || action.after.id;
      }
      if (action.before && action.before.assumptionId) {
        action.before.assumptionId = achMerge.assumptionIdMap.get(action.before.assumptionId)
          || action.before.assumptionId;
      }
      if (action.after && action.after.assumptionId) {
        action.after.assumptionId = achMerge.assumptionIdMap.get(action.after.assumptionId)
          || action.after.assumptionId;
      }
      if (Array.isArray(action.unlinkedSensitivityIds)) {
        action.unlinkedSensitivityIds = action.unlinkedSensitivityIds
          .map(id => achMerge.sensitivityIdMap.get(id) || id);
      }
      if (action.type === 'ach_cleared' && action.before && typeof action.before === 'object') {
        const before = action.before;
        const ratings = {};
        for (const [pinId, cells] of Object.entries(before.ratings || {})) {
          const mapped = pinIdMap.get(pinId);
          if (mapped) ratings[mapped] = cells;
        }
        before.ratings = ratings;
        const diagnosticity = {};
        for (const [pinId, value] of Object.entries(before.diagnosticity || {})) {
          const mapped = pinIdMap.get(pinId);
          if (mapped) diagnosticity[mapped] = value;
        }
        before.diagnosticity = diagnosticity;
        before.assumptions = (before.assumptions || []).map(item => {
          const id = achMerge.assumptionIdMap.get(item.id) || item.id;
          return {
            ...item,
            id,
            basisPinIds: (item.basisPinIds || []).map(id => pinIdMap.get(id) || null).filter(Boolean),
          };
        });
        before.sensitivity = (before.sensitivity || []).map(item => {
          const id = achMerge.sensitivityIdMap.get(item.id) || item.id;
          return {
            ...item,
            id,
            targetPinId: item.targetPinId ? (pinIdMap.get(item.targetPinId) || null) : null,
            assumptionId: item.assumptionId ? (achMerge.assumptionIdMap.get(item.assumptionId) || item.assumptionId) : null,
          };
        });
      }
    }
    mergedAnalyst = {
      analystVersion: 3,
      requirement: analystState.requirement || bundle.analyst.requirement,
      actions: mergedActions,
      ach: achMerge.ach,
      caseHandling: slice3Import.caseHandling,
      caseHandlingNote: slice3Import.caseHandlingNote,
      clusters: slice3Import.clusters,
      nextProbeTasks: slice3Import.nextProbeTasks,
      nextProbeDismissals: slice3Import.nextProbeDismissals,
      clusterSuggestionDismissals: slice3Import.clusterSuggestionDismissals,
      pivotLeadReviews: slice3Import.pivotLeadReviews,
    };
    const mergedText = JSON.stringify(mergedAnalyst);
    if (new Blob([mergedText]).size > ANALYST_MAX_STORAGE_BYTES) {
      showCaseWarning('Import would exceed the analyst workspace browser-storage limit.');
      return false;
    }
  }
  let analystStorageFailed = false;
  if (typeof analystState !== 'undefined' && mergedAnalyst) {
    const previousAnalyst = analystState;
    analystState = mergedAnalyst;
    analystStorageFailed = !saveAnalystState();
    if (analystStorageFailed) {
      analystState = previousAnalyst;
      return false;
    }
    analystBaselineRequirement = analystState.requirement;
    analystBaselineAch = sanitiseAchState(analystState.ach);
    analystBaselineState = analystStateBaseline(analystState);
  }
  for (const merge of pinMerges) {
    merge.existing.analystHandling = merge.handling.code;
    merge.existing.analystHandlingNote = merge.handling.note;
    merge.existing.analystCluster = merge.cluster;
    if (typeof sanitiseArchiveClues === 'function') {
      const combined = sanitiseArchiveClues(merge.existing.archiveClues, merge.existing.url)
        .concat(sanitiseArchiveClues(merge.imported.archiveClues, merge.existing.url));
      merge.existing.archiveClues = [...new Map(combined.map(clue => [clue.id, clue])).values()].slice(0, 20);
    }
    if (typeof sanitiseTraceClues === 'function') {
      const combined = sanitiseTraceClues(merge.existing.traceClues)
        .concat(sanitiseTraceClues(merge.imported.traceClues));
      merge.existing.traceClues = [...new Map(combined.map(clue => [clue.id, clue])).values()].slice(0, 20);
    }
    pinStore.putPin(merge.existing);
  }
  for (const pin of importedPins) {
    const aliasId = pinIdMap.get(pin.localId);
    if (!aliasId) continue;
    if (!pinnedItems.some(existing => existing.localId === aliasId)) {
      pin.localId = aliasId;
      pinnedItems.push(pin);
    }
  }
  for (const capture of bundle.captures) {
    const key = capture.url || (capture.captureId ? capture.captureId : null);
    if (!key) continue;
    if (Object.prototype.hasOwnProperty.call(captures, key)) continue;
    captures[key] = {
      metadata: capture.metadata || {},
      mimeType: capture.mimeType || '',
      captureId: capture.captureId,
      capturedAt: capture.capturedAt,
      screenshot: '',
      screenshotEvicted: true,
      screenshotOmitted: true,
    };
  }
  const title = $('npTitle');
  const editor = $('npEditor');
  if (title && !title.value) title.value = bundle.title;
  if (editor) {
    const existingNotes = stripControls(editor.textContent || editor.innerText || '', 100000);
    if (bundle.notesText && existingNotes !== bundle.notesText) {
      if (existingNotes) {
        editor.append(document.createElement('br'), document.createElement('br'));
      }
      editor.append(document.createTextNode(bundle.notesText));
    }
  }
  const mergedTitle = title ? title.value : '';
  let localStorageFailed = false;
  let notesNotSaved = false;
  try {
    localStorage.setItem('probe_case_title', mergedTitle);
    notesNotSaved = !saveCaseNotes(editor ? editor.innerHTML || '' : '');
  } catch (_) {
    localStorageFailed = true;
    showCaseWarning('Not saved in this browser — export your case file (case bundle).');
  }
  let storageFailed = false;
  for (const pin of pinnedItems) {
    const saved = await pinStore.putPin(pin);
    if (!saved || saved.ok === false) storageFailed = true;
  }
  for (const [url, capture] of Object.entries(captures)) {
    const saved = await pinStore.putCapture(url, capture);
    if (!saved || saved.ok === false) storageFailed = true;
  }
  if (!notesNotSaved) {
    if (storageFailed || localStorageFailed) {
      showCaseWarning('Not saved in this browser — export your case file (case bundle).');
    } else if (!analystStorageFailed) {
      showCaseWarning('');
    }
  }
  updateNotepad();
  const conflictTotal = achConflictCounts.ratings + achConflictCounts.diagnosticity + achConflictCounts.hypothesisNotes;
  if (conflictTotal) {
    showCaseWarning(`Imported. ${conflictTotal} worksheet ratings, diagnosticity entries or hypothesis notes differed from yours and were not overwritten.`);
  }
  if (typeof recordAnalystAction === 'function') {
    const mergeNotes = [];
    if (slice3Import?.handlingRaised) mergeNotes.push(`Case handling raised to ${slice3Import.caseHandling} by imported bundle.`);
    if (slice3Import?.handlingNoteTruncated) mergeNotes.push('Merged conditions note was truncated to 500 characters.');
    if (pinMerges.length) mergeNotes.push(`${pinMerges.length} aliased pin(s) kept the most restrictive handling and existing cluster when set.`);
    if (bundle.redaction) mergeNotes.push(`Imported redacted bundle; ${bundle.redaction.excludedLocalOnlyCount} local-only item(s) were excluded.`);
    try {
      if (!recordAnalystAction({ type: 'import',
        reason: `${importedPins.length} pins, ${newActions.length} actions merged${mergeNotes.length ? `; ${mergeNotes.join(' ')}` : ''}` })) {
        showCaseWarning('Import succeeded, but the analyst action could not be saved.');
      }
    }
    catch (_) { showCaseWarning('Import succeeded, but the analyst action could not be saved.'); }
  }
  return true;
}

function markdownText(value) {
  return String(value ?? '')
    .slice(0, 10000)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([`*_{}\[\]()#+.!|])/g, '\\$1')
    .replace(/-/g, '\\-')
    .replace(/:/g, '&#58;');
}

function exportMarkdown(mode = null) {
  const hasAnalystState = typeof analystState !== 'undefined'
    && typeof sanitiseAnalystState === 'function';
  const plan = hasAnalystState && typeof planHandlingExport === 'function'
    ? planHandlingExport(pinnedItems, analystState)
    : { requiresCheckpoint: false, redactionAvailable: false, localOnlyPins: [],
      conditionsPins: [], unmarkedCount: (pinnedItems || []).length };
  const checkpoint = $('npExportCheckpoint');
  if (!mode && plan.requiresCheckpoint) {
    if (checkpoint) checkpoint.dataset.exportKind = 'markdown';
    renderHandling();
    return null;
  }
  mode = mode || 'full';
  if (mode === 'redacted' && !plan.redactionAvailable) return null;
  const redacted = mode === 'redacted' && hasAnalystState && typeof buildRedactedExport === 'function'
    ? buildRedactedExport(pinnedItems, captures, analystState) : null;
  const exportPins = redacted ? redacted.pins : pinnedItems;
  const exportCaptures = redacted ? redacted.captures : captures;
  const exportAnalyst = redacted ? redacted.analyst
    : hasAnalystState ? sanitiseAnalystState(analystState) : null;
  const title   = ($('npTitle') || {}).value || '';
  const content = ($('npEditor') || {}).innerText || '';
  const lines   = [];
  lines.push('This export records what a page showed at the time of the check; it does not establish who controlled the account.', '');
  if (title)   lines.push(`# ${markdownText(stripControls(title, 200))}`, '');
  if (content) {
    lines.push(...stripControls(content, 100000).split('\n').map(line => markdownText(line)));
    lines.push('');
  }
  const indexed = typeof sanitiseTraceClues === 'function'
    ? exportPins.flatMap(pin => sanitiseTraceClues(pin.traceClues).map(clue => ({ pin, clue }))) : [];
  if (indexed.length) {
    lines.push('## Indexed public activity — clues only', '',
      'Public/indexed only, never all. Search snippets are excerpts and are not full text. These clues do not change verdicts.',
      `${indexed.length} returned items. ${historicalOriginNotice(indexed.map(({ clue }) => clue.provenance?.sourceUrl))}`, '');
    for (const { pin, clue } of indexed) {
      const p = clue.payload;
      lines.push(`- Source-reported result date: ${markdownText(p.timestamp || 'unknown')}; source ${markdownText(p.source || 'unknown')}; ${markdownText(pin.name || 'Pinned item')}: ${markdownText(p.label)}; coverage ${markdownText(p.coverage)}; epistemic state ${markdownText(clue.epistemicState)}; lookup observed ${markdownText(historicalProvenance(clue.provenance).observedAt || 'unknown')}; result ${mdUrl(p.url)}; origin ${mdUrl(historicalProvenance(clue.provenance).sourceUrl)}; ${markdownText(historicalPinState(pin))} ${HISTORICAL_LIVE_STATE}${p.excerpt ? `; excerpt: ${markdownText(p.excerpt)}` : ''}`);
    }
    lines.push('');
  }
  const authored = typeof sanitiseAuthoredActivity === 'function' ? exportPins.flatMap(pin => {
    const activity = sanitiseAuthoredActivity(pin.authoredActivity, pin);
    return activity ? activity.items.map(item => ({ activity, item, pin })) : [];
  }) : [];
  if (authored.length) {
    lines.push('## Authored public activity — historical clues only', '',
      `${authored.length} returned items. ${historicalOriginNotice(authored.map(({ item }) => item.clue?.provenance?.sourceUrl))}`, '');
    for (const { activity, item, pin } of authored) {
      const denominator = activity.coverage.total === null ? 'unknown' : String(activity.coverage.total);
      lines.push(`- Post date: ${markdownText(item.timestamp || 'unknown')}; source ${markdownText(item.source || 'unknown')}; lookup observed ${markdownText(historicalProvenance(item.provenance).observedAt || 'unknown')}; origin ${mdUrl(historicalProvenance(item.clue?.provenance).sourceUrl)}; post ${mdUrl(item.permalink)}; coverage ${activity.coverage.returned} returned items, denominator ${denominator}; epistemic state ${markdownText(historicalProvenance(item.provenance).epistemicState || 'unknown')}; ${markdownText(historicalPinState(pin))} ${HISTORICAL_LIVE_STATE}; excerpt ${markdownText(item.excerpt || 'unavailable')}`);
    }
    lines.push('');
  }
  if (exportPins.some(pin => typeof pin.confidence === 'number' || pin.evidenceStrengthBucket)) {
    lines.push(STATUS_EVIDENCE_NOTE, '');
  }
  const analyst = exportAnalyst || { requirement: null, ach: null, actions: [], clusters: [],
    nextProbeTasks: [], nextProbeDismissals: [], caseHandling: null, caseHandlingNote: '' };
  const handlingCounts = { local_only: 0, share_with_conditions: 0, shareable: 0, unmarked: 0 };
  for (const pin of exportPins) {
    const handling = typeof effectiveHandlingCode === 'function'
      ? effectiveHandlingCode(pin, analyst) : pin.analystHandling || null;
    handlingCounts[handling || 'unmarked']++;
  }
  lines.push('## Handling', '',
    `Case handling: ${markdownText(analyst.caseHandling || 'unmarked')}. Pin markings: ${handlingCounts.local_only} local only, ${handlingCounts.share_with_conditions} with conditions, ${handlingCounts.shareable} shareable, ${handlingCounts.unmarked} unmarked; unmarked is not clearance to share.`,
    'Markings are handling instructions, not encryption.',
    `Export: ${mode === 'redacted' ? `redacted; ${redacted.excludedCount} local-only pin(s) excluded` : 'full copy'}.`, '');
  if (analyst.caseHandlingNote) lines.push(`Case conditions: ${markdownText(analyst.caseHandlingNote)}`, '');
  if (analyst?.requirement) {
    const requirement = analyst.requirement;
    lines.push('## Requirement', '');
    if (requirement.decision) lines.push(`- Decision: ${markdownText(requirement.decision)}`);
    if (requirement.deadline) lines.push(`- Deadline: ${markdownText(requirement.deadline)}`);
    if (requirement.stopCriteria) lines.push(`- Stop criteria: ${markdownText(requirement.stopCriteria)}`);
    lines.push('');
  }
  if (analyst?.ach) {
    const ach = sanitiseAchState(analyst.ach);
    const hasAch = Object.keys(ach.ratings).length || Object.keys(ach.diagnosticity).length
      || Object.keys(ach.hypothesisNotes).length || ach.assumptions.length || ach.sensitivity.length;
    if (hasAch) {
      lines.push('## Analysis of competing hypotheses', '');
      lines.push('This worksheet contains analyst-entered working notes, not a verdict. It has no score and does not rank hypotheses.', '');
      if (exportPins.length) {
        const header = ['Pinned evidence', ...ACH_HYPOTHESES.map(h => h.label), 'Diagnosticity'];
        lines.push(`| ${header.join(' | ').replace(/\|/g, '\\|')} |`);
        lines.push(`| ${header.map(() => '---').join(' | ') } |`);
        for (const pin of exportPins) {
          const id = ensurePinId(pin);
          const label = `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`;
          const row = [label, ...ACH_HYPOTHESES.map(h =>
            ach.ratings[id]?.[h.id] ? ach.ratings[id][h.id].replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '—'),
            ach.diagnosticity[id] ? ach.diagnosticity[id] : '—'];
          lines.push(`| ${row.map(value => markdownText(String(value).replace(/\n/g, ' '))).join(' | ')} |`);
        }
        lines.push('', '### Ratings summary', '');
        lines.push('Counts of your ratings over pinned evidence. This is not a score and does not rank the hypotheses.', '');
        lines.push('| Hypothesis | Consistent | Inconsistent | Strongly inconsistent | Neutral / not applicable | Unrated |');
        lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
        const pinIds = exportPins.map(pin => ensurePinId(pin));
        for (const row of achRatingsSummary(ach, pinIds)) {
          lines.push(`| ${markdownText(row.label)} | ${row.counts.consistent} | ${row.counts.inconsistent} | ${row.counts.stronglyInconsistent} | ${row.counts.neutralOrNotApplicable} | ${row.counts.unrated} |`);
        }
        lines.push('');
      }
      const noteEntries = ACH_HYPOTHESES.filter(h => ach.hypothesisNotes[h.id]);
      if (noteEntries.length) {
        lines.push('### Hypothesis notes', '');
        for (const h of noteEntries) lines.push(`- ${markdownText(h.label)}: ${markdownText(ach.hypothesisNotes[h.id])}`);
        lines.push('');
      }
      if (ach.assumptions.length) {
        lines.push('### Key assumptions', '');
        for (const item of ach.assumptions) {
          const basisLabels = item.basisPinIds.map(id => {
            const pin = exportPins.find(p => ensurePinId(p) === id);
            return pin ? `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}` : 'unpinned evidence';
          });
          lines.push(`- ${markdownText(item.text)} — ${markdownText(item.status)}${basisLabels.length ? ` — Basis pins: ${basisLabels.map(markdownText).join(', ')}` : ' — Basis pins: none'}${item.note ? ` — ${markdownText(item.note)}` : ''}`);
        }
        lines.push('');
      }
      if (ach.sensitivity.length) {
        lines.push('### Sensitivity', '');
        for (const item of ach.sensitivity) {
          const targetPin = item.targetPinId ? exportPins.find(p => ensurePinId(p) === item.targetPinId) : null;
          const targetLabel = targetPin ? `${targetPin.name || 'Source'}${targetPin.username ? ` @${targetPin.username}` : ''}` : (item.targetPinId ? 'unpinned evidence' : 'none');
          const assumption = item.assumptionId ? ach.assumptions.find(a => a.id === item.assumptionId) : null;
          const affectedLabels = item.affectedHypothesisIds.map(id =>
            ACH_HYPOTHESES.find(h => h.id === id)?.label || id);
          lines.push(`- ${markdownText(item.text)} — Outcome: ${markdownText(item.outcome.replace(/_/g, ' '))} — Target pin: ${markdownText(targetLabel)} — Assumption: ${markdownText(assumption?.text || 'none')} — Affected hypotheses: ${affectedLabels.map(markdownText).join(', ') || 'none'}${item.note ? ` — ${markdownText(item.note)}` : ''}`);
        }
        lines.push('');
      }
    } else {
      lines.push('## Analysis of competing hypotheses', '', 'No ACH worksheet entries.', '');
    }
  }
  if (exportPins.length) {
    lines.push('## Pinned Sources', '');
    exportPins.forEach(p => {
      const capKey = p.url && exportCaptures[p.url] ? p.url
        : (p.captureId && exportCaptures[p.captureId] ? p.captureId : null);
      const capture = capKey ? exportCaptures[capKey] : null;
      const screenshotMime = capture ? safeImageMime(capture.mimeType) : null;
      const hasScreenshot = Boolean(capture?.screenshot && screenshotMime && validBase64(capture.screenshot));
      lines.push(`- **[${markdownText(String(p.status || 'unknown').toUpperCase())}]** ${markdownText(p.name)}: ${mdUrl(p.url)}`);
      const captureHonesty = captureHonestyText(p);
      if (captureHonesty) lines.push(`  - ${markdownText(captureHonesty)}`);
      if (typeof ANALYST_DISPOSITIONS !== 'undefined' && ANALYST_DISPOSITIONS.includes(p.analystDisposition)
        && p.analystDisposition !== 'unreviewed') {
        lines.push(`  - Disposition: ${markdownText(p.analystDisposition)}`);
      }
      const grade = typeof sanitiseAnalystGrade === 'function' ? sanitiseAnalystGrade(p.analystGrade) : null;
      if (grade) {
        for (const [axis, label] of [
          ['sourceReliability', 'Source reliability'], ['observationCredibility', 'Observation credibility'],
          ['analyticalConfidence', 'Analyst assessment confidence'],
        ]) {
          if (grade[axis]) lines.push(`  - ${label}: ${markdownText(grade[axis])}`);
        }
      }
      const view = p.status === 'found' && p.profile ? profileView(p) : null;
      const profile = view?.profile || null;
      const enrichment = view?.enrichment || null;
      if (profile) {
        for (const [key, label] of [
          ['name', 'Name'], ['bio', 'Bio'], ['location', 'Location'], ['joined', 'Joined'],
          ['followers', 'Followers'], ['following', 'Following'], ['posts', 'Posts'],
          ['lastActive', 'Last active'], ['lastPosted', 'Last posted'],
          ['trustLevel', 'Trust level'], ['badgeCount', 'Badge count'], ['groups', 'Groups'],
          ['pronouns', 'Pronouns'], ['timezone', 'Timezone'], ['title', 'Title'],
          ['profileViews', 'Profile views'], ['timeRead', 'Time read'], ['contactEmail', 'Contact email'],
          ['twitterUsername', 'Twitter username'], ['githubUsername', 'GitHub username'],
        ]) {
          const value = Array.isArray(profile[key]) ? profile[key].join(', ') : profile[key];
          if (value !== null && value !== undefined && value !== '') {
            lines.push(`  - ${label}: ${markdownText(value)}`);
          }
        }
        if (profile.verified) lines.push('  - Verified: yes');
        if (profile.isAdmin !== null) lines.push(`  - Admin: ${profile.isAdmin ? 'yes' : 'no'}`);
        if (profile.isModerator !== null) lines.push(`  - Moderator: ${profile.isModerator ? 'yes' : 'no'}`);
        for (const link of profile.links || []) lines.push(`  - Link: ${mdUrl(link)}`);
        for (const item of profile.mastodonFields || []) {
          lines.push(`  - Mastodon field ${markdownText(item.name)}: ${markdownText(item.value)}${item.urls.length ? `; field URLs: ${item.urls.map(mdUrl).join(', ')}` : ''}${item.verifiedAt ? `; source-reported field verification at ${markdownText(item.verifiedAt)} (not identity verification)` : ''}`);
        }
        if (profile.keybaseProofs?.length) {
          lines.push('  - Keybase proofs (public claims): clues only; a clue does not show that accounts belong to the same person.');
          for (const proof of profile.keybaseProofs) {
            lines.push(`  - Keybase lists a public proof for ${markdownText(proof.service)}: ${markdownText(proof.nametag)} — ${mdUrl(proof.url)}`);
          }
        }
        for (const account of profile.linkedAccounts || []) {
          lines.push(`  - Linked account: ${markdownText(account.site)} @${markdownText(account.username)} (${mdUrl(account.url)})`);
        }
        if (enrichment) {
          for (const [field, entry] of Object.entries(enrichment.fields)) {
            const provenance = entry.provenance;
            const label = markdownText(field);
            const state = markdownText(enrichmentStateLabel(provenance.epistemicState));
            const schema = markdownText(provenance.schema);
            const source = markdownText(provenanceSourceLabel(provenance.source));
            const observed = formatObservedAt(provenance.observedAt || provenance.fetchedAt);
            const observedText = observed ? `, observed ${markdownText(observed)}` : '';
            const tierText = provenance.tier === 'follow_up' ? ', follow-up' : '';
            const identityText = provenance.identityVerification ? `, ${markdownText(provenance.identityVerification)}` : '';
            const visibilityText = provenance.visibilityVerification ? `, ${markdownText(provenance.visibilityVerification)}` : '';
            const urlText = provenance.fetchedUrl ? `, captured URL ${mdUrl(provenance.fetchedUrl)}` : '';
            lines.push(`  - Provenance ${label}: ${state} via ${schema} from ${source}${observedText}${tierText}${identityText}${visibilityText}${urlText}; clue only, not identity proof`);
          }
          const recordedLinks = new Set(Array.isArray(enrichment.fields.links?.value)
            ? enrichment.fields.links.value : []);
          const attributedAccounts = profile.linkedAccounts.filter(account => recordedLinks.has(account.url));
          if (attributedAccounts.length && enrichment.fields.links) {
            const linksProvenance = enrichment.fields.links.provenance;
            const source = markdownText(provenanceSourceLabel(linksProvenance.source));
            const observed = formatObservedAt(linksProvenance.observedAt || linksProvenance.fetchedAt);
            const observedText = observed ? `, observed ${markdownText(observed)}` : '';
            const accounts = attributedAccounts.map(account => `@${account.username}`).map(markdownText).join(', ');
            lines.push(`  - Provenance linked accounts (captured subset: ${accounts}): inferred · derived from profile link from ${source}${observedText}; clue only, not identity proof`);
          }
        }
      }
      if (typeof p.confidence === 'number' || p.evidenceStrengthBucket) lines.push(`  - Status evidence: ${markdownText(statusEvidenceStrength(p))}`);
      if (signalDescription(p)) lines.push(`  - Signal: ${markdownText(signalDescription(p))}`);
      const calibration = typeof exportCalibration === 'function' ? exportCalibration(p.calibration, p.status) : null;
      if (calibration) lines.push(`  - Calibration: ${markdownText(JSON.stringify(calibration))}`, `  - ${markdownText(calibration.sentence)}`);
      if (Array.isArray(p.reasonCodes) && p.reasonCodes.length) lines.push(`  - Reasons: ${markdownText(p.reasonCodes.join(', '))}`);
      if (p.evidence) {
        if (p.evidence.checkedAt) lines.push(`  - Checked: ${markdownText(p.evidence.checkedAt)}`);
        if (p.evidence.method) lines.push(`  - Method: ${markdownText(p.evidence.method)}`);
        if (p.evidence.statusCode !== null && p.evidence.statusCode !== undefined) lines.push(`  - HTTP status: ${markdownText(p.evidence.statusCode)}`);
      }
      if (capKey) {
        const m = exportCaptures[capKey].metadata || {};
        const domain = (() => { try { return safeFilenameSlug(new URL(capKey).hostname, 'capture'); } catch { return 'capture'; } })();
        const ext = screenshotMime === 'image/jpeg' ? 'jpg' : 'png';
        if (m.title)       lines.push(`  - Title: ${markdownText(m.title)}`);
        if (m.description) lines.push(`  - Description: ${markdownText(m.description)}`);
        if (m.author)      lines.push(`  - Author: ${markdownText(m.author)}`);
        if (m.keywords)    lines.push(`  - Keywords: ${markdownText(m.keywords)}`);
        if (m.publishedTime) lines.push(`  - Published: ${markdownText(m.publishedTime)}`);
        if (m.capturedAt)  lines.push(`  - Captured: ${markdownText(m.capturedAt)}`);
        if (hasScreenshot) lines.push(`  - Screenshot file: ${markdownText(`capture-${domain}.${ext}`)}`);
      }
    });
    lines.push('');
  }
  for (const pin of exportPins) {
    const handling = typeof effectiveHandlingCode === 'function'
      ? effectiveHandlingCode(pin, analyst) : pin.analystHandling || null;
    if (handling) {
      const note = pin.analystHandling === handling ? pin.analystHandlingNote : analyst.caseHandlingNote;
      lines.push(`- ${markdownText(pin.name)} handling: ${markdownText(handling)}${note ? ` — ${markdownText(note)}` : ''}`);
    }
  }
  if (typeof computeClusterSummary === 'function') {
    const clusterSummary = computeClusterSummary(exportPins, analyst.clusters);
    lines.push('## Independence clusters', '',
      `${clusterSummary.clusteredPinCount} pins in ${clusterSummary.distinctClusterCount} independence clusters (${clusterSummary.unclusteredPinCount} unclustered).`,
      'Clusters are possible shared-origin groupings and do not assert the same person or account.', '');
    for (const cluster of clusterSummary.clusters) {
      if (cluster.pinCount) lines.push(`- ${markdownText(cluster.label)}: ${cluster.pinCount} pin(s)`);
    }
    if (clusterSummary.singleClusterCorroboration) {
      lines.push('All confirmed pins sit in a single independence cluster; apparent corroboration may rest on one origin.');
    }
    if (clusterSummary.unclusteredConfirmed) lines.push('Some confirmed pins are unclustered; corroboration counts are incomplete.');
    lines.push('');
  }
  const recommendations = typeof computeNextProbeRecommendations === 'function'
    ? computeNextProbeRecommendations({
    results: typeof results !== 'undefined' ? results : [],
    manualResults: typeof manualResults !== 'undefined' ? manualResults : [],
    pins: exportPins, analystState: analyst,
    username: (typeof lastScannedTarget !== 'undefined' && lastScannedTarget) || '',
    }).recommendations : [];
  const excludedSourceKeys = new Set((redacted
    ? pinnedItems.filter(pin => pin.analystHandling === 'local_only').map(analystSourceKey) : []));
  const safeRecommendations = recommendations.filter(item => !excludedSourceKeys.has(item.sourceKey));
  if (typeof computeContentClues === 'function') {
    const clues = computeContentClues(exportPins);
    lines.push('## Content & image clues', '',
      'Derived from captured profile text and picture references. Same picture reference ≠ same image content ≠ same person. Avatar images are fetched only when you click Compare avatar images; visual similarity is not face recognition. Clues do not assert the same account or change any verdict.', '');
    for (const clue of clues.clues) {
      lines.push(`- ${markdownText(clue.kind)} ${markdownText(clue.detail)}; sources: ${clue.pinLabels.map(markdownText).join(', ')}`);
    }
    if (!clues.totalClues) lines.push('No shared content clues.');
    lines.push('');
  }
  const archived = typeof sanitiseArchiveClues === 'function'
    ? exportPins.flatMap(pin => sanitiseArchiveClues(pin.archiveClues, pin.url).map(clue => ({ pin, clue }))) : [];
  if (archived.length) {
    lines.push('## Archived public captures — clues only', '',
      `${archived.length} returned items. ${historicalOriginNotice(archived.map(({ clue }) => clue.provenance?.sourceUrl))}`, '');
    for (const { pin, clue } of archived) {
      const p = clue.payload;
      lines.push(`- Capture date: ${markdownText(p.timestamp || 'unknown')}; source ${markdownText(p.source || 'unknown')}; ${markdownText(pin.name || 'Pinned profile')}: ${markdownText(p.label)}; ${markdownText(p.tier)}; epistemic state ${markdownText(clue.epistemicState)}; coverage ${markdownText(p.coverage)}; lookup observed ${markdownText(historicalProvenance(clue.provenance).observedAt || 'unknown')}; original ${markdownText(p.originalUrl)}; archived ${markdownText(p.archivedUrl)}; archive origin ${mdUrl(historicalProvenance(clue.provenance).sourceUrl)}; ${markdownText(historicalPinState(pin))} ${HISTORICAL_LIVE_STATE} ${HISTORICAL_HOLDER_WARNING}${p.captureStatus ? `; capture HTTP ${p.captureStatus}` : ''}`);
    }
    lines.push('');
  }
  lines.push('## Suggested next manual checks', '',
    'Ordering is a heuristic, not a probability. PROBE does not fetch or open recommended sources.', '');
  for (const item of safeRecommendations) {
    lines.push(`- ${markdownText(item.name)} (${markdownText(item.status)}): ${item.reasons.map(markdownText).join('; ')}`);
  }
  if (!safeRecommendations.length) lines.push('No current recommendations.', '');
  const openTasks = analyst.nextProbeTasks.filter(task => !task.doneAt);
  if (hasAnalystState) {
    lines.push('## Manual-check tasks', '');
    for (const task of openTasks) {
      lines.push(`- ${markdownText(task.username)} · ${markdownText(task.label)} (${markdownText(task.status)}): ${markdownText(task.reason)}`);
    }
    if (!openTasks.length) lines.push('No open tasks.', '');
    lines.push(`Dismissed recommendations: ${analyst.nextProbeDismissals.filter(item => item.restoredAt === null).length}.`, '');
  }
  if (analyst?.actions.length) {
    lines.push('## Analyst log', '');
    for (const action of analyst.actions) {
      lines.push(`- ${markdownText(action.at)} ${markdownText(action.type)} ${markdownText(action.targetLabel)}: ${markdownText(action.reason)}`);
    }
    lines.push('');
  }
  const md = lines.join('\n');
  const blob = new Blob([md], { type: 'text/plain; charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${safeFilenameSlug(title, 'case-notes')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  if (typeof recordAnalystAction === 'function') {
    const count = plan.localOnlyPins.length;
    const reason = mode === 'redacted'
      ? `markdown export (redacted, ${count} local-only items excluded)`
      : `markdown export (full, ${count} local-only items included)`;
    if (!recordAnalystAction({ type: 'export', reason })) {
      showCaseWarning('Export succeeded, but the analyst action could not be saved.');
    }
  }
}

function exportAllImages() {
  Object.keys(captures).forEach(url => {
    if (safeCaseUrl(url) !== '#') downloadCaptureImage(url);
  });
}

function exportAllMeta() {
  const all = Object.keys(captures).map(url => exportCapture(captures[url],
    safeCaseUrl(url) === '#' ? null : safeCaseUrl(url))).filter(Boolean);
  const blob = new Blob([JSON.stringify({ captures: all }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'captures-metadata.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function normalizePivotQuery(value) {
  return String(value || '').trim().toLowerCase();
}

const PUBLIC_DATA_STATUSES = new Set([
  'found', 'not_found', 'unknown', 'blocked', 'not_wired',
  'allocated', 'unassigned', 'reserved', 'fictional',
]);
const PUBLIC_DATA_STATUS_LABELS = {
  found: 'Found',
  not_found: 'Not found',
  unknown: 'Unknown',
  blocked: 'Blocked',
  not_wired: 'Not wired',
  allocated: 'Allocated',
  unassigned: 'Unassigned',
  reserved: 'Reserved',
  fictional: 'Fictional',
};
const PUBLIC_DATA_RESULT_LIMIT = 20;

function publicDataLine(parent, text, tagName = 'p', className = '') {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  element.textContent = text;
  parent.appendChild(element);
  return element;
}

function publicDataSourceLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch (_) {
    return null;
  }
}

function publicDataReadableSummary(type, source, data, sourceStatus) {
  const name = source.toLowerCase();
  const count = value => Number.isFinite(value) ? String(value)
    : Array.isArray(value) ? String(value.length) : value === null ? 'unavailable' : 'unknown';
  if (typeof data.meaning === 'string' && data.meaning.trim()
    && !name.includes('number allocation')) return data.meaning;
  if (name.includes('phone number details')) {
    const validity = data.valid === true ? 'The number matches a valid numbering pattern'
      : data.possible === true ? 'The number has a possible length, but its exact pattern is not verified'
        : 'The number format could not be verified';
    const country = typeof data.country === 'string' ? data.country : 'country unknown';
    const sourceLabel = data.countrySource === 'selector-asserted'
      ? 'the selected country is an assumption because this calling code is shared'
      : 'the country follows from the number format';
    const typeLabels = {
      MOBILE: 'mobile number', FIXED_LINE: 'landline number',
      FIXED_LINE_OR_MOBILE: 'landline or mobile number',
      TOLL_FREE: 'toll-free number', PREMIUM_RATE: 'premium-rate number',
      SHARED_COST: 'shared-cost number', VOIP: 'internet-based phone number',
      PERSONAL_NUMBER: 'personal numbering service', PAGER: 'pager number',
      UAN: 'universal access number', VOICEMAIL: 'voicemail service',
    };
    const numberType = typeLabels[data.type] || 'number type unknown';
    return `${validity} for ${country}; the numbering plan classifies it as a ${numberType}; ${sourceLabel}. This does not show whether it is active or who uses it.`;
  }
  if (name.includes('original carrier')) {
    const values = {
      originalCarrier: typeof data.originalCarrier === 'string' && data.originalCarrier.trim()
        ? data.originalCarrier.trim() : null,
      area: typeof data.area === 'string' && data.area.trim() ? data.area.trim() : null,
      timeZones: Array.isArray(data.timeZones)
        ? data.timeZones.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()) : [],
    };
    const fields = data.fields && typeof data.fields === 'object' ? data.fields : {};
    const fieldText = (key, value) => {
      if (value !== null && value !== undefined && value !== '') return String(value);
      const state = fields[key]?.status || (sourceStatus === 'not_wired' ? 'not_wired' : 'unknown');
      return state === 'not_wired' ? 'not available (not wired)' : 'unknown';
    };
    return `Original carrier: ${fieldText('originalCarrier', values.originalCarrier)}; numbering area: ${fieldText('area', values.area)}; time zone(s): ${fieldText('timeZones', values.timeZones.length ? values.timeZones.join(', ') : null)}. Carrier describes original number allocation, not the current carrier; area and time-zone data do not establish device location.`;
  }
  if (name.includes('dns') && type === 'domain') {
    const hasA = Array.isArray(data.a);
    const hasAaaa = Array.isArray(data.aaaa);
    if (!hasA && !hasAaaa) return 'The domain web-address lookup failed; we do not know where it points.';
    const addresses = (hasA ? data.a.length : 0) + (hasAaaa ? data.aaaa.length : 0);
    return addresses
      ? `The domain's directory returned ${addresses} web address${addresses === 1 ? '' : 'es'}; this does not prove which server serves its website.`
      : 'This lookup returned no web-address records; that does not prove the domain has no website.';
  }
  if (name.includes('email domain dns')) {
    const mx = Array.isArray(data.mx) ? data.mx : null;
    const txt = Array.isArray(data.txt) ? data.txt : null;
    const dmarcTxt = Array.isArray(data.dmarc) ? data.dmarc : null;
    const spfRecords = txt?.filter(record => typeof record === 'string' && /^v=spf1(?:\s|;|$)/i.test(record)) || [];
    const dmarcRecords = dmarcTxt?.filter(record => typeof record === 'string' && /^v=dmarc1(?:\s|;|$)/i.test(record)) || [];
    const providerPatterns = [
      ['Google Workspace', /(?:^|\.)google(?:mail)?\.(?:com|net|org)\.?$/],
      ['Microsoft 365', /(?:^|\.)(?:outlook\.com|protection\.outlook\.com|onmicrosoft\.com|microsoft\.com)\.?$/],
      ['Proton', /(?:^|\.)(?:proton\.me|protonmail\.(?:com|ch))\.?$/],
      ['Fastmail', /(?:^|\.)(?:fastmail\.com|messagingengine\.com)\.?$/],
      ['Zoho', /(?:^|\.)(?:zoho\.(?:com|eu|in)|zohomail\.com)\.?$/],
      ['Migadu', /(?:^|\.)migadu\.com\.?$/],
    ];
    const mxHosts = (mx || []).map(record => typeof record === 'string' ? record
      : typeof record?.exchange === 'string' ? record.exchange : '')
      .map(host => host.toLowerCase().replace(/\.$/, '')).filter(Boolean);
    const spfMechanisms = spfRecords.flatMap(record =>
      [...record.matchAll(/(?:^|\s)([+\-~?]?include\s*:\s*|redirect\s*=\s*)([^\s;]+)/gi)]
        .map(match => ({
          mechanism: /^redirect/i.test(match[1]) ? 'redirect' : 'include',
          target: match[2].toLowerCase().replace(/\.$/, ''),
        })));
    const spfTargets = spfMechanisms.map(({ target }) => target);
    const providerFrom = hosts => providerPatterns.find(([, pattern]) =>
      hosts.some(host => pattern.test(host)))?.[0] || null;
    const mxProvider = providerFrom(mxHosts);
    const spfProvider = providerFrom(spfTargets);
    const provider = mxProvider || spfProvider || (mx?.length ? 'a self-hosted or unknown provider' : null);
    const mxSummary = mx === null ? 'Mail-server results are unavailable'
      : mx.length ? `Mail for this domain appears to be handled by ${provider || 'an unknown provider'}${mx.length ? ` (${mx.length} mail server${mx.length === 1 ? '' : 's'} listed)` : ''}`
        : 'No mail servers were confirmed';
    const spfRouting = spfMechanisms.map(({ mechanism, target }) =>
      mechanism === 'redirect' ? `redirects SPF evaluation to ${target}` : `includes SPF rules from ${target}`);
    const spfSummary = txt === null
      ? 'Sender rules (SPF) are unavailable because DNS did not return usable TXT records.'
      : spfRecords.length
        ? `Sender rules (SPF) are published${spfRouting.length ? ` and ${spfRouting.join('; ')}` : ''}${spfProvider ? ` (${spfProvider} sender-policy infrastructure)` : ''}. The listed SPF mechanism determines how sender checks use these rules; a target alone does not establish that it authorizes a particular message.`
        : 'Sender rules (SPF) were not detected.';
    const policyOf = (record, key) => {
      const part = record.split(';').map(value => value.trim())
        .find(value => new RegExp(`^${key}\\s*=`, 'i').test(value));
      return part ? part.slice(part.indexOf('=') + 1).trim().toLowerCase() || null : null;
    };
    const policyMeaning = policy => ({
      none: 'asks receivers to monitor failures rather than quarantine or reject mail',
      quarantine: 'asks receivers to treat failing mail as suspicious, often moving it to spam',
      reject: 'asks receivers to reject failing mail',
    })[policy] || 'has a policy that could not be interpreted';
    let dmarcSummary;
    if (dmarcTxt === null) {
      dmarcSummary = 'An anti-spoofing policy (DMARC) is unavailable because DNS did not return usable records.';
    } else if (!dmarcRecords.length) {
      dmarcSummary = 'An anti-spoofing policy (DMARC) was not detected.';
    } else {
      const policy = policyOf(dmarcRecords[0], 'p');
      const subdomainPolicy = policyOf(dmarcRecords[0], 'sp');
      dmarcSummary = `An anti-spoofing policy (DMARC) is published${policy
        ? ` with policy ${policy} for the domain, which ${policyMeaning(policy)}` : ' but its domain policy is not reported'}${subdomainPolicy
        ? `; subdomains use policy ${subdomainPolicy}, which ${policyMeaning(subdomainPolicy)}` : ''}.`;
    }
    return `${mxSummary}. ${spfSummary} ${dmarcSummary} This does not prove a specific mailbox exists.`;
  }
  if (name.includes('number allocation')) {
    const details = [];
    if (typeof data.holder === 'string' && data.holder.trim()) details.push(`listed holder: ${data.holder.trim()}`);
    if (typeof data.serviceType === 'string' && data.serviceType.trim()) details.push(`service type: ${data.serviceType.trim()}`);
    if (typeof data.allocatedAt === 'string' && data.allocatedAt.trim()) details.push(`allocation date: ${data.allocatedAt.trim()}`);
    if (Number.isFinite(data.prefixLength)) details.push(`matched prefix length: ${data.prefixLength} digits`);
    if (typeof data.ocn === 'string' && data.ocn.trim()) details.push(`OCN: ${data.ocn.trim()}`);
    if (typeof data.rateCenter === 'string' && data.rateCenter.trim()) details.push(`rate center: ${data.rateCenter.trim()}`);
    const allocationStatus = ['allocated', 'unassigned', 'reserved', 'fictional'].includes(data.allocationStatus)
      ? data.allocationStatus
      : ['allocated', 'unassigned', 'reserved', 'fictional'].includes(sourceStatus) ? sourceStatus : null;
    const status = allocationStatus
      ? `The number block is listed as ${allocationStatus}` : 'The number block allocation status is unknown';
    return `${status}${details.length ? ` (${details.join('; ')})` : ''}. This describes a number block, not whether a number is in service or who currently uses it.`;
  }
  if (name.includes('certificate transparency')) {
    const first = typeof data.firstSeen === 'string' ? data.firstSeen : 'date unavailable';
    const last = typeof data.lastSeen === 'string' ? data.lastSeen : 'date unavailable';
    return `Public certificate logs returned ${Number.isFinite(data.count) ? data.count : 'an unknown number of'} certificate records; earliest seen ${first}, latest seen ${last}. A logged certificate does not show that a host is live.`;
  }
  if (name.includes('rdap')) {
    const events = Array.isArray(data.events) ? data.events : [];
    if (data.tldCoverage && !Array.isArray(data.events)) {
      const coverage = data.tldCoverage;
      return coverage.wired
        ? `A registration service is listed for this domain ending (${coverage.wired}/${coverage.attempted} attempted TLD covered); the registry result is unknown.`
        : `No registration service is listed for this domain ending (${coverage.wired}/${coverage.attempted} attempted TLD covered). This does not mean the domain is unregistered.`;
    }
    const eventSummary = events.slice(0, 5).map(event =>
      `${typeof event?.action === 'string' ? event.action : 'event'} ${typeof event?.date === 'string' ? event.date : '(date unavailable)'}`);
    const statuses = Array.isArray(data.status) && data.status.length
      ? data.status.slice(0, 8).join(', ') : 'not reported';
    return `The registration lookup reported ${eventSummary.length ? eventSummary.join('; ') : 'no registration dates'}; listed domain status: ${statuses}. This does not establish who currently controls it.`;
  }
  if (name.includes('internet archive')) {
    if (typeof data.earliestCapture === 'string' || typeof data.latestCapture === 'string') {
      return `The public archive sample contains ${count(data.sample?.returned)} capture dates; earliest ${data.earliestCapture || 'unknown'}, latest ${data.latestCapture || 'unknown'}. This does not describe the current website.`;
    }
    const snapshots = Array.isArray(data.earliestSnapshots) ? data.earliestSnapshots : [];
    const dates = snapshots.slice(0, 5).map(value => {
      if (typeof value !== 'string' || !/^\d{14}$/.test(value)) return 'date unavailable';
      return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    });
    return `The public archive returned ${dates.length ? `saved homepage copies from ${dates.join(', ')}` : 'no capture dates'}; this index may be incomplete and does not show the current site.`;
  }
  if (name.includes('numbering plan')) {
    const hint = typeof data.regionHint === 'string' && data.regionHint ? data.regionHint : 'no region hint';
    const code = typeof data.callingCode === 'string' && data.callingCode ? ` (${data.callingCode})` : '';
    return `Numbering plan hint: ${hint}${code}; this does not identify a subscriber or carrier.`;
  }
  if (name.includes('phone structure')) {
    const digits = Number.isFinite(data.digits) ? `${data.digits} digits` : 'digit count unavailable';
    const international = data.international === true ? 'international format' : data.international === false ? 'not in international format' : 'format unknown';
    return `Phone structure: ${digits}; ${international}. This is format information only, not ownership or line-type verification.`;
  }
  if (name.includes('github')) {
    if (name.includes('commit author')) {
      const matches = Array.isArray(data.matches) ? data.matches.length : 0;
      return `Public GitHub commit search returned ${matches} exact author-email match${matches === 1 ? '' : 'es'}; a match does not establish account ownership.`;
    }
    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    return `GitHub public user search returned ${profiles.length} exact public-email match${profiles.length === 1 ? '' : 'es'}; a match does not establish identity or account ownership.`;
  }
  if (name.includes('ip registration context')) {
    const networks = Array.isArray(data.networks) ? data.networks.length : 0;
    const total = Number.isFinite(data.addresses?.total) ? data.addresses.total : 'unknown';
    return `Public network-registration records were returned for ${networks} of ${total} discovered addresses; they describe network allocation, not who operates a website.`;
  }
  if (name.includes('mail delivery and security')) {
    const provider = typeof data.provider === 'string' ? data.provider : 'unknown';
    const dkim = Number.isFinite(data.dkim?.selectorsAttempted) ? data.dkim.selectorsAttempted : 0;
    return `Mail routing appears to use ${provider}; ${data.spf ? 'sender rules are published' : 'sender rules are unknown'} and ${data.dmarc ? 'an anti-forgery policy is published' : 'the anti-forgery policy is unknown'}. ${dkim} common signing-key names were checked; this does not prove a mailbox exists.`;
  }
  if (name.includes('email address structure')) {
    return `This address has a valid format${data.plusAddressed ? ' and uses a plus-tag' : ''}${data.roleAccount ? '; its name resembles a common role inbox' : ''}. This does not prove a mailbox exists or who uses it.`;
  }
  if (name.includes('common crawl')) {
    const returned = Number.isFinite(data.captures?.returned) ? data.captures.returned : 'unknown';
    return `The latest public web crawl returned ${returned} matching page records; this archive sample does not describe the current website.`;
  }
  if (name.includes('existing urlscan')) {
    const total = Number.isFinite(data.records?.total) ? data.records.total : 'unknown';
    const shown = Number.isFinite(data.records?.shown) ? data.records.shown : 0;
    return `The existing public scan index returned ${total} records; ${shown} are shown. No new scan was submitted.`;
  }
  if (name.includes('openpgp')) {
    const keys = Array.isArray(data.keys) ? data.keys.length : 0;
    return `The public key directory returned ${keys} verified key${keys === 1 ? '' : 's'} for this address; this does not establish who controls the key or mailbox.`;
  }
  if (name.includes('carrier') || name.includes('line type')) {
    return 'Carrier and line-type information is unavailable; no subscriber or ownership conclusion is possible.';
  }
  return 'Structured source data is shown below; it does not establish identity or ownership.';
}

function renderPublicDataFields(parent, value) {
  if (value && typeof value === 'object' && Object.keys(value).length) {
    const list = document.createElement('ul');
    for (const [key, field] of Object.entries(value)) {
      const row = publicDataLine(list, `${key}: `, 'li');
      renderPublicDataFields(row, field);
    }
    parent.appendChild(list);
    return;
  }
  const link = typeof value === 'string' ? publicDataSourceLink(value) : null;
  const field = publicDataLine(parent, value === null || value === undefined ? 'Unavailable'
    : typeof value === 'object' ? 'No entries returned'
    : value === '' ? 'Not reported' : String(value), link ? 'a' : 'span');
  if (link) {
    field.href = link;
    field.target = '_blank';
    field.rel = 'noopener noreferrer';
  }
}

function renderPublicDataResults(type, payload, status, results, rawDisclosure, rawJson) {
  results.replaceChildren();
  const items = Array.isArray(payload?.results) ? payload.results : [];
  const visible = items.slice(0, PUBLIC_DATA_RESULT_LIMIT);
  if (!items.length) {
    const card = document.createElement('article');
    card.className = 'public-data-card status-unknown';
    publicDataLine(card, 'Unknown', 'h3', 'public-data-card-title');
    publicDataLine(card, 'No source results were returned; this is not evidence that the target is absent.');
    results.appendChild(card);
  }
  for (const item of visible) {
    const source = typeof item?.source === 'string' && item.source.trim() ? item.source.trim() : 'Source unavailable';
    const statusValue = item?.status === 'unavailable'
      ? 'unknown'
      : PUBLIC_DATA_STATUSES.has(item?.status) ? item.status : 'unknown';
    const card = document.createElement('article');
    card.className = `public-data-card status-${statusValue}`;
    if (type === 'email' && source === 'GitHub') {
      const sentence = statusValue === 'found'
        ? 'A public GitHub profile lists this email.'
        : statusValue === 'blocked'
          ? 'GitHub could not complete this check because the service blocked or limited it.'
          : 'No public GitHub profile listing this email was verified — an account may still exist with a private email.';
      publicDataLine(card, sentence, 'p', 'public-data-meaning');
    }
    publicDataLine(card, `${source} — ${PUBLIC_DATA_STATUS_LABELS[statusValue]}`,
      'h3', 'public-data-card-title');
    const meaning = {
      found: 'This source returned matching public data. It does not prove identity, ownership, or that other sources agree.',
      not_found: 'This source returned no matching data. It does not prove the target is absent elsewhere.',
      unknown: 'This source could not provide a reliable conclusion. Unknown is not a negative result.',
      blocked: 'This source blocked or limited the lookup. No conclusion can be drawn.',
      not_wired: 'This source is not enabled. Its information is unknown and is not inferred from other sources.',
      allocated: 'This number block is listed as allocated; that does not show whether a number is in service or who currently uses it.',
      unassigned: 'This number block is listed as unassigned; that does not identify a subscriber or establish number availability.',
      reserved: 'This number block is listed as reserved; that does not identify a subscriber or establish number availability.',
      fictional: 'This number block is listed as fictional; that does not identify a subscriber.',
    }[statusValue];
    const hasDataFields = item?.data && typeof item.data === 'object'
      && Object.keys(item.data).some(key => key !== 'meaning');
    const plainWords = item?.meaning || item?.data?.meaning
      || (hasDataFields
        ? publicDataReadableSummary(type, source, item.data, statusValue) : '');
    publicDataLine(card, plainWords || meaning, 'p', 'public-data-meaning');
    if (hasDataFields) {
      const sourceSummary = publicDataReadableSummary(type, source, item.data, statusValue);
      if (sourceSummary && sourceSummary !== plainWords) publicDataLine(card, sourceSummary, 'p', 'public-data-summary');
    }
    if (item?.coverage && typeof item.coverage === 'object') {
      const coverage = item.coverage;
      publicDataLine(card,
        `Sources: ${coverage.sources?.attempted ?? 0} attempted, ${coverage.sources?.completed ?? 0} completed, ${coverage.sources?.failed ?? 0} failed, ${coverage.sources?.notWired ?? 0} not wired. Fields populated: ${coverage.fields?.populated ?? 0}/${coverage.fields?.attempted ?? 0}.`,
        'p', 'public-data-provenance');
      if (coverage.records) {
        publicDataLine(card, `Records shown: ${coverage.records.shown}/${coverage.records.total}${coverage.records.truncated ? ' (truncated)' : ''}.`,
          'p', 'public-data-limit');
      }
    }
    publicDataLine(card, `Observed: ${typeof item?.observedAt === 'string' ? item.observedAt : 'date unavailable'}`,
      'p', 'public-data-provenance');
    const sourceUrl = publicDataSourceLink(item?.sourceUrl);
    if (sourceUrl) {
      const link = document.createElement('a');
      link.href = sourceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open source';
      card.appendChild(link);
    }
    if (item?.status === 'unavailable') {
      publicDataLine(card, 'The source is unavailable; this is shown as Unknown.', 'p', 'public-data-reason');
    }
    if (typeof item?.reason === 'string' && item.reason.trim()) {
      publicDataLine(card, item.reason, 'p', 'public-data-reason');
    } else if (statusValue === 'unknown' || statusValue === 'blocked') {
      publicDataLine(card, item?.status === statusValue
        ? (statusValue === 'blocked' ? 'The source blocked this lookup; no conclusion is available.' : 'The source did not return usable data.')
        : 'The source returned an unsupported status; this result is treated as Unknown.',
      'p', 'public-data-reason');
    }
    if (item?.provenance && typeof item.provenance === 'object') {
      let provenance = '';
      try { provenance = JSON.stringify(item.provenance); } catch (_) {}
      if (provenance) publicDataLine(card, `Provenance: ${provenance}`, 'p', 'public-data-provenance');
    }
    const sourceLimit = item?.limits ?? item?.limit;
    if (item?.truncated === true || sourceLimit !== undefined) {
      let limitText = 'Some source data was omitted by the source limit.';
      if (sourceLimit !== undefined) {
        try { limitText = `Source limit: ${typeof sourceLimit === 'string' ? sourceLimit : JSON.stringify(sourceLimit)}`; } catch (_) {}
      }
      publicDataLine(card, limitText, 'p', 'public-data-limit');
    }
    if (hasDataFields) {
      const data = document.createElement(type === 'domain' ? 'div' : 'pre');
      data.className = type === 'domain' ? 'public-data-fields' : 'public-data-card-json';
      if (type === 'domain') renderPublicDataFields(data, item.data);
      else {
        try { data.textContent = JSON.stringify(item.data, null, 2); }
        catch (_) { data.textContent = 'Source data unavailable.'; }
      }
      card.appendChild(data);
    } else if (type === 'domain') {
      publicDataLine(card, 'Source data unavailable.', 'p', 'public-data-summary');
    }
    if (type === 'email' && source === 'GitHub') {
      publicDataLine(card, 'Method: public API. Public GET/hash lookup, no account form submitted; mailbox canary unperformed.',
        'p', 'public-data-provenance');
      renderEmailUsernameLeads(card, item);
    }
    results.appendChild(card);
  }
  if (items.length > visible.length) {
    publicDataLine(results, `Showing ${visible.length} of ${items.length} source results.`, 'p', 'public-data-limit');
  }
  const limits = payload?.limits ?? payload?.limit;
  if (limits !== undefined) {
    let text;
    try { text = typeof limits === 'string' ? limits : JSON.stringify(limits); } catch (_) { text = ''; }
    if (text) publicDataLine(status, ` · Request limits: ${text}`, 'span', 'public-data-limit');
  }
  if (typeof payload?.observedAt === 'string') {
    publicDataLine(status, ` · Lookup observed: ${payload.observedAt}`, 'span', 'public-data-provenance');
  }
  rawDisclosure.hidden = type !== 'domain';
  rawJson.textContent = '';
  if (type === 'domain') {
    let raw = '';
    try { raw = JSON.stringify(payload, null, 2); } catch (_) {}
    rawJson.textContent = raw.length > 40000
      ? `${raw.slice(0, 40000)}\n… Raw JSON view capped at 40,000 characters.`
      : raw;
  }
}

function phoneCountryLabel(country, displayNames) {
  const callingCode = globalThis.libphonenumber.getCountryCallingCode(country);
  return `${displayNames.of(country) || country} (+${callingCode})`;
}

function populatePhoneCountrySelect(select) {
  if (!select || !globalThis.libphonenumber) return;
  const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
  const countries = globalThis.libphonenumber.getCountries()
    .map(country => ({ country, label: phoneCountryLabel(country, displayNames) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  select.replaceChildren();
  for (const { country, label } of countries) {
    const option = document.createElement('option');
    option.value = country;
    option.defaultSelected = country === 'AU';
    option.textContent = label;
    select.appendChild(option);
  }
  select.value = 'AU';
}

function parsePhoneInput(value, country, select) {
  const raw = String(value || '').trim();
  if (!raw) return { error: 'Enter a phone number to preview it.' };
  if (!/^[+0-9\s().#-]+(?:(?:ext\.?|x|#)\s*\d+)?$/i.test(raw)) {
    return { error: 'Use digits, spaces, brackets, an optional + or 00 country code, and an optional extension.' };
  }
  const international = raw.startsWith('+') || raw.startsWith('00');
  const normalized = raw.startsWith('00') ? `+${raw.slice(2)}` : raw;
  const parse = globalThis.libphonenumber?.parsePhoneNumberFromString;
  if (!parse) return { error: 'Phone format checking is temporarily unavailable.' };
  const phone = parse(normalized, international ? undefined : country);
  if (!phone || !phone.isPossible()) {
    return { error: `This number length does not fit ${phoneCountryLabel(country, new Intl.DisplayNames(['en'], { type: 'region' }))}. No lookup was sent.` };
  }
  const codes = new Map();
  for (const code of globalThis.libphonenumber.getCountries()) {
    const callingCode = globalThis.libphonenumber.getCountryCallingCode(code);
    if (!codes.has(callingCode)) codes.set(callingCode, []);
    codes.get(callingCode).push(code);
  }
  const sharedCountries = codes.get(phone.countryCallingCode) || [];
  if (international && sharedCountries.length === 1 && select && select.value !== sharedCountries[0]) {
    select.value = sharedCountries[0];
    return parsePhoneInput(raw, select.value, select);
  }
  const selectedCallingCode = globalThis.libphonenumber.getCountryCallingCode(country);
  if (international && sharedCountries.length > 1 && selectedCallingCode !== phone.countryCallingCode) {
    return { error: `This country code is shared. Select a country that uses +${phone.countryCallingCode} to state the numbering-plan assumption.` };
  }
  return {
    phone,
    e164: phone.number,
    internationalFormat: phone.formatInternational(),
    country,
    sharedCallingCode: sharedCountries.length > 1,
    international,
  };
}

function updatePublicPhoneControls(typeInput, valueInput, controls, countryInput, hint, preview, error) {
  const isPhone = typeInput.value === 'phone';
  controls.hidden = !isPhone;
  if (!isPhone) {
    valueInput.placeholder = typeInput.value === 'domain' ? 'example.com' : 'name@example.com';
    valueInput.maxLength = typeInput.value === 'domain' ? 253 : 254;
    hint.textContent = '';
    preview.textContent = '';
    error.hidden = true;
    return null;
  }
  valueInput.placeholder = '04xx xxx xxx';
  valueInput.maxLength = 64;
  const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
  const label = phoneCountryLabel(countryInput.value || 'AU', displayNames);
  hint.textContent = `Type the number without the country code — we add +${globalThis.libphonenumber.getCountryCallingCode(countryInput.value || 'AU')}.`;
  const parsed = parsePhoneInput(valueInput.value, countryInput.value || 'AU', countryInput);
  if (parsed.error) {
    preview.textContent = 'The number preview is unavailable until the format is corrected.';
    error.textContent = parsed.error;
    error.hidden = !valueInput.value.trim();
    return null;
  }
  error.textContent = '';
  error.hidden = true;
  const assumption = parsed.sharedCallingCode ? ` (${label}; country chosen in selector)` : ` (${label})`;
  preview.textContent = `Will check: ${parsed.internationalFormat}${parsed.phone.ext ? ` ext. ${parsed.phone.ext}` : ''}${assumption}.`;
  return parsed;
}

let publicDataFeatureEnabled = null;

function bindPublicDataForm(prefix, fixedType = null, surface = 'publicData') {
  const form = $(`${prefix}Form`);
  const typeInput = $(`${prefix}Type`);
  const valueInput = $(`${prefix}Value`);
  const submit = $(`${prefix}Submit`);
  const status = $(`${prefix}Status`);
  const results = $(`${prefix}Results`);
  const rawDisclosure = $(`${prefix}Raw`);
  const rawJson = $(`${prefix}RawJson`);
  const phoneControls = $('publicPhoneControls');
  const phoneCountry = $('publicPhoneCountry');
  const phoneHint = $('publicPhoneHint');
  const phonePreview = $('publicPhonePreview');
  const phoneError = $('publicPhoneError');
  const consentRow = $(`${prefix}EmailConsentRow`);
  const emailConsent = $(`${prefix}EmailConsent`);
  const pgpConsentRow = $('publicDataPgpConsentRow');
  const pgpConsent = $('publicDataPgpConsent');
  if (!form || !valueInput || !submit || !status || !results || !rawDisclosure || !rawJson ||
    (!fixedType && (!typeInput || !consentRow || !emailConsent))) return;
  if (!fixedType && phoneControls && phoneCountry && phoneHint && phonePreview && phoneError) {
    populatePhoneCountrySelect(phoneCountry);
    updatePublicPhoneControls(typeInput, valueInput, phoneControls, phoneCountry, phoneHint, phonePreview, phoneError);
  }
  const lookupType = () => fixedType || typeInput.value;
  let generation = 0;
  let pending = null;
  if (consentRow) consentRow.hidden = lookupType() !== 'email';
  if (pgpConsentRow) pgpConsentRow.hidden = lookupType() !== 'email';
  const clearResults = () => {
    generation++;
    pending?.abort();
    pending = null;
    emailAssociationController?.clear();
    $('gravatarClear')?.click?.();
    status.textContent = '';
    results.replaceChildren();
    rawDisclosure.hidden = true;
    rawJson.textContent = '';
    submit.disabled = false;
  };
  typeInput?.addEventListener('change', () => {
    consentRow.hidden = typeInput.value !== 'email';
    emailConsent.checked = false;
    if (pgpConsentRow) pgpConsentRow.hidden = typeInput.value !== 'email';
    if (pgpConsent) pgpConsent.checked = false;
    if (phoneControls && phoneCountry && phoneHint && phonePreview && phoneError) {
      updatePublicPhoneControls(typeInput, valueInput, phoneControls, phoneCountry, phoneHint, phonePreview, phoneError);
    }
    clearResults();
  });
  const updatePhonePreview = () => {
    if (lookupType() === 'email') clearResults();
    if (emailConsent) emailConsent.checked = false;
    if (pgpConsent) pgpConsent.checked = false;
    if (typeInput && phoneControls && phoneCountry && phoneHint && phonePreview && phoneError) {
      updatePublicPhoneControls(typeInput, valueInput, phoneControls, phoneCountry, phoneHint, phonePreview, phoneError);
    }
  };
  valueInput.addEventListener('input', updatePhonePreview);
  phoneCountry?.addEventListener('change', updatePhonePreview);
  form.addEventListener('reset', () => {
    clearResults();
    if (consentRow) setTimeout(() => { consentRow.hidden = lookupType() !== 'email'; }, 0);
    if (pgpConsentRow) setTimeout(() => { pgpConsentRow.hidden = lookupType() !== 'email'; }, 0);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!publicDataFeatureEnabled) return;
    const type = lookupType();
    if (!['email', 'phone', 'domain'].includes(type)) return;
    if (type === 'email' && !emailConsent.checked) {
      status.textContent = 'Confirm the email lookup disclosure before sending an email address.';
      return;
    }
    let value = String(valueInput.value || '').trim();
    if (!value) {
      status.textContent = 'Enter a value for this public-data lookup.';
      return;
    }
    let phoneState = null;
    if (type === 'phone') {
      phoneState = updatePublicPhoneControls(typeInput, valueInput, phoneControls, phoneCountry, phoneHint, phonePreview, phoneError);
      if (!phoneState) {
        status.textContent = 'Correct the phone number format before lookup; no request was sent.';
        return;
      }
      value = `${phoneState.e164}${phoneState.phone.ext ? ` ext. ${phoneState.phone.ext}` : ''}`;
    }
    if (type === 'domain') value = value.toLowerCase();
    const current = ++generation;
    pending?.abort();
    emailAssociationController?.clear();
    $('gravatarClear')?.click?.();
    const controller = new AbortController();
    pending = controller;
    submit.disabled = true;
    results.replaceChildren();
    rawDisclosure.hidden = true;
    rawJson.textContent = '';
    status.textContent = 'Complete the security check for one limited public-data lookup.';
    let associationStarted = false;
    try {
      const cfToken = await acquireTurnstileToken(surface, `${prefix}Turnstile`);
      if (!cfToken) throw new Error('Security check failed or timed out.');
      if (current !== generation) return;
      status.textContent = 'Requesting public source data…';
      if (type === 'email') {
        associationStarted = true;
        emailAssociationController?.start();
        if (startEmailGravatarLookup) {
          void startEmailGravatarLookup(value, (state, completed, attempted = true) => {
            if (current === generation) emailAssociationController?.record('Gravatar', state, completed, attempted);
          });
        } else {
          emailAssociationController?.record('Gravatar', 'unknown', false, false);
        }
      }
      const requestBody = { value, cfToken };
      if (type === 'phone') requestBody.country = phoneCountry.value || 'AU';
      if (type === 'email' && pgpConsent?.checked === true) requestBody.pgpOptIn = true;
      const response = await fetch(`/api/${type}-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        cache: 'no-store',
        signal: controller.signal,
      });
      let payload;
      try { payload = await response.json(); } catch (_) { payload = null; }
      if (!response.ok || !Array.isArray(payload?.results) ||
        (payload.type !== undefined && payload.type !== type)) {
        throw new Error(typeof payload?.error === 'string' ? payload.error : 'The lookup response was unavailable or invalid.');
      }
      if (current !== generation) return;
      if (type === 'email') {
        const github = payload.results.find(item => item.source === 'GitHub');
        const githubState = ['found', 'blocked'].includes(github?.status) ? github.status : 'unknown';
        emailAssociationController?.record('GitHub', githubState, githubState === 'found' && !github.truncated);
      }
      status.textContent = payload.results.length
        ? `${payload.results.length} source result${payload.results.length === 1 ? '' : 's'}; results describe sources only.`
        : 'Unknown: no source results were returned. This does not mean the target is absent.';
      renderPublicDataResults(type, payload, status, results, rawDisclosure, rawJson);
    } catch (error) {
      if (current !== generation || error?.name === 'AbortError') return;
      if (associationStarted) emailAssociationController?.record('GitHub', 'unknown', false);
      status.textContent = type === 'email' ? 'Unknown: email lookup unavailable.'
        : `Unknown: lookup unavailable — ${error?.message || 'public-data lookup failed'}`;
      const unavailable = { results: [{ source: 'Public data lookup', status: 'unavailable',
        observedAt: new Date().toISOString(), data: {}, reason: status.textContent }] };
      renderPublicDataResults(type, unavailable, status, results, rawDisclosure, rawJson);
    } finally {
      if (current === generation) {
        pending = null;
        submit.disabled = false;
      }
    }
  });
}

function renderEmailUsernameLeads(card, item) {
  if (!['found', 'blocked'].includes(item?.status) || !Array.isArray(item?.data?.profiles)) return;
  const seen = new Set();
  for (const profile of item.data.profiles.slice(0, 5)) {
    const handle = profile?.login;
    if (typeof handle !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(handle)
      || seen.has(handle.toLowerCase())) continue;
    seen.add(handle.toLowerCase());
    publicDataLine(card, `GitHub returned @${handle} as a public email association. This is a lead, not proof of account ownership or registration elsewhere.`, 'p', 'public-data-meaning');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.textContent = `Scan @${handle} as a username lead`;
    button.addEventListener('click', () => probePivotHandle(handle));
    card.appendChild(button);
    const link = document.createElement('a');
    link.href = `https://github.com/${encodeURIComponent(handle)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `Open @${handle} on GitHub`;
    card.appendChild(link);
  }
}

function initEmailRegistration() {
  const section = $('emailRegistration');
  const type = $('publicDataType');
  const input = $('publicDataValue');
  const show = $('emailRegistrationShow');
  const lead = $('emailRegistrationLead');
  const variant = $('emailRegistrationVariant');
  const useVariant = $('emailRegistrationUseVariant');
  const status = $('emailRegistrationStatus');
  const results = $('emailRegistrationResults');
  if (!section || !type || !input || !show || !lead || !variant || !useVariant || !status || !results) return;
  let stream = null;
  let canonical = '';
  let coverage = null;
  let outcomes = {};
  const updateCoverage = () => {
    if (!coverage) return;
    const values = Object.values(outcomes);
    const completed = values.filter(item => item.completed).length;
    const blocked = values.filter(item => item.state === 'blocked').length;
    status.textContent = `${coverage.registered} registered; ${coverage.associationEnabled} public-association enabled; ${coverage.registrationVerified} registration verified; ${coverage.notWired} not wired. ${values.length} attempted; ${completed} completed; ${blocked} blocked.`;
  };
  emailAssociationController = {
    start() {
      outcomes = { GitHub: { state: 'pending', completed: false }, Gravatar: { state: 'pending', completed: false } };
      try { show.click(); } catch (_) { status.textContent = 'Service coverage is unavailable.'; }
      updateCoverage();
    },
    record(service, state, completed, attempted = true) {
      if (!Object.hasOwn(outcomes, service)) return;
      if (attempted) outcomes[service] = { state, completed };
      else delete outcomes[service];
      updateCoverage();
    },
    clear() {
      stream?.close();
      stream = null;
      coverage = null;
      outcomes = {};
      status.textContent = '';
      results.replaceChildren();
    },
  };
  const update = () => {
    section.hidden = type.value !== 'email';
    const parts = input.value.trim().split('@');
    const local = parts.length === 2 ? parts[0] : '';
    lead.hidden = !/^[A-Za-z0-9._-]{1,50}$/.test(local);
    canonical = '';
    if (parts.length === 2 && /^(gmail\.com|googlemail\.com)$/i.test(parts[1])) {
      const base = local.split('+')[0].replace(/\./g, '').toLowerCase();
      if (base && /^[a-z0-9]+$/.test(base)) canonical = `${base}@gmail.com`;
    }
    if (canonical && canonical !== input.value.trim().toLowerCase()) {
      variant.textContent = `Gmail ignores dots and plus tags for delivery. A possible delivery equivalent is ${canonical}. Other services may treat addresses differently.`;
      useVariant.hidden = false;
    } else {
      variant.textContent = '';
      useVariant.hidden = true;
    }
  };
  type.addEventListener('change', () => {
    stream?.close();
    stream = null;
    status.textContent = '';
    results.replaceChildren();
    update();
  });
  input.addEventListener('input', update);
  $('publicDataForm')?.addEventListener('reset', () => {
    stream?.close();
    stream = null;
    results.replaceChildren();
    status.textContent = '';
    setTimeout(update, 0);
  });
  lead.addEventListener('click', () => {
    const local = input.value.trim().split('@')[0];
    probePivotHandle(local);
  });
  useVariant.addEventListener('click', () => {
    if (!canonical) return;
    input.value = canonical;
    const consent = $('publicDataEmailConsent');
    const pgpConsent = $('publicDataPgpConsent');
    if (consent) consent.checked = false;
    if (pgpConsent) pgpConsent.checked = false;
    update();
    status.textContent = 'Variant selected. Confirm the disclosure and submit a separate lookup to search it.';
  });
  show.addEventListener('click', () => {
    stream?.close();
    results.replaceChildren();
    status.textContent = 'Loading service coverage…';
    const source = new EventSource('/api/email-registration');
    stream = source;
    source.onmessage = event => {
      if (stream !== source) return;
      let item;
      try { item = JSON.parse(event.data); } catch (_) { return; }
      if (item.type === 'coverage') {
        coverage = item;
        updateCoverage();
      } else if (item.type === 'module') {
        const card = document.createElement('article');
        card.className = 'public-data-card';
        publicDataLine(card, item.status === 'public_association'
          ? `${item.service} can check for a public association; see the lookup result above. A miss does not rule out an account.`
          : `${item.service} could not be checked — no reviewed public association method is wired.`, 'p', 'public-data-meaning');
        publicDataLine(card, item.reason || 'No verified silent method is wired.', 'p', 'public-data-reason');
        publicDataLine(card, `Method class: ${item.methodClass || 'not selected'}. Candidate: ${item.candidateMethod || 'not selected'}.`, 'p', 'public-data-provenance');
        publicDataLine(card, item.status === 'public_association'
          ? 'Public GET/hash lookup, no account form submitted; mailbox canary unperformed.'
          : `Registration validation: ${item.validation || 'not verified'}. Fixtures: ${item.fixtureState || 'not tested'}. Silence canary: ${item.canaryState || 'untested'}.`, 'p', 'public-data-provenance');
        if (Array.isArray(item.evidence) && item.evidence.length) {
          publicDataLine(card, `Candidate fields (not captured by this registry): ${item.evidence.join(', ')}.`, 'p', 'public-data-provenance');
        }
        const canary = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Planned mailbox canary (not performed)';
        canary.appendChild(summary);
        publicDataLine(canary, item.canary || 'Select a permitted silent method before checking any mailbox.', 'p', 'public-data-provenance');
        card.appendChild(canary);
        results.appendChild(card);
      } else if (item.type === 'done') {
        source.close();
        if (stream === source) stream = null;
      }
    };
    source.onerror = () => {
      source.close();
      if (stream !== source) return;
      stream = null;
      status.textContent += ' Coverage stream interrupted; displayed cards are preserved.';
    };
  });
  update();
}

function initPublicDataLookup() {
  const section = $('publicDataSection');
  if (!section) return;
  section.hidden = true;
  bindPublicDataForm('publicData');
  initEmailRegistration();
  fetch('/api/public-config', { cache: 'no-store', signal: AbortSignal.timeout(2500) })
    .then(response => response.ok ? response.json() : null)
    .then(config => {
      publicDataFeatureEnabled = config?.publicDataEnabled === true;
      section.hidden = !publicDataFeatureEnabled;
      renderPivotSources();
    })
    .catch(() => {
      publicDataFeatureEnabled = false;
      section.hidden = true;
      renderPivotSources();
    });
}

/* Static, curated reference sources for each pivot mode. These are plain
 * link cards — nothing is fetched or searched; the URL is built from the
 * current scan target and opened manually by the user. */
const PIVOT_SOURCES = {
  email: [
    { name: 'HIBP',        note: 'Check breach exposure for this email', home: 'https://haveibeenpwned.com/', url: t => `https://haveibeenpwned.com/account/${encodeURIComponent(t)}` },
    { name: 'Epieos',      note: 'Reverse email lookup across linked services', home: 'https://epieos.com/', url: t => `https://epieos.com/?q=${encodeURIComponent(t)}&t=email` },
    { name: 'IntelX',      note: 'Deep-index search for leaked and indexed references', home: 'https://intelx.io/', url: t => `https://intelx.io/?s=${encodeURIComponent(t)}` },
    { name: 'GitHub Code', note: 'Search commits/code for this email', home: 'https://github.com/', url: t => `https://github.com/search?q=${encodeURIComponent('"' + t + '"')}&type=code` },
  ],
  phone: [
    { name: 'ThatsThem',   note: 'Reverse phone directory lookup', home: 'https://thatsthem.com/', url: t => `https://thatsthem.com/phone/${encodeURIComponent(t.replace(/[^0-9]/g, ''))}` },
    { name: 'Sync.me',     note: 'Caller ID / reverse phone lookup', home: 'https://sync.me/', url: t => `https://sync.me/search/?number=${encodeURIComponent(t)}` },
    { name: 'NumLookup',   note: 'Carrier and line-type lookup', home: 'https://www.numlookup.com/', url: t => `https://www.numlookup.com/${encodeURIComponent(t.replace(/[^0-9+]/g, ''))}` },
    { name: 'TruePeopleSearch', note: 'Reverse phone lookup', home: 'https://www.truepeoplesearch.com/', url: t => `https://www.truepeoplesearch.com/results?phoneno=${encodeURIComponent(t.replace(/\D/g, ''))}` },
  ],
  domain: [
    { name: 'WHOIS', note: 'Look up domain registration', home: 'https://who.is/', url: t => `https://who.is/whois/${encodeURIComponent(t)}` },
    { name: 'DNSdumpster', note: 'Open a domain infrastructure map', home: 'https://dnsdumpster.com/', url: t => `https://dnsdumpster.com/static/map/${encodeURIComponent(t)}.png` },
    { name: 'VirusTotal', note: 'Look up domain reputation', home: 'https://www.virustotal.com/', url: t => `https://www.virustotal.com/gui/domain/${encodeURIComponent(t)}` },
  ],
};

function pivotTarget(mode) {
  const target = String(lastScannedTarget || '').trim();
  if (mode === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target) ? target : '';
  if (mode === 'phone') return /^\+?[\d\s().-]+$/.test(target) && target.replace(/\D/g, '').length >= 7 ? target : '';
  if (mode === 'domain') return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(target) ? target.toLowerCase() : '';
  return '';
}

function renderPivotSources() {
  const listEl = $('pivotList');
  if (!listEl) return;
  if (publicDataFeatureEnabled === null) {
    listEl.textContent = 'Checking public lookup availability…';
    return;
  }
  if (publicDataFeatureEnabled) {
    listEl.innerHTML = '<p>Use the <a href="#publicDataSection">Public data lookup</a> for limited email, phone, and domain results. Manual breach-search links are not offered here.</p>';
    return;
  }
  listEl.innerHTML = ['email', 'phone', 'domain'].flatMap(mode => {
    const target = pivotTarget(mode);
    return PIVOT_SOURCES[mode].map(source => {
      const href = safeUrl(target ? source.url(target) : source.home);
      return `
        <div class="wmn-source-card">
          <div class="wmn-source-row">
            <span class="wmn-source-name" title="${escHtml(source.note)}">${escHtml(source.name)}</span>
            <a class="wmn-source-link" href="${escHtml(href)}" target="_blank" rel="noopener noreferrer" title="${escHtml(target ? source.note : `Open ${source.name} to enter a ${mode}`)}" aria-label="${escHtml(`Open ${source.name}: ${target ? source.note : `enter a ${mode} manually`}`)}">↗</a>
          </div>
        </div>
      `;
    });
  }).join('');
}

/* ── Dork results — rendered as a search-engine results page (SERP):
 * clickable blue title, green breadcrumb URL, gray snippet text, and an
 * optional lazy-loaded thumbnail pulled from the target page's og:image.
 * Every engine (google/bing/ddg/yandex) renders with this exact layout. */
function renderDorkResults(searched, loadPreviews = true) {
  if (!dorkResultsList || !dorkStatus) return;
  if (!dorkResults.length) {
    dorkStatus.textContent = searched
      ? 'No indexed references to show.'
      : lastScannedTarget ? `Ready to search ${lastScannedTarget}. Click Search web to continue.` : 'Run a scan to choose a username.';
    dorkResultsList.innerHTML = searched
      ? '<div class="wmn-empty">No results to show.</div>'
      : '<div class="wmn-empty">Press Search web to look for indexed references.</div>';
    return;
  }
  const providerLabels = { 'lite-ddg': 'DuckDuckGo Lite', 'bing-html': 'Bing',
    'proxy-ddg': 'DuckDuckGo via proxy', 'proxy-bing': 'Bing via proxy',
    'proxy-google': 'Google via proxy', 'proxy-yandex': 'Yandex via proxy' };
  const providerLabel = providerLabels[dorkProvider] || 'Search provider';
  dorkStatus.textContent = `${dorkResults.length} results from ${providerLabel} for ${lastScannedTarget || 'current target'}`;
  dorkResultsList.innerHTML = dorkResults.map((item, idx) => {
    const cleanUrl = String(item.url || '').replace(/\s+/g, '');
    const safeHref = escHtml(safeUrl(cleanUrl));
    let host = cleanUrl;
    try { host = new URL(cleanUrl).hostname.replace(/^www\./, ''); } catch (_) { /* keep raw */ }
    const displayUrl = cleanUrl.length > 90 ? `${cleanUrl.slice(0, 87)}…` : cleanUrl;
    const snippetHtml = item.snippet
      ? `<div class="serp-snippet">${escHtml(item.snippet)}</div>`
      : '';
    return `
      <div class="serp-result">
        <div class="serp-thumb" data-preview-url="${escHtml(cleanUrl)}" data-preview-idx="${idx}">
          <img class="serp-thumb-img" alt="" loading="lazy">
        </div>
        <div class="serp-body">
          <div class="serp-breadcrumb">${escHtml(host)}</div>
          <a class="serp-title" href="${safeHref}" target="_blank" rel="noopener noreferrer">${escHtml(item.title || cleanUrl || 'Result')}</a>
          <div class="serp-url">${escHtml(displayUrl)}</div>
          ${snippetHtml}
        </div>
      </div>
    `;
  }).join('');

  if (loadPreviews) loadDorkThumbnails();
}

// Lazily fetch an og:image/twitter:image preview for each rendered result.
// Small batch size (4) since there are only ever ~8 results per engine —
// no need for a full concurrency-controlled queue like the main scan.
async function loadDorkThumbnails() {
  const thumbs = [...dorkResultsList.querySelectorAll('.serp-thumb[data-preview-url]')];
  for (let i = 0; i < thumbs.length; i += 4) {
    await Promise.all(thumbs.slice(i, i + 4).map(async (thumb) => {
      const url = thumb.dataset.previewUrl;
      if (!url) return;
      try {
        const resp = await fetch(`/api/link-preview?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(7000) });
        const payload = await resp.json();
        if (payload && payload.ok && payload.image) {
          const img = thumb.querySelector('.serp-thumb-img');
          if (img) {
            img.src = payload.image;
            img.onerror = () => thumb.classList.add('no-image');
            thumb.classList.add('has-image');
          }
        } else {
          thumb.classList.add('no-image');
        }
      } catch (_) {
        thumb.classList.add('no-image');
      }
    }));
  }
}

async function runDorkSearch() {
  if (!lastScannedTarget) return;
  const target = lastScannedTarget;
  const engine = activeDorkEngine;
  const generation = ++dorkSearchGeneration;
  if (dorkSearchBtn) dorkSearchBtn.disabled = true;
  if (dorkTabs) dorkTabs.querySelectorAll('.dork-tab').forEach(button => button.disabled = true);
  dorkStatus.textContent = `Searching for ${target}. This sends the username to an external search provider…`;
  try {
    const response = await fetch(`/api/dork-search?target=${encodeURIComponent(target)}&engine=${encodeURIComponent(engine)}`, {
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) {
      const error = new Error(payload.error || 'Search-engine lookup failed');
      error.unavailable = payload.unavailable === true && payload.engine === engine;
      throw error;
    }
    if (lastScannedTarget !== target || dorkSearchGeneration !== generation) return;
    const results = (Array.isArray(payload.results) ? payload.results : []).slice(0, 8).map((item, idx) => ({
      title: item.title || `Result ${idx + 1}`,
      url: item.url,
      snippet: item.snippet || '',
      provider: item.provider || payload.provider || '',
    }));
    const provider = results.length ? payload.provider || results[0].provider : '';
    dorkResultsCache.set(`${target}\n${engine}`, { results, provider });
    if (activeDorkEngine === engine) {
      dorkResults = results;
      dorkProvider = provider;
      renderDorkResults(true);
    }
  } catch (err) {
    if (lastScannedTarget === target && dorkSearchGeneration === generation && activeDorkEngine === engine) {
      dorkResults = [];
      dorkProvider = '';
      const engineLabel = { google: 'Google', bing: 'Bing', ddg: 'DuckDuckGo', yandex: 'Yandex' }[engine] || 'Selected search engine';
      const message = err && err.unavailable
        ? `${engineLabel} is currently unavailable. Try another engine or try again later.`
        : (err && err.name === 'TimeoutError')
          ? `${engineLabel} search timed out.`
          : `${engineLabel} search failed.`;
      dorkStatus.textContent = message;
      dorkResultsList.innerHTML = `<div class="wmn-empty">${escHtml(message)}</div>`;
    }
  } finally {
    if (dorkSearchGeneration === generation) {
      if (dorkSearchBtn) dorkSearchBtn.disabled = !lastScannedTarget;
      if (dorkTabs) dorkTabs.querySelectorAll('.dork-tab').forEach(button => button.disabled = !lastScannedTarget);
    }
  }
}

function initSidePanel() {
  const panel     = $('caseNotepad');
  const tabBtn    = $('sideNotepadTab');
  const closeBtn  = $('notepadCloseBtn');
  const detachBtn = $('notepadDetachBtn');
  const detachBar = $('spDetachBar');
  const formatBar = panel && panel.querySelector('.np-format-bar');
  if (!panel || !tabBtn) return;
  loadAnalystState();

  const requirementForm = $('npRequirement');
  if (requirementForm) requirementForm.addEventListener('submit', event => {
    event.preventDefault();
    saveRequirement({
      decision: $('npReqDecision').value,
      deadline: $('npReqDeadline').value,
      stopCriteria: $('npReqStop').value,
    });
    updateNotepad();
  });
  const annotateCase = $('npAnnotateCase');
  if (annotateCase) annotateCase.addEventListener('click', () => {
    const text = window.prompt('Analyst case note:');
    if (text === null || !text.trim()) return;
    annotatePin(null, text);
    updateNotepad();
  });
  const achClear = $('npAchClear');
  if (achClear) achClear.addEventListener('click', () => {
    if (!window.confirm('Clear the ACH worksheet?')) return;
    clearAchWorksheet();
    updateNotepad();
  });

  // ── Restore edge/position from localStorage ─────────────────────────
  const savedEdge = localStorage.getItem('np_edge') || 'right';
  const savedPos  = parseFloat(localStorage.getItem('np_pos') || '50');
  applyEdgePos(panel, savedEdge, savedPos);

  let panelOpen   = false;
  let dragging    = false;
  let startX, startY, currentEdge = savedEdge, currentPos = savedPos;

  function openPanel() {
    panelOpen = true;
    panel.classList.add('sp-open');
    tabBtn.setAttribute('aria-expanded', 'true');
    fitNotepadInViewport();
  }
  function closePanel() {
    panelOpen = false;
    panel.classList.remove('sp-open');
    tabBtn.setAttribute('aria-expanded', 'false');
  }

  // ── Detach / Reattach ────────────────────────────────────────────────
  let isDetached = localStorage.getItem('np_detached') === '1';

  function setDetached(flag) {
    isDetached = flag;
    localStorage.setItem('np_detached', flag ? '1' : '0');
    panel.classList.toggle('detached', flag);
    if (flag) {
      // Float the panel
      panel.classList.add('sp-open');
      const dx = parseFloat(localStorage.getItem('np_dx') || String(Math.max(20, window.innerWidth  - 340)));
      const dy = parseFloat(localStorage.getItem('np_dy') || String(Math.max(20, window.innerHeight - 420)));
      panel.style.left   = dx + 'px';
      panel.style.top    = dy + 'px';
      panel.style.right  = 'auto';
      panel.style.bottom = 'auto';
      panel.style.transform = '';
      fitNotepadInViewport();
      // Make drag bar the move handle; save position on mouseup
      if (detachBar) {
        makeDraggable(panel, detachBar);
        // Persist position when dragging ends
        document.addEventListener('mouseup', function saveDrag() {
          if (!isDetached) { document.removeEventListener('mouseup', saveDrag); return; }
          localStorage.setItem('np_dx', String(Math.round(parseFloat(panel.style.left)  || 0)));
          localStorage.setItem('np_dy', String(Math.round(parseFloat(panel.style.top)   || 0)));
        });
      }
      if (detachBtn) { detachBtn.textContent = '\u229f'; detachBtn.title = 'Re-attach to edge'; }
    } else {
      // Return to edge
      applyEdgePos(panel, currentEdge, currentPos);
      if (!panelOpen) closePanel();
      else fitNotepadInViewport();
      if (detachBtn) { detachBtn.textContent = '\u229e'; detachBtn.title = 'Detach from edge'; }
    }
  }

  if (detachBtn) detachBtn.addEventListener('click', () => setDetached(!isDetached));

  // Restore detached state on load
  if (isDetached) {
    setDetached(true);
  }

  // Tab click: toggle open/close. Drag detection prevents accidental toggle.
  tabBtn.addEventListener('pointerdown', (e) => {
    dragging = false;
    startX = e.clientX;
    startY = e.clientY;
    tabBtn.setPointerCapture(e.pointerId);
  });

  tabBtn.addEventListener('pointermove', (e) => {
    if (!e.buttons) return;
    const dx = Math.abs(e.clientX - startX);
    const dy = Math.abs(e.clientY - startY);
    if (dx > 6 || dy > 6) dragging = true;
    if (!dragging) return;

    // Find closest edge
    const W = window.innerWidth, H = window.innerHeight;
    const dists = {
      right:  W - e.clientX,
      left:   e.clientX,
      top:    e.clientY,
      bottom: H - e.clientY,
    };
    currentEdge = Object.keys(dists).reduce((a, b) => dists[a] < dists[b] ? a : b);
    currentPos  = (currentEdge === 'left' || currentEdge === 'right')
      ? (e.clientY / H) * 100
      : (e.clientX / W) * 100;

    applyEdgePos(panel, currentEdge, currentPos);
    fitNotepadInViewport();
  });

  tabBtn.addEventListener('pointerup', () => {
    if (dragging) {
      localStorage.setItem('np_edge', currentEdge);
      localStorage.setItem('np_pos', String(currentPos.toFixed(1)));
    } else {
      // Simple click — toggle
      panelOpen ? closePanel() : openPanel();
    }
    dragging = false;
  });

  if (closeBtn) closeBtn.addEventListener('click', closePanel);

  function fitNotepadInViewport() {
    if (!panel.classList.contains('sp-open')) return;
    const detached = panel.classList.contains('detached');
    const rect = panel.getBoundingClientRect();
    if (detached || panel.dataset.edge === 'left' || panel.dataset.edge === 'right') {
      const shift = rect.top < 0 ? -rect.top : rect.bottom > window.innerHeight ? window.innerHeight - rect.bottom : 0;
      if (shift) panel.style.top = `${(detached ? rect.top : rect.top + rect.height / 2) + shift}px`;
    }
    if (detached || panel.dataset.edge === 'top' || panel.dataset.edge === 'bottom') {
      const shift = rect.left < 0 ? -rect.left : rect.right > window.innerWidth ? window.innerWidth - rect.right : 0;
      if (shift) panel.style.left = `${(detached ? rect.left : rect.left + rect.width / 2) + shift}px`;
    }
  }
  window.addEventListener('resize', fitNotepadInViewport);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fitNotepadInViewport).observe(panel);

  // ── Pin a URL from dork results ─────────────────────────────────────
  function addPinFromUrl(url, source) {
    const t = (url || '').trim();
    if (!t) return false;
    try { new URL(t); } catch (_) { return false; }
    if (pinnedItems.some(p => p.url === t)) return false;
    const label = t.replace(/^https?:\/\//, '').replace(/\/$/, '').substring(0, 55);
    const pin = (typeof directProfilePin === 'function' && directProfilePin(t)) ||
      { name: label, url: t, status: 'manual', pinOrigin: 'user_added', category: source || 'manual',
        sourceId: null, profile: null, evidence: null, provenance: null };
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    pinnedItems.push(pin);
    pinStore.putPin(pin);
    updateNotepad();
    fetchPinMeta(pinnedItems.length - 1);
    return true;
  }

  // ── Notepad content (localStorage) ─────────────────────────────────
  const npTitle  = $('npTitle');
  const npEditor = $('npEditor');
  if (npTitle) {
    const sv = localStorage.getItem('probe_case_title');
    if (sv) npTitle.value = sv;
    npTitle.addEventListener('input', () => localStorage.setItem('probe_case_title', npTitle.value));
  }
  if (npEditor) {
    const sv = localStorage.getItem('probe_case_content');
    if (sv) {
      const restored = sanitizeRichHtml(sv);
      if (restored !== null) npEditor.innerHTML = restored;
      else showCaseWarning('Saved notes exceed 100 KiB after formatting and were not loaded. They are preserved until you explicitly agree to replace them.');
    }
    npEditor.addEventListener('input', () => {
      saveCaseNotes(npEditor.innerHTML || '');
    });
  }

  // ── Format bar ──────────────────────────────────────────────────────
  const fmtBold   = $('npFmtBold');
  const fmtUnder  = $('npFmtUnder');
  const fmtBullet = $('npFmtBullet');
  if (fmtBold)   fmtBold.addEventListener('mousedown',   (e) => { e.preventDefault(); document.execCommand('bold'); });
  if (fmtUnder)  fmtUnder.addEventListener('mousedown',  (e) => { e.preventDefault(); document.execCommand('underline'); });
  if (fmtBullet) fmtBullet.addEventListener('mousedown', (e) => { e.preventDefault(); document.execCommand('insertUnorderedList'); });

  // ── Export (markdown only) ───────────────────────────────────────────
  const npExportBtn = $('npExportBtn');
  if (npExportBtn) npExportBtn.addEventListener('click', exportMarkdown);
  const npExportBundleBtn = $('npExportBundleBtn');
  if (npExportBundleBtn) npExportBundleBtn.addEventListener('click', exportCaseBundle);
  const npImportBundleBtn = $('npImportBundleBtn');
  const npBundleFile = $('npBundleFile');
  if (npImportBundleBtn && npBundleFile) {
    npImportBundleBtn.addEventListener('click', () => npBundleFile.click());
    npBundleFile.addEventListener('change', async () => {
      const file = npBundleFile.files && npBundleFile.files[0];
      if (file) await importCaseBundle(file);
      npBundleFile.value = '';
    });
  }

  // ── URL pin input ────────────────────────────────────────────────────
  const npAddUrl   = $('npAddUrl');
  const npUrlInput = $('npUrlInput');
  if (npAddUrl)   npAddUrl.addEventListener('click', () => { if (addPinFromUrl(npUrlInput ? npUrlInput.value : '', 'manual')) { if (npUrlInput) npUrlInput.value = ''; } });
  if (npUrlInput) npUrlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && addPinFromUrl(npUrlInput.value, 'manual')) npUrlInput.value = ''; });
  const npClearSaved = $('npClearSaved');
  if (npClearSaved) npClearSaved.addEventListener('click', async () => {
    if (!window.confirm('Delete all saved pins, captures and analyst grades, log, clusters, markings and tasks from this browser? This cannot be undone. Case title and notes are not deleted.')) return;
    pinnedItems = []; captures = {};
    await pinStore.clearAll();
    try {
      localStorage.removeItem(ANALYST_STORAGE_KEY);
      localStorage.removeItem(`${ANALYST_STORAGE_KEY}_backup`);
      analystState = sanitiseAnalystState(null);
      analystBaselineRequirement = null;
      analystCorruptRaw = null;
      analystBaselineAch = emptyAchState();
      analystBaselineState = analystStateBaseline(analystState);
      if (requirementForm) delete requirementForm.dataset.requirementSnapshot;
    } catch (_) {
      showCaseWarning('Analyst work could not be cleared from browser storage.');
    }
    updateNotepad();
  });

  updateDorkPanel('');
  updateNotepad();
}

/* ── Edge/position helper ────────────────────────────────────────────── */
function applyEdgePos(panel, edge, pos) {
  const pct = `${Math.max(8, Math.min(92, pos)).toFixed(1)}%`;
  panel.dataset.edge = edge;
  panel.style.top    = '';
  panel.style.bottom = '';
  panel.style.left   = '';
  panel.style.right  = '';
  panel.style.transform = '';
  if (edge === 'right') {
    panel.style.right     = '0';
    panel.style.top       = pct;
    panel.style.transform = 'translateY(-50%)';
  } else if (edge === 'left') {
    panel.style.left      = '0';
    panel.style.top       = pct;
    panel.style.transform = 'translateY(-50%)';
  } else if (edge === 'top') {
    panel.style.top       = '0';
    panel.style.left      = pct;
    panel.style.transform = 'translateX(-50%)';
  } else {
    panel.style.bottom    = '0';
    panel.style.left      = pct;
    panel.style.transform = 'translateX(-50%)';
  }
}

/* ── Platforms grid (static, rendered on load) ───────────────────────── */
function initPlatformsGrid(sites) {
  // Platforms to feature in the ticker (order matters for visual variety)
  const FEATURED_ORDER = [
    'GitHub','Instagram','TikTok','Reddit','YouTube','Twitch',
    'Snapchat','LinkedIn','Pinterest','Steam','Discord','Spotify',
    'SoundCloud','Vimeo','DeviantArt','Medium','Behance','Dribbble',
    'Patreon','Fiverr','Etsy','GitLab','Telegram','Mastodon','Flickr',
  ];

  const activeSites = (sites || []).filter(s => !s.defunct);
  const featured = FEATURED_ORDER
    .map(name => activeSites.find(s => s.name === name))
    .filter(Boolean);

  // Fallback: fill with alphabetical active sites if featured list too short
  if (featured.length < 12) {
    activeSites.forEach(s => {
      if (!featured.find(f => f.name === s.name)) featured.push(s);
    });
    featured.length = Math.min(featured.length, 25);
  }

  function makeChip(site, hiddenFromAssistiveTech = false) {
    let domain = '';
    try { domain = new URL(site.urlMain || site.url.replace('{}', 'x')).hostname.replace(/^www\./, ''); } catch(_) {}
    const chip = document.createElement('div');
    chip.className = 'platform-chip';
    chip.title = site.name;
    if (hiddenFromAssistiveTech) chip.setAttribute('aria-hidden', 'true');
    chip.innerHTML = domain
      ? `<img class="chip-logo" src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32" alt="" loading="lazy"><span class="chip-name">${escHtml(site.name)}</span>`
      : `<span class="chip-name">${escHtml(site.name)}</span>`;
    return chip;
  }

  const track = $('platformsGrid');
  if (!track) return;

  // Build two copies for seamless infinite scroll
  const frag = document.createDocumentFragment();
  featured.forEach(site => frag.appendChild(makeChip(site)));
  featured.forEach(site => frag.appendChild(makeChip(site, true)));
  track.appendChild(frag);

}

/* ── Profile details (public page fields read during the scan) ───────── */
function httpsUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' && u.href.length <= 2048 &&
      !u.username && !u.password && !isPrivateProfileHost(u.hostname)
      ? u.href : null;
  } catch (_) { return null; }
}

function isPrivateProfileHost(value) {
  const host = String(value || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isPrivateProfileIpv4(host);
  }
  if (host.includes(':')) {
    return isPrivateProfileIpv6(host);
  }
  return false;
}

function isPrivateProfileIpv4(value) {
  const octets = String(value).split('.').map(Number);
  if (octets.length !== 4 || octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19));
}

function ipv6Words(value) {
  let address = String(value).toLowerCase();
  if (address.includes('%')) return null;
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    const ipv4 = address.slice(lastColon + 1);
    if (isPrivateProfileIpv4(ipv4) && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ipv4)) return null;
    const octets = ipv4.split('.').map(Number);
    if (octets.length !== 4 || octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    address = `${address.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const zeroCount = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (zeroCount < (halves.length === 2 ? 1 : 0)) return null;
  const words = [...left, ...Array(zeroCount).fill('0'), ...right].map(part => /^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : NaN);
  return words.length === 8 && words.every(Number.isFinite) ? words : null;
}

function isPrivateProfileIpv6(address) {
  const words = ipv6Words(address);
  if (!words) return true;
  const [a, b, c, d, e, f, g, h] = words;
  const allZeroPrefix = words.slice(0, 6).every(word => word === 0);
  if (allZeroPrefix && (g !== 0 || h !== 0)) {
    const ipv4 = `${g >> 8}.${g & 255}.${h >> 8}.${h & 255}`;
    if (isPrivateProfileIpv4(ipv4)) return true;
  }
  if (words.every(word => word === 0) || (allZeroPrefix && g === 0 && h === 1) ||
      (a & 0xfe00) === 0xfc00 || (a & 0xffc0) === 0xfe80 ||
      (a & 0xffc0) === 0xfec0 || (a & 0xff00) === 0xff00) return true;

  // Avoid translated/private destinations and transition mechanisms whose
  // embedded IPv4 address can otherwise bypass the hostname checks.
  if (a === 0x0064 && b === 0xff9b) return true; // Well-known/local-use NAT64
  if (a === 0x2001 && b === 0x0000) return true; // Teredo
  if (a === 0x2002) return true; // 6to4 transition prefix
  if (a === 0x2001 && b === 0x0db8) return true; // Documentation prefix
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return true; // IPv4-mapped
  return false;
}

function compactCount(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(n);
}

function profileBlockHtml(profile, provenance = null, enrichment = null, isCurrentCapture = false, options = null) {
  options = options || {};
  const extracted = field => !options.hideFieldProvenance && provenance && provenance[field] && provenance[field].kind === 'extracted'
    ? ` <small title="${escHtml(`Extracted from ${provenance[field].schema || 'page metadata'}; not verified`)}">extracted · unverified</small>` : '';
  const linkedAccounts = Array.isArray(profile.linkedAccounts) ? profile.linkedAccounts : [];
  const links = Array.isArray(profile.links) ? profile.links : [];
  const handleHasLink = (service, hosts, handle) => {
    const key = String(handle).toLowerCase();
    if (linkedAccounts.some(account => String(account.site).toLowerCase().includes(service) &&
        String(account.username).toLowerCase() === key)) return true;
    return links.some(value => {
      try {
        const url = new URL(safeUrl(value));
        return hosts.includes(url.hostname.toLowerCase().replace(/^www\./, '')) &&
          url.pathname.split('/').filter(Boolean)[0]?.toLowerCase() === key;
      } catch (_) { return false; }
    });
  };
  const facts = [];
  if (profile.verified) facts.push('<span class="profile-verified" title="The platform marks this account as verified">Verified</span>');
  if (profile.location) facts.push(`<span>${escHtml(profile.location)}${extracted('location')}</span>`);
  if (profile.joined) facts.push(`<span>Joined ${escHtml(profile.joined)}${extracted('joined')}</span>`);
  if (profile.lastActive) facts.push(`<span>Active ${escHtml(profile.lastActive)}</span>`);
  if (profile.followers > 0) facts.push(`<span>${escHtml(compactCount(profile.followers))} followers</span>`);
  if (profile.following > 0) facts.push(`<span>${escHtml(compactCount(profile.following))} following</span>`);
  if (profile.posts > 0) facts.push(`<span>${escHtml(compactCount(profile.posts))} posts</span>`);
  if (profile.accountId) facts.push(`<span>Account ID: ${escHtml(profile.accountId)}${extracted('accountId')}</span>`);
  if (profile.lastPosted) facts.push(`<span>Last posted ${escHtml(profile.lastPosted)}</span>`);
  if (profile.trustLevel > 0) facts.push(`<span>Trust level ${escHtml(profile.trustLevel)}</span>`);
  if (profile.badgeCount > 0) facts.push(`<span>${escHtml(compactCount(profile.badgeCount))} badges</span>`);
  if (profile.groups?.length) facts.push(`<span>Groups: ${escHtml(profile.groups.join(', '))}</span>`);
  if (profile.pronouns) facts.push(`<span>Pronouns: ${escHtml(profile.pronouns)}</span>`);
  if (profile.timezone) facts.push(`<span>Time zone: ${escHtml(profile.timezone)}</span>`);
  if (profile.title) facts.push(`<span>Title: ${escHtml(profile.title)}</span>`);
  if (profile.profileViews > 0) facts.push(`<span>${escHtml(compactCount(profile.profileViews))} profile views</span>`);
  if (profile.timeRead > 0) facts.push(`<span>${escHtml(compactCount(profile.timeRead))} seconds read</span>`);
  if (profile.isAdmin != null) facts.push(`<span>Administrator: ${profile.isAdmin ? 'yes' : 'no'}</span>`);
  if (profile.isModerator != null) facts.push(`<span>Moderator: ${profile.isModerator ? 'yes' : 'no'}</span>`);
  if (profile.contactEmail) facts.push(`<span title="Shown publicly on the profile">${escHtml(profile.contactEmail)}</span>`);
  if (profile.twitterUsername && !handleHasLink('twitter', ['x.com', 'twitter.com'], profile.twitterUsername)) facts.push(`<span>Twitter username: @${escHtml(profile.twitterUsername)}</span>`);
  if (profile.githubUsername && !handleHasLink('github', ['github.com'], profile.githubUsername)) facts.push(`<span>GitHub username: @${escHtml(profile.githubUsername)}</span>`);
  if (profile.keybaseProofs?.length) {
    facts.push('<span>Keybase proofs (public claims) — clues only; a clue does not show that accounts belong to the same person.</span>');
    for (const proof of profile.keybaseProofs) {
      const url = httpsUrl(proof.url);
      if (url) facts.push(`<span>Keybase lists a public proof for ${escHtml(proof.service)}: ${escHtml(proof.nametag)} <a href="${escHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">Public proof</a></span>`);
    }
  }
  for (const item of profile.mastodonFields || []) {
    const urls = item.urls.map(url => safeUrl(url)).filter(url => url !== '#')
      .map(url => `<a href="${escHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${escHtml(url)}</a>`).join(', ');
    facts.push(`<span>${escHtml(item.name)}: ${escHtml(item.value)}${urls ? ` (field URLs: ${urls})` : ''}${item.verifiedAt ? ` (source-reported field verification at ${escHtml(item.verifiedAt)}; not identity verification)` : ''}</span>`);
  }
  const linked = new Set(linkedAccounts.map(account => safeUrl(account.url)).filter(url => url !== '#'));
  if (linkedAccounts.length) {
    const linkedHtml = linkedAccounts.map(account => {
      const safe = safeUrl(account.url);
      return safe === '#' ? '' : `<a href="${escHtml(safe)}" target="_blank" rel="noopener noreferrer nofollow">${escHtml(account.site)} @${escHtml(account.username)}</a>`;
    }).filter(Boolean).join(', ');
    if (linkedHtml) facts.push(`<span>Profile links to usernames: ${linkedHtml}</span>`);
  }
  const linkHtml = links.map(link => safeUrl(link)).filter(link => link !== '#' && !linked.has(link))
    .map(link => `<a href="${escHtml(link)}" target="_blank" rel="noopener noreferrer nofollow">${escHtml(link)}</a>`);
  return `
    <div class="profile-meta${profile.picture ? ' has-avatar' : ''}" title="Read from the public profile page during this scan. Stored on this device only if pinned, for 90 days. A match is a lead, not proof of identity.">
      <div class="profile-text">
        ${options.includeNameBio === false ? '' : `${profile.name ? `<div class="profile-name">${escHtml(profile.name)}${extracted('name')}</div>` : ''}
        ${profile.bio ? `<div class="profile-bio">${escHtml(profile.bio)}${extracted('bio')}</div>` : ''}`}
        ${profile.picture ? extracted('picture') : ''}
        ${facts.length ? `<div class="profile-facts">${facts.join('')}</div>` : ''}
        ${linkHtml.length ? `<div class="profile-facts">${linkHtml.join('')}${extracted('links')}</div>` : ''}
        ${options.includeProvenance === false ? '' : profileProvenanceHtml(profile, enrichment, isCurrentCapture)}
      </div>
    </div>`;
}

function attachProfileAvatar(card, picture) {
  const block = card.querySelector('.profile-meta');
  if (!block) return;
  const img = document.createElement('img');
  img.className = 'profile-avatar';
  img.alt = '';
  img.width = 40;
  img.height = 40;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    img.remove();
    block.classList.remove('has-avatar');
    const notice = card.querySelector('.x-avatar-notice');
    if (notice) notice.hidden = false;
  }, { once: true });
  img.src = picture;
  block.prepend(img);
}

/* ── Card creation ───────────────────────────────────────────────────── */
function formerHandleCluesHtml(result) {
  if (result.status !== 'found' || !Array.isArray(result.clues)) return '';
  const clues = result.clues.flatMap(clue => {
    const p = clue?.payload;
    const firstSeen = p?.firstSeen || clue?.provenance?.validFrom;
    const superseded = p?.superseded || clue?.provenance?.validTo;
    if (clue?.kind !== 'former_username' || !p ||
        typeof p.formerHandle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(p.formerHandle)) return [];
    const dateRange = typeof firstSeen === 'string' && typeof superseded === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(firstSeen) &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(superseded) && firstSeen <= superseded
      ? ` (${escHtml(firstSeen.slice(0, 10))}–${escHtml(superseded.slice(0, 10))})` : '';
    return [`<span>Former handle: ${escHtml(p.formerHandle)}${dateRange}</span>`];
  });
  return clues.join('');
}

function stableIdRecheckHtml(result, pins) {
  const outcomes = recheckStableAccountIds(result, pins).filter(({ outcome }) => outcome === 'same-id' || outcome === 'different-id');
  if (!outcomes.length) return '';
  const labels = {
    'same-id': 'Same permanent account ID reported by the site (stable ID): the same platform account as this saved item (pin), not proof of the same person.',
    'different-id': '<strong>Warning: different permanent account ID reported by the site (stable ID).</strong> This could reflect handle recycling, transfer, or rename; it does not establish who controls either account.',
  };
  const rows = outcomes.map(({ outcome, pinIndex }) => {
    const pin = pinIndex === null ? null : pins[pinIndex];
    const label = pin ? `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}` : '';
    return `<li>${label ? `${escHtml(label)} — ` : ''}${labels[outcome]}</li>`;
  }).join('');
  const warnings = outcomes.filter(item => item.outcome === 'different-id').map(({ pinIndex }) => {
    const pin = pinIndex === null ? null : pins[pinIndex];
    const label = pin ? `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}` : '';
    return `<div class="reason-codes interpretation-warning">${label ? `${escHtml(label)} — ` : ''}${labels['different-id']}</div>`;
  }).join('');
  return `${warnings}<details class="stable-id-details">
    <summary>Permanent account ID comparison (stable ID) · clues, not proof of identity</summary>
    <div class="reason-codes">Checked against your saved case (local recheck).<ul>${rows}</ul></div>
  </details>`;
}

function stableIdRecheckParts(result, pins) {
  const html = stableIdRecheckHtml(result, pins);
  if (!html) return { warnings: '', content: '' };
  const warnings = (html.match(/<div class="reason-codes interpretation-warning">[\s\S]*?<\/div>/g) || []).join('');
  const details = html.match(/<details class="stable-id-details">\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/);
  return {
    warnings,
    content: details ? `<h4>${details[1]}</h4>${details[2]}` : '',
  };
}

function makeCard(r, animDelay = 0) {
  const card = document.createElement('div');
  card.className = `result-card ${r.status}`;
  card.dataset.site     = r.name;
  card.dataset.category = r.category;
  card.dataset.status   = r.status;
  card.dataset.lane     = isManualLane(r) ? 'manual' : 'automatic';
  card.style.animationDelay = `${animDelay}ms`;

  const urlAttr    = safeUrl(r.url || '');
  const urlDisplay = escHtml(r.url || '');
  const badgeHtml = (r.status === 'found' || r.status === 'deleted' || isManualLane(r))
    ? `<a href="${escHtml(urlAttr)}" target="_blank" rel="noopener noreferrer" class="site-url">${urlDisplay}</a>`
    : r.status === 'auth_required'
    ? `<span class="site-url auth-req-note">🔒 open manually to check</span>`
    : `<span class="site-url">${urlDisplay}</span>`;

  const statusCodeBadge = Number.isInteger(r.statusCode) && r.statusCode > 0
    ? `<span class="sc-badge" title="Response code">${r.statusCode}</span>` : '';
  const browserBadge = r.resolvedBy === 'browser'
    ? '<span class="sc-badge" title="Checked by loading the page in a browser" aria-label="Checked by loading the page in a browser">WEB</span>' : '';
  const verificationBadge = r.verificationLabel === 'not verified'
    ? '<span class="sc-badge sc-badge-wide" title="One search signal only; not independently verified">not verified</span>' : '';

  const view = r.status === 'found' ? profileView(r) : null;
  const profile = view?.profile || null;
  const enrichment = view?.enrichment || null;
  const isCurrentCapture = Object.prototype.hasOwnProperty.call(r, 'enrichment');
  const displayNameHtml = (!profile || !profile.name) && r.displayName
    ? `<div class="display-name">${escHtml(r.displayName)}</div>`
    : '';
  const profileHtml = profile
    ? profileBlockHtml(profile, r.profileProvenance || {}, enrichment, isCurrentCapture,
      { includeProvenance: false, hideFieldProvenance: true }) : '';
  const capturedMetadata = isManualLane(r) && r.attempted === true && r.captureMetadata
    ? [['Title', r.captureMetadata.title], ['Description', r.captureMetadata.description],
      ['Open Graph title', r.captureMetadata.ogTitle]]
      .filter(([, value]) => typeof value === 'string' && value.trim())
      .map(([label, value]) => `<div>${label}: ${escHtml(value)}</div>`).join('')
    : '';
  const capturedMetadataHtml = capturedMetadata
    ? `<div class="card-evidence-line">Returned page metadata (not identity confirmation):${capturedMetadata}</div>` : '';

  const formerHandles = formerHandleCluesHtml(r);
  const honestyFields = captureHonestyFields(r);
  const statusOnlyReasons = new Set([
    'site_expected_status', 'site_status_code_200', 'skip_body_check_enabled', 'adapter_head_expected_status',
  ]);
  const evidenceReasons = (Array.isArray(r.reasonCodes) ? r.reasonCodes : [])
    .filter(code => !statusOnlyReasons.has(code));
  const controlReasons = {
    control_not_found: 'The control username was not found',
    control_found: 'The control username also appeared found, so this result is unknown',
    control_inconclusive: 'The control check was inconclusive',
    control_unavailable: 'A control check was unavailable',
    cap_reached: 'The control check limit was reached',
  };
  const reason = controlReasons[r.controlProbe?.outcome] || humanizeReasons(evidenceReasons, r.status)[0] || '';
  const signal = r.evidenceStrengthBucket
    ? `${r.evidenceStrengthBucket} — ${signalDescription(r) || reason}`
    : (signalDescription(r) || reason);
  const control = controlReasons[r.controlProbe?.outcome];
  const evidenceLine = [signal, control && control !== signal ? control : ''].filter(Boolean)
    .map(line => `<div class="card-evidence-line">${escHtml(line)}</div>`).join('');
  const candidatesHtml = Array.isArray(r.candidates) && r.candidates.length
    ? `<div class="profile-facts">Exact-name candidates: ${r.candidates.map(c =>
      `<a href="${escHtml(safeUrl(c.url))}" target="_blank" rel="noopener noreferrer">${escHtml(c.url.replace('https://', ''))}</a>`).join(' ')}</div>`
    : '';
  const formerHandlesHtml = formerHandles ? `<div class="profile-facts">${formerHandles}</div>` : '';
  const manualDetails = isManualLane(r) ? `<div class="card-evidence-line">
    Manual source · Attempted: ${r.attempted === true ? 'yes' : r.attempted === false ? 'no' : 'unknown'} ·
    Attempted at: ${escHtml(r.attemptedAt || 'n/a')} ·
    HTTP status: ${Number.isInteger(r.statusCode) && r.statusCode > 0 ? r.statusCode : 'n/a'} ·
    Final URL: ${r.finalUrl ? escHtml(r.finalUrl) : 'n/a'} ·
    Outcome: ${escHtml(r.outcome || r.status || 'unknown')} ·
    Reason: ${escHtml(r.reason || humanizeReasons(r.reasonCodes || [], r.status).join(', ') || 'n/a')}
  </div>` : '';
  const calibrationHtml = r.calibration?.sentence
    ? `<div class="card-evidence-line">${escHtml(r.calibration.sentence)}</div>` : '';
  let responseJson = '{}';
  try {
    const shown = { ...r, ...honestyFields };
    if (honestyFields.archiveTrace && !honestyFields.captureEmptyReason) delete shown.captureEmptyReason;
    const ancestors = [];
    responseJson = JSON.stringify(shown, function (key, value) {
      if ((/confidence/i.test(key) && typeof value === 'number') || key === 'confidenceKind') return undefined;
      if (value && typeof value === 'object') {
        while (ancestors.length && ancestors[ancestors.length - 1] !== this) ancestors.pop();
        if (ancestors.includes(value)) return '[Circular]';
        ancestors.push(value);
      }
      return value;
    }, 2) || '{}';
  } catch (_) {}
  const responseJsonHtml = `<details class="result-details"><summary>Response JSON</summary><pre><code>${escHtml(responseJson)}</code></pre></details>`;

  // auth_required: show a direct link so user can check manually
  const manualLink = r.status === 'auth_required'
    ? `<a href="${escHtml(urlAttr)}" target="_blank" rel="noopener noreferrer" class="site-url" style="margin-top:2px;font-size:0.72rem;">↗ open ${escHtml(r.name)}</a>`
    : '';

  const pinKey = pinIdentityKey(r);
  const isPinned = pinnedItems.some(p => pinIdentityKey(p) === pinKey || samePinIdentity(p, r));
  card.innerHTML = `
    <div class="card-top">
      ${cardHeadingHtml(r)}
      <div class="card-top-right">${statusCodeBadge}${browserBadge}${verificationBadge}${categoryBadgeHtml(r.category)}<button class="pin-btn${isPinned ? ' pinned' : ''}" data-pin-key="${escHtml(pinKey)}" title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">📌</button><button class="report-btn" data-report-site="${escHtml(r.name)}" title="Report" aria-label="Report">⚑</button></div>
    </div>
    ${displayNameHtml}
    ${profileHtml}
    ${captureHonestyHtml(r)}
    ${r.name === 'X (Twitter)' && r.status === 'found'
      ? `<div class="card-evidence-line x-avatar-notice"${profile?.picture ? ' hidden' : ''}>X avatar unavailable.</div>` : ''}
    ${capturedMetadataHtml}
    ${formerHandlesHtml}
    ${evidenceLine}
    ${candidatesHtml}
    ${manualDetails}
    ${calibrationHtml}
    ${badgeHtml}
    ${manualLink}
    ${responseJsonHtml}
  `;

  if (profile && profile.picture) attachProfileAvatar(card, profile.picture);

  // Store profile URL for archive.org fallback
  card.dataset.profileUrl = r.url || '';

  // The server now resolves every site itself (direct request, WMN dual-
  // signal check, stealth-browser fallback, and Wayback Machine fallback
  // are all done server-side). The only thing that genuinely can't be
  // done server-side is an auth-gated check that needs the *user's own*
  // login cookies — that's the one client-side tier kept below.
  if (r.auth && r.status === 'auth_required') {
    _cvQueue.push({ type: 'auth', card, checkUrl: r.url || r.checkUrl });
  }

  return card;
}

function makeIntelCard(r, animDelay = 0) {
  const card = document.createElement('div');
  card.className = `result-card email-card ${r.status === 'link' ? 'link' : r.status}`;
  card.dataset.site = r.name;
  card.dataset.category = r.category || 'intel';
  card.dataset.status = r.status;
  card.style.animationDelay = `${animDelay}ms`;

  const urlAttr = safeUrl(r.url || '');
  const summaryHtml = r.summary ? `<div class="display-name">${escHtml(r.summary)}</div>` : '';
  const detailHtml = r.detail ? `<div class="reason-codes">${escHtml(r.detail)}</div>` : '';
  const linkLabel = r.status === 'link'
    ? 'Open link to check by hand (pivot) ↗'
    : (r.status === 'found' ? 'Open source ↗' : escHtml(r.url || ''));
  const linkHtml = urlAttr !== '#'
    ? `<a href="${escHtml(urlAttr)}" target="_blank" rel="noopener noreferrer" class="site-url">${linkLabel}</a>`
    : '';

  card.innerHTML = `
    <div class="card-top">
      ${cardHeadingHtml(r)}
      <div class="card-top-right">${categoryBadgeHtml(r.category || 'intel')}</div>
    </div>
    ${summaryHtml}
    ${detailHtml}
    ${linkHtml}
  `;
  return card;
}

/* ── Client-side verification ─────────────────────────────────────────
 *  The server resolves every site itself now (direct request, WMN dual-
 *  signal check, stealth-browser fallback, Wayback Machine fallback are
 *  all done server-side — see /api/check in server.js). The 'cors' and
 *  'proxy' (CF Worker edge) tiers that used to run in the browser were
 *  removed as redundant now that the server handles those sites the same
 *  way as everything else.
 *  The ONE tier still run here is 'auth' — a no-cors, credentials:include
 *  redirect-detect for auth-gated sites, which only works with the
 *  *user's own* browser session/cookies and can never be replicated
 *  server-side.
 * ─────────────────────────────────────────────────────────────────── */

const _cvQueue = [];

function _applyVerdict(card, verdict, label) {
  const prevStatus = card.dataset.status;
  const removals = [prevStatus, 'cv-verifying', 'auth_required', 'unknown', 'blocked'];
  card.classList.remove(...removals);
  card.classList.add(verdict);
  card.dataset.status = verdict;
  const statusEl = card.querySelector('.status-badge');
  if (statusEl) {
    statusEl.className = `status-badge ${verdict}`;
    statusEl.textContent = label || (STATUS_LABEL[verdict] || verdict.toUpperCase());
    statusEl.setAttribute('aria-label', statusEl.textContent);
    statusEl.title = statusEl.textContent;
  }
  const idx = Number(card.dataset.resultIndex);
  if (Number.isInteger(idx) && results[idx]) results[idx].status = verdict;
  applyFilters();
}

async function _clientVerifyOne(job) {
  const { card, checkUrl } = job;
  if (!card || !card.isConnected) return;

  card.classList.add('cv-verifying');
  const statusEl = card.querySelector('.status-badge');
  const prevText = statusEl ? statusEl.textContent : '';
  if (statusEl) {
    statusEl.textContent = '…';
    statusEl.setAttribute('aria-label', 'Verifying');
    statusEl.title = 'Verifying';
  }

  try {
    // No-cors redirect detection — sends user's browser cookies to the site.
    // opaque = page loaded without redirect → profile probably exists.
    // opaqueredirect = redirected (to login or 404) → inconclusive.
    const resp = await fetch(checkUrl, {
      mode: 'no-cors',
      redirect: 'manual',
      credentials: 'include',
      signal: AbortSignal.timeout(8000),
    });
    if (resp.type === 'opaque') {
      // Direct (non-redirected) response — likely the profile loaded
      _applyVerdict(card, 'found', 'FOUND (browser)');
      updateStats();
    } else {
      // Redirected or error → keep auth_required
      card.classList.remove('cv-verifying');
      if (statusEl) {
        statusEl.textContent = prevText;
        statusEl.setAttribute('aria-label', prevText);
        statusEl.title = prevText;
      }
    }
  } catch (_) {
    card.classList.remove('cv-verifying');
    if (statusEl) {
      statusEl.textContent = prevText;
      statusEl.setAttribute('aria-label', prevText);
      statusEl.title = prevText;
    }
  }
}

// Kick off all queued auth-tier verify jobs after the scan ends. These all
// hit different origins (one per site), so a wide batch is safe.
async function runClientVerifyQueue() {
  const jobs = _cvQueue.slice();
  _cvQueue.length = 0;
  for (let i = 0; i < jobs.length; i += 8) {
    await Promise.all(jobs.slice(i, i + 8).map(_clientVerifyOne));
  }
}

/* ── Archive.org CDX fallback ────────────────────────────────────────────
 * This used to run client-side against any 'unknown'/'blocked' card after
 * the other tiers finished. It's now done server-side (see
 * probeArchiveOrgFallback() in server.js) as part of the single /api/check
 * result for each site, so there's nothing left to do here.
 * ─────────────────────────────────────────────────────────────────────── */

/* ── Found-first insertion ───────────────────────────────────────────── */
function insertCardSorted(card) {
  const category = (card.dataset.category || 'misc').toLowerCase();
  const section = resultsGrid.querySelector(`[data-category-section="${CSS.escape(category)}"]`);
  if (section) {
    section.appendChild(card);
  } else {
    resultsGrid.appendChild(card);
  }
}

/* ── Manual check item ───────────────────────────────────────────────── */
function makeManualItem(r) {
  const a = document.createElement('a');
  a.className = 'manual-link-item';
  a.href = safeUrl(r.url || '');
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.innerHTML = `
    <span class="mli-name">${escHtml(r.name)}</span>
    <span class="mli-cat">${escHtml(r.category)}</span>
    <span class="mli-arrow">↗</span>
  `;
  return a;
}

/* ── Filter application ──────────────────────────────────────────────── */
function statusBucket(status) {
  if (status === 'timeout') return 'error';
  return ['found', 'blocked', 'not_found', 'error', 'skipped', 'unknown', 'manual', 'auth_required'].includes(status)
    ? status : 'other';
}

function statusFilterMatch(cardStatus, lane = 'automatic') {
  if (activeStatusFilter) {
    return activeStatusFilter === 'manual' ? lane === 'manual'
      : lane !== 'manual' && statusBucket(cardStatus) === activeStatusFilter;
  }
  return !foundOnly || cardStatus === 'found';
}

function applyFilters() {
  const cards = resultsGrid.querySelectorAll('.result-card');
  cards.forEach(card => {
    if (card.classList.contains('name-card')) return; // name cards always visible
    const catMatch = activeFilter === 'all' || card.dataset.category === activeFilter;
    const stMatch  = statusFilterMatch(card.dataset.status, card.dataset.lane);
    card.hidden = !(catMatch && stMatch);
    card.classList.toggle('hidden', card.hidden);
  });
}

/* ── Stats ───────────────────────────────────────────────────────────── */
function updateStats(done, total) {
  // Deleted, link and future statuses remain distinct from unknown in "other statuses".
  const counts = { found: 0, blocked: 0, not_found: 0, error: 0, skipped: 0, unknown: 0, manual: 0, auth_required: 0, other: 0 };
  for (const result of results) counts[isManualLane(result) ? 'manual' : statusBucket(result.status)]++;

  if (done  !== undefined) statChecked.textContent = done;
  if (total !== undefined) { scanPlannedTotal = Number(total) || 0; statTotal.textContent = total; }
  statFound.textContent    = counts.found;
  statBlocked.textContent  = counts.blocked;
  statNotFound.textContent = counts.not_found;
  statSkipped.textContent  = counts.skipped;
  statError.textContent    = counts.error;
  statUnknown.textContent  = counts.unknown;
  statManual.textContent   = counts.manual;
  statAutomatic.textContent = results.length - counts.manual;
  statAuthRequired.textContent = counts.auth_required;
  statOther.textContent    = counts.other;
  for (const [element, count] of [[statError, counts.error], [statSkipped, counts.skipped],
    [statAuthRequired, counts.auth_required], [statOther, counts.other]]) {
    const pill = element.parentElement;
    if (pill) {
      pill.hidden = count === 0;
      if (pill.hidden && activeStatusFilter === pill.dataset.statusFilter) {
        activeStatusFilter = null;
        pill.classList.remove('active');
        applyFilters();
      }
    }
  }
  const manualCountSummary = document.getElementById('manualCountSummary');
  if (manualCountSummary) {
    manualCountSummary.hidden = counts.manual === 0 && !plannedManualTotal;
    manualCountSummary.textContent = compactManualSummary(results, plannedManualTotal);
  }
  if (done !== undefined && total !== undefined) {
    progressBarFill.style.width = total ? `${(done / total) * 100}%` : '0%';
  }
}

/* ── Main scan ───────────────────────────────────────────────────────── */
function resetScanState() {
  results = [];
  manualResults = [];
  scanTotal = 0;
  scanPlannedTotal = 0;
  scanManualPlanned = null;
  plannedManualTotal = null;
  caseEvents = [];
  foundInsertIdx = 0;
  manualOpen = false;
  resultsGrid.innerHTML = '';
  if (caseTimeline) caseTimeline.innerHTML = '';
  if (evidencePanel) evidencePanel.textContent = 'Select a result card to inspect evidence.';
  manualLinksList.innerHTML = '';
  manualCheckPanel.style.display = 'none';
  manualCheckBody.classList.remove('open');
  manualChevron.classList.remove('open');
  progressBarFill.style.width = '0%';
  progressBarFill.parentElement.classList.add('scanning');
  // Restore cancel button
  setScanAction(false);
  // Clear status filter
  activeStatusFilter = null;
  document.querySelectorAll('.stat-pill.active').forEach(el => el.classList.remove('active'));
}

/* ── Main scan — streams live results from the server via SSE ────────
 * The server (/api/check) does ALL of the work: direct request, WMN
 * dual-signal classification, stealth-browser fallback, and Wayback
 * Machine fallback. Each site is sent to the client the instant the
 * server finishes checking it, with a real running `done`/`total`
 * count — that's what drives an accurate progress bar (as opposed to
 * the old approach of building every card up-front and only then
 * kicking off async verification). */
function scanResultFromMessage(msg) {
  const found = msg.status === 'found';
  const view = found ? profileView(msg) : null;
  return {
    name        : msg.name,
    category    : msg.category || 'misc',
    url         : msg.url || '',
    sourceId    : msg.sourceId || null,
    auth        : !!msg.auth,
    status      : msg.status || 'unknown',
    statusCode  : msg.statusCode ?? null,
    lane        : msg.lane || null,
    attempted   : typeof msg.attempted === 'boolean' ? msg.attempted : null,
    attemptedAt : msg.attemptedAt || null,
    finalUrl    : msg.finalUrl || null,
    outcome     : msg.outcome || null,
    reason      : msg.reason || null,
    ...(typeof msg.marker === 'string' ? { marker: msg.marker } : {}),
    ...(typeof msg.identityMarker === 'string' ? { identityMarker: msg.identityMarker } : {}),
    ...(typeof msg.sourceNeedsFix === 'boolean' ? { sourceNeedsFix: msg.sourceNeedsFix } : {}),
    reasonCodes : Array.isArray(msg.reasonCodes) ? msg.reasonCodes : [],
    candidates  : Array.isArray(msg.candidates) ? msg.candidates : [],
    formatReason: msg.formatReason || null,
    detectionMethod: msg.detectionMethod || null,
    ...(typeof msg.confidence === 'number' ? { confidence: msg.confidence,
      confidenceKind: 'uncalibrated_evidence_strength_bucket' } : {}),
    ...(msg.evidenceStrengthBucket ? { evidenceStrengthBucket: msg.evidenceStrengthBucket,
      evidenceStrengthReason: msg.evidenceStrengthReason || '', calibrationState: msg.calibrationState || 'uncalibrated' } : {}),
    ...(typeof msg.evidenceSignal === 'string' ? { evidenceSignal: msg.evidenceSignal } : {}),
    ...(msg.calibration ? { calibration: msg.calibration } : {}),
    evidence    : msg.evidence || null,
    provenance  : msg.provenance || null,
    ...(msg.controlProbe ? { controlProbe: msg.controlProbe } : {}),
    displayName : msg.displayName || null,
    profile     : found ? (view?.profile || normaliseProfile(msg.profile)) : null,
    profileProvenance: found ? msg.profileProvenance || null : null,
    captureMetadata: found ? msg.captureMetadata || null
      : isManualLane(msg) && msg.attempted === true && msg.captureMetadata
        ? exportMetadata(msg.captureMetadata) : null,
    enrichment  : found ? (view?.enrichment || msg.enrichment || null) : null,
    clues       : Array.isArray(msg.clues) ? msg.clues : [],
    captureId   : msg.captureId || null,
    resolvedBy  : msg.resolvedBy || null,
    engineMode  : msg.engineMode || null,
    ...captureHonestyFields(msg),
    archiveClues: msg.archiveClues,
    traceClues: msg.traceClues,
    verificationLabel: msg.verificationLabel || null,
  };
}

function startScan(username, cfToken) {
  if (scanActive) return;
  if (typeof notifyRecursiveScanStarted === 'function') notifyRecursiveScanStarted();
  scanActive = true;
  document.body.classList.add('scan-running');
  setResearchOpen(true);

  if (!bulkScan || bulkScan.index === 0) resetScanState();
  scanTotal = 0;
  scanManualPlanned = null;
  if (bulkScan) {
    bulkScan.startIndex = results.length;
    const heading = document.createElement('h3');
    heading.className = 'bulk-result-heading';
    heading.textContent = `@${username}`;
    bulkScan.currentHeading = heading;
    resultsGrid.appendChild(heading);
  }
  renderQuickChecks([]);
  dorkSearchGeneration++;
  dorkResultsCache.clear();
  dorkResults = [];
  dorkProvider = '';
  renderDorkResults();

  currentUsername.textContent = username;
  updateDorkPanel(username);
  renderPivotSources();
  pushCaseEvent(`Username investigation started for ${username}`, 'start');
  scanProgressSec.style.display = 'block';
  resultsSec.style.display = 'block';
  scanBtn.disabled = true;
  scanBtn.textContent = 'SCANNING…';
  searchError.style.display = 'none';
  filterCategories.style.display = '';
  if (!bulkScan || bulkScan.index === 0) resultsSec.scrollIntoView({ behavior: 'smooth', block: 'start' });

  if (!bulkScan || bulkScan.index === 0) updateStats(0, 0);
  progressStatus.innerHTML = `Scanning <strong>${escHtml(username)}</strong>…`;

  if (evtSource) { evtSource.close(); evtSource = null; }
  const tokenParam = cfToken ? `&cf-token=${encodeURIComponent(cfToken)}` : '';
  const engineParam = includeEngineSourcesToggle.checked ? '&include-engines=1' : '';
  evtSource = new EventSource(`/api/check?username=${encodeURIComponent(username)}${tokenParam}${engineParam}`);

  evtSource.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (msg.type === 'start' && Number.isInteger(msg.sourceCounts?.manual) && msg.sourceCounts.manual >= 0) {
      scanManualPlanned = msg.sourceCounts.manual;
      plannedManualTotal = bulkScan
        ? bulkScan.batches.reduce((sum, batch) => sum + (batch.manualPlanned ?? 0), 0)
          + scanManualPlanned * (bulkScan.usernames.length - bulkScan.index)
        : scanManualPlanned;
    }
    if (Number.isFinite(Number(msg.total)) && Number(msg.total) > 0) {
      scanTotal = Number(msg.total);
      if (bulkScan) {
        const done = bulkScan.batches.reduce((sum, batch) => sum + batch.done, 0);
        const total = bulkScan.batches.reduce((sum, batch) => sum + batch.total, 0)
          + scanTotal * (bulkScan.usernames.length - bulkScan.index);
        if (msg.type !== 'result') updateStats(done + (Number(msg.done) || 0), total);
      } else if (msg.type !== 'result') updateStats(Number(msg.done) || 0, scanTotal);
    }

    // Rate-limit or Turnstile failure from server
    if (msg.type === 'error') {
      if (evtSource) { evtSource.close(); evtSource = null; }
      scanActive = false;
      document.body.classList.remove('scan-running');
      scanBtn.disabled = false;
      scanBtn.textContent = 'SCAN';
      progressBarFill.parentElement.classList.remove('scanning');
      setScanAction(false);
      scanProgressSec.style.display = 'none';
      resultsSec.style.display = 'none';
      searchError.textContent = msg.error || 'Scan failed. Please try again.';
      searchError.style.display = 'block';
      if (bulkScan) {
        retainPartialBulkBatch();
        if (bulkScan.batches.length) {
          if (resultsSec) resultsSec.style.display = 'block';
          finishBulkSearch();
          if (bulkScanStatus) bulkScanStatus.textContent += ` Later scan stopped at @${username}: ${msg.error || 'scan failed'}`;
        } else {
          bulkScan = null;
          if (bulkScanStatus) bulkScanStatus.textContent = `Bulk search stopped at @${username}: ${msg.error || 'scan failed'}`;
        }
      }
      if (window.turnstile && _ts.scan.widgetId !== null) {
        try { window.turnstile.reset(_ts.scan.widgetId); } catch (_) {}
      }
      return;
    }

    if (msg.type === 'queued') {
      progressStatus.textContent = `Waiting for a free scan slot — position ${Number(msg.position) || 1}…`;
      return;
    }

    if (msg.type === 'phase' && msg.phase === 'engine') {
      progressStatus.innerHTML = `Standard sources complete. Checking optional engine sources for <strong>${escHtml(username)}</strong>…`;
      return;
    }

    if (msg.type === 'start') {
      progressStatus.innerHTML = `Scanning <strong>${escHtml(username)}</strong>…`;
      return;
    }

    if (msg.type === 'result') {
      const result = scanResultFromMessage(msg);
      results.push(result);
      const card = makeCard(result, 0);
      card.dataset.resultIndex = String(results.length - 1);
      if (bulkScan) card.dataset.scanUsername = username;
      resultsGrid.appendChild(card);
      if (bulkScan) {
        const done = bulkScan.batches.reduce((sum, batch) => sum + batch.done, 0);
        const total = bulkScan.batches.reduce((sum, batch) => sum + batch.total, 0)
          + scanTotal * (bulkScan.usernames.length - bulkScan.index);
        updateStats(done + (Number(msg.done) || 0), total);
      } else updateStats(msg.done, msg.total);
      applyFilters();
      return;
    }

    if (msg.type === 'done') {
      finishScan(username, msg.done ?? results.length, msg.total ?? results.length);
    }
  };

  evtSource.onerror = () => {
    if (!scanActive) return; // already finished/cancelled — ignore trailing error after close()
    if (evtSource) { evtSource.close(); evtSource = null; }
    const received = bulkScan ? results.length - bulkScan.startIndex : results.length;
    finishScan(username, received, scanTotal || received, { partial: true });
  };
}


/* ── Email / Phone / Domain scans (not available in static mode) ──────── */
async function startEmailScan(email) {
  scanActive = false;
  if (pivotEmailBtn) {
    pivotEmailBtn.disabled = true;
    pivotEmailBtn.textContent = 'OPENING…';
  }
  await runPivotQuery('email', email);
  if (pivotEmailBtn) {
    pivotEmailBtn.disabled = false;
    pivotEmailBtn.textContent = 'Run email check by hand (pivot)';
  }
}
async function startPhoneScan(phone) {
  scanActive = false;
  if (pivotPhoneBtn) {
    pivotPhoneBtn.disabled = true;
    pivotPhoneBtn.textContent = 'OPENING…';
  }
  await runPivotQuery('phone', phone);
  if (pivotPhoneBtn) {
    pivotPhoneBtn.disabled = false;
    pivotPhoneBtn.textContent = 'Run phone check by hand (pivot)';
  }
}
function startDomainScan(_domain) {
  scanActive = false;
  if (domainScanBtn) { domainScanBtn.disabled = false; domainScanBtn.textContent = 'SCAN'; }
}

function finishScan(username, done, total, { partial = false } = {}) {
  const recursiveGeneration = typeof recursiveBaseScanGeneration === 'number'
    ? recursiveBaseScanGeneration : null;
  if (evtSource) { evtSource.close(); evtSource = null; }
  const moreBulk = bulkScan && !partial && bulkScan.index < bulkScan.usernames.length - 1;
  if (!moreBulk) progressBarFill.parentElement.classList.remove('scanning');
  if (!bulkScan) progressBarFill.style.width = partial
    ? `${total ? Math.min(99, Math.max(0, done / total * 100)) : 0}%`
    : '100%';

  const found = (bulkScan ? results.slice(bulkScan.startIndex) : results).filter(r => !isManualLane(r) && r.status === 'found').length;
  if (bulkScan && bulkScan.currentHeading) {
    const batch = results.slice(bulkScan.startIndex);
    const summary = document.createElement('p');
    summary.className = 'bulk-result-summary';
    summary.textContent = `${automaticSummary(batch, scanManualPlanned === null ? null : Math.max(0, total - scanManualPlanned))} · ${manualSummary(batch, scanManualPlanned)}`;
    bulkScan.currentHeading.after(summary);
  }
  if (partial) {
    const received = total ? `${done} of ${total} sources` : `${done} sources`;
    progressStatus.textContent = `Scan interrupted — partial results for ${username} (${received} received).`;
    pushCaseEvent(`Username investigation interrupted: ${found} found; ${received} received`, 'partial');
  } else if (moreBulk) {
    progressStatus.innerHTML = `Scanning <strong>${escHtml(username)}</strong>…`;
  } else {
    progressStatus.innerHTML = `Scan complete — <strong>${escHtml(username)}</strong>`;
    const batch = bulkScan ? results.slice(bulkScan.startIndex) : results;
    pushCaseEvent(`Username investigation complete: ${automaticSummary(batch, scanManualPlanned === null ? null : Math.max(0, total - scanManualPlanned))}; ${manualSummary(batch, scanManualPlanned)}`, 'done');
  }
  if (!moreBulk) setScanAction(true);
  renderPivotSources();
  resetScanControls();
  if (moreBulk) {
    scanBtn.disabled = true;
    scanBtn.textContent = 'SCANNING…';
  }

  /* The only client-side verification tier left is 'auth' (auth-gated
   * sites, checked with the user's own browser cookies) — everything
   * else was resolved server-side already. */
  const authCount = _cvQueue.length;
  if (authCount) {
    progressStatus.innerHTML += ` &mdash; <span id="cvStatus">verifying ${authCount} auth-gated source${authCount !== 1 ? 's' : ''}…</span>`;
  }

  const runCV = _cvQueue.length > 0 ? runClientVerifyQueue() : Promise.resolve();
  runCV.then(async () => {
    const cvEl = document.getElementById('cvStatus');
    if (cvEl) cvEl.remove();
    if (typeof bulkScan !== 'undefined' && bulkScan && bulkScan.usernames[bulkScan.index] === username) {
      bulkScan.batches.push({
        username,
        results: results.slice(bulkScan.startIndex),
        done: Number(done) || 0,
        total: Number(total) || 0,
        manualPlanned: scanManualPlanned,
      });
      bulkScan.startIndex = undefined;
      bulkScan.index++;
      if (!partial && bulkScan.index < bulkScan.usernames.length) {
        const nextUsername = bulkScan.usernames[bulkScan.index];
        if (bulkScanStatus) bulkScanStatus.textContent = `Searching ${bulkScan.index + 1} of ${bulkScan.usernames.length}: @${nextUsername}`;
        const token = await acquireTurnstileToken('scan', 'turnstileContainer');
        if (bulkScan && bulkScan.usernames[bulkScan.index] === nextUsername) {
          if (_ts.scan.loadFailed) {
            finishBulkSearch();
            if (bulkScanStatus) bulkScanStatus.textContent += ` Later scan stopped at @${nextUsername}.`;
          } else startScan(nextUsername, token);
        }
        return;
      }
      finishBulkSearch();
      if (partial && bulkScanStatus) bulkScanStatus.textContent += ' Remaining usernames were not searched.';
      return;
    }
    populateManualPanel();
    updateStats();
    if (!partial && recursiveGeneration !== null && typeof notifyRecursiveScanComplete === 'function') {
      notifyRecursiveScanComplete(username, recursiveGeneration);
    }
  });
}

/* Add sites still 'unknown' after all verification to the manual check panel */
function populateManualPanel(batches = null) {
  if (batches) {
    manualResults = [];
    manualLinksList.replaceChildren();
    const sources = new Map();
    for (const batch of batches) {
      for (const result of batch.results.filter(r => r.status === 'unknown' || isManualLane(r))) {
        if (!sources.has(result.name)) sources.set(result.name, []);
        sources.get(result.name).push({ username: batch.username, result });
      }
    }
    for (const entries of sources.values()) {
      const item = document.createElement('div');
      item.className = 'manual-link-item manual-bulk-item';
      const label = document.createElement('span');
      label.className = 'mli-name';
      label.textContent = entries[0].result.name;
      item.appendChild(label);
      const links = document.createElement('span');
      links.className = 'manual-usernames';
      for (const { username, result } of entries) {
        const link = document.createElement('a');
        link.href = safeUrl(result.url || '');
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = username;
        links.appendChild(link);
      }
      item.appendChild(links);
      manualLinksList.appendChild(item);
      manualResults.push(entries[0].result);
    }
    manualCheckCount.textContent = manualResults.length;
    manualCheckPanel.style.display = manualResults.length ? 'block' : 'none';
    return;
  }
  /* Only add cards still truly 'unknown' (unresolvable) — 'blocked' stays in the grid */
  const unknownCards = [...resultsGrid.querySelectorAll('.result-card.unknown, .result-card[data-lane="manual"]')]
    .filter(c => !manualResults.some(m => m.name === c.dataset.site));
  unknownCards.forEach(card => {
    const r = results.find(res => res.name === card.dataset.site);
    if (r) {
      manualResults.push(r);
      manualLinksList.appendChild(makeManualItem(r));
    }
  });
  if (manualResults.length) {
    manualCheckCount.textContent = manualResults.length;
    manualCheckPanel.style.display = 'block';
  }
}

function finishEmailScan(email, done, total) {
  if (evtSource) { evtSource.close(); evtSource = null; }
  progressBarFill.parentElement.classList.remove('scanning');
  progressBarFill.style.width = '100%';

  progressStatus.innerHTML = `Email investigation ready — <strong>${escHtml(email)}</strong>`;
  pushCaseEvent(`Email investigation complete: ${total} sources processed`, 'done');
  setScanAction(true);

  resetEmailScanControls();
}

function finishPhoneScan(phone, done, total) {
  if (evtSource) { evtSource.close(); evtSource = null; }
  progressBarFill.parentElement.classList.remove('scanning');
  progressBarFill.style.width = '100%';

  progressStatus.innerHTML = `Phone investigation ready — <strong>${escHtml(phone)}</strong>`;
  pushCaseEvent(`Phone investigation complete: ${total} sources processed`, 'done');
  setScanAction(true);

  resetPhoneScanControls();
}

function finishDomainScan(domain, done, total) {
  if (evtSource) { evtSource.close(); evtSource = null; }
  progressBarFill.parentElement.classList.remove('scanning');
  progressBarFill.style.width = '100%';

  progressStatus.innerHTML = `Domain investigation ready — <strong>${escHtml(domain)}</strong>`;
  pushCaseEvent(`Domain investigation complete: ${total} sources processed`, 'done');
  setScanAction(true);

  resetDomainScanControls();
}

function cancelScan() {
  if (bulkScan) {
    retainPartialBulkBatch();
    if (bulkScan.batches.length) {
      finishBulkSearch();
      if (bulkScanStatus) bulkScanStatus.textContent += ' Remaining usernames were not searched.';
    }
    else {
      bulkScan = null;
      if (bulkScanStatus) bulkScanStatus.textContent = 'Bulk search stopped.';
    }
  }
  if (evtSource) { evtSource.close(); evtSource = null; }
  progressBarFill.parentElement.classList.remove('scanning');
  progressStatus.textContent = 'Scan cancelled.';
  pushCaseEvent('Investigation cancelled by user', 'warn');
  setScanAction(true);
  if (currentMode === 'email') resetEmailScanControls();
  else if (currentMode === 'phone') resetPhoneScanControls();
  else if (currentMode === 'domain') resetDomainScanControls();
  else resetScanControls();
}

function resetScanControls() {
  scanActive = false;
  document.body.classList.remove('scan-running');
  scanBtn.disabled = false;
  scanBtn.textContent = 'SCAN';
}

function resetEmailScanControls() {
  scanActive = false;
  emailScanBtn.disabled = false;
  emailScanBtn.textContent = 'SCAN';
}

function resetPhoneScanControls() {
  scanActive = false;
  if (phoneScanBtn) {
    phoneScanBtn.disabled = false;
    phoneScanBtn.textContent = 'SCAN';
  }
}

function resetDomainScanControls() {
  scanActive = false;
  if (domainScanBtn) {
    domainScanBtn.disabled = false;
    domainScanBtn.textContent = 'SCAN';
  }
}

/* ── Export helpers ──────────────────────────────────────────────────── */
function csvCell(value, maxLength = 1000) {
  let text = String(value ?? '');
  text = stripControls(text, maxLength).replace(/^[\s\uFEFF]+/, '');
  // Profile fields come from third-party pages; neutralise spreadsheet formulas.
  if (/^[=+\-@]/.test(text) || /^[|%]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsvRows(subset) {
  const includeCaptureHonesty = typeof captureHonestyFields === 'function' &&
    subset.some(r => captureHonestyFields(r).archiveTrace);
  const header = 'Name,Category,Status,Status evidence,Evidence strength,Reasons,URL,Profile name,Bio,Picture,Location,Joined,Followers,Links,Format rule,Method,Following,Posts,Verified,Last active,Public email,Linked accounts,Evidence hash,Classifier version,Catalogue hash,Checked at,Enrichment fetched,Field provenance,Last posted,Trust level,Badge count,Groups,Pronouns,Timezone,Title,Profile views,Time read,Admin,Moderator,Twitter username,GitHub username,Mastodon profile fields,Evidence strength reason,Calibration (nightly controls),Signal,Lane,Attempted,Attempted at,HTTP status,Final URL,Outcome,Attempt reason,Returned page title,Returned page description,Returned page OG title' +
    (includeCaptureHonesty ? ',Capture empty reason code,Capture empty reason message,Archive traces (JSON)' : '');
  const rows = subset.map(r => {
    const honestyFields = includeCaptureHonesty ? captureHonestyFields(r) : null;
    const archiveTrace = honestyFields?.archiveTrace;
    const view = r.status === 'found' ? profileView(r) : null;
    const profile = view?.profile || null;
    const p = profile || {};
    const e = r.evidence || {};
    const provenance = r.provenance || {};
    const enrichment = view?.enrichment || null;
    const fetchedAt = enrichment && validEnrichmentDate(enrichment.observedAt || enrichment.fetchedAt);
    const fieldProvenance = enrichment
      ? Object.entries(enrichment.fields).map(([field, entry]) =>
        `${field}:${enrichmentStateLabel(entry.provenance.epistemicState)}:${entry.provenance.schema}@${entry.provenance.source.host}:${entry.provenance.observedAt || entry.provenance.fetchedAt || ''}` +
          (entry.provenance.tier === 'follow_up' ? ':tier=follow_up' : '') +
          (entry.provenance.identityVerification ? ':identity=' + entry.provenance.identityVerification : '') +
          (entry.provenance.visibilityVerification ? ':visibility=' + entry.provenance.visibilityVerification : '') +
          (entry.provenance.fetchedUrl ? ':url=' + entry.provenance.fetchedUrl : '')).join('|')
      : '';
    return [r.name, r.category, r.status,
     typeof r.confidence === 'number' || r.evidenceStrengthBucket ? statusEvidenceStrength(r) : '',
     r.evidenceStrengthBucket || '',
     Array.isArray(r.reasonCodes) ? r.reasonCodes.join('|') : '',
     (safeCaseUrl(r.url) === '#' ? '' : safeCaseUrl(r.url)),
     p.name || '', p.bio || '', (safeCaseUrl(p.picture) === '#' ? '' : safeCaseUrl(p.picture)), p.location || '', p.joined || '',
     p.followers ?? '', Array.isArray(p.links) ? p.links.map(v => safeCaseUrl(v)).filter(v => v !== '#').join(' ') : '',
     r.formatReason || '', r.detectionMethod || '',
     p.following ?? '', p.posts ?? '', p.verified ? 'yes' : '', p.lastActive || '', p.contactEmail || '',
     Array.isArray(p.linkedAccounts) ? p.linkedAccounts.map(a => `${a.site}:${a.username}:${safeCaseUrl(a.url) === '#' ? '' : safeCaseUrl(a.url)}`).join(' ') : '',
     provenance.evidenceHash || e.evidenceHash || '', provenance.classifierVersion || e.classifierVersion || '',
     provenance.catalogueHash || e.catalogueHash || '', e.checkedAt || provenance.observedAt || '',
     fetchedAt || '', fieldProvenance, p.lastPosted || '', p.trustLevel ?? '', p.badgeCount ?? '',
     Array.isArray(p.groups) ? p.groups.join('|') : '', p.pronouns || '', p.timezone || '', p.title || '',
     p.profileViews ?? '', p.timeRead ?? '', p.isAdmin === true ? 'yes' : p.isAdmin === false ? 'no' : '',
     p.isModerator === true ? 'yes' : p.isModerator === false ? 'no' : '', p.twitterUsername || '', p.githubUsername || '',
     p.mastodonFields ? JSON.stringify(p.mastodonFields) : '',
     r.evidenceStrengthReason || '',
     r.calibration && typeof exportCalibration === 'function' && exportCalibration(r.calibration, r.status)
       ? JSON.stringify(exportCalibration(r.calibration, r.status)) : '',
     signalDescription(r), isManualLane(r) ? 'manual' : (r.lane || 'automatic'),
     typeof r.attempted === 'boolean' ? String(r.attempted) : '', r.attemptedAt || '',
     r.statusCode ?? '', safeCaseUrl(r.finalUrl) === '#' ? '' : safeCaseUrl(r.finalUrl),
     r.outcome || '', r.reason || '',
     isManualLane(r) && r.attempted === true ? r.captureMetadata?.title || '' : '',
     isManualLane(r) && r.attempted === true ? r.captureMetadata?.description || '' : '',
     isManualLane(r) && r.attempted === true ? r.captureMetadata?.ogTitle || '' : '',
     ...(includeCaptureHonesty ? [
       honestyFields.captureEmptyReason?.code || '',
       honestyFields.captureEmptyReason?.message || '',
       JSON.stringify(archiveTrace
         ? { items: archiveTrace.items, checks: archiveTrace.checks, message: archiveTrace.message } : {}),
     ] : [])]
      .map((value, index, cells) => csvCell(value,
        includeCaptureHonesty && index === cells.length - 1 ? 500000 : 1000))
      .join(',');
  });
  return [`# This export records what a page showed at the time of the check; it does not establish who controlled the account. ${STATUS_EVIDENCE_NOTE} ${STATUS_BUCKET_NOTE}`,
    header, ...rows].join('\r\n');
}

function exportCsv() {
  const csv = buildCsvRows(results);
  downloadText(csv, `probe_${safeFilenameSlug(usernameInput ? usernameInput.value : '', 'scan')}_all_${Date.now()}.csv`, 'text/csv');
}

function exportCsvFound() {
  const subset = results.filter(r => !isManualLane(r) && (r.status === 'found' || r.status === 'deleted'));
  const csv = buildCsvRows(subset);
  downloadText(csv, `probe_${safeFilenameSlug(usernameInput ? usernameInput.value : '', 'scan')}_found_${Date.now()}.csv`, 'text/csv');
}

function exportScanResult(result) {
  const exported = exportResult(result);
  if (exported && typeof result.evidenceSignal === 'string') {
    exported.evidenceSignal = stripControls(result.evidenceSignal, 1000);
  }
  if (exported) {
    for (const key of ['marker', 'identityMarker']) {
      if (typeof result[key] === 'string') exported[key] = stripControls(result[key], 1000);
    }
    if (typeof result.sourceNeedsFix === 'boolean') exported.sourceNeedsFix = result.sourceNeedsFix;
  }
  if (exported && isManualLane(result)) {
    exported.lane = 'manual';
    exported.attempted = typeof result.attempted === 'boolean' ? result.attempted : null;
    exported.attemptedAt = typeof result.attemptedAt === 'string' ? stripControls(result.attemptedAt, 100) : null;
    exported.finalUrl = safeCaseUrl(result.finalUrl) === '#' ? null : safeCaseUrl(result.finalUrl);
    exported.outcome = typeof result.outcome === 'string' ? stripControls(result.outcome, 100) : null;
    exported.reason = typeof result.reason === 'string' ? stripControls(result.reason, 1000) : null;
    if (result.attempted === true && result.captureMetadata) {
      exported.captureMetadata = exportMetadata(result.captureMetadata);
    }
  }
  if (exported?.profile) delete exported.profile.accountId;
  if (exported?.enrichment?.fields) delete exported.enrichment.fields.accountId;
  return exported;
}

function exportJson() {
  const automatic = results.filter(r => !isManualLane(r));
  const payload = {
    schemaVersion: 1,
    evidenceSchemaVersion: 2,
    observationNote: 'This export records what a page showed at the time of the check; it does not establish who controlled the account.',
    statusConfidenceNote: `${STATUS_EVIDENCE_NOTE} ${STATUS_BUCKET_NOTE}`,
    caseId: ensureCurrentCaseId(),
    query: currentMode === 'email'
      ? (emailInput ? emailInput.value.trim() : '')
      : currentMode === 'phone'
        ? (phoneInput ? phoneInput.value.trim() : '')
        : currentMode === 'domain'
          ? (domainInput ? domainInput.value.trim() : '')
          : usernameInput.value.trim(),
    mode: currentMode,
    generatedAt: new Date().toISOString(),
    totals: {
      processed: results.length,
      planned: scanPlannedTotal,
      checked: automatic.filter(r => !['skipped', 'auth_required'].includes(r.status)).length,
      automatic: automatic.length,
      manual: manualCounts(results).total,
      manualPlanned: plannedManualTotal,
      manualOutcomes: manualCounts(results),
      found: automatic.filter(r => r.status === 'found').length,
      blocked: automatic.filter(r => r.status === 'blocked').length,
      deleted: automatic.filter(r => r.status === 'deleted').length,
      notFound: automatic.filter(r => r.status === 'not_found').length,
      skipped: automatic.filter(r => r.status === 'skipped').length,
      unknown: automatic.filter(r => r.status === 'unknown').length,
    },
    results: results.map(exportScanResult).filter(Boolean),
  };
  downloadText(JSON.stringify(payload, null, 2), `probe_${safeFilenameSlug(payload.query, 'scan')}_all_${Date.now()}.json`, 'application/json');
}

function exportJsonFound() {
  const found = results.filter(r => !isManualLane(r) && (r.status === 'found' || r.status === 'deleted'));
  const query = currentMode === 'email'
    ? (emailInput ? emailInput.value.trim() : '')
    : currentMode === 'phone'
      ? (phoneInput ? phoneInput.value.trim() : '')
      : currentMode === 'domain'
        ? (domainInput ? domainInput.value.trim() : '')
        : usernameInput.value.trim();
  const payload = {
    schemaVersion: 1,
    evidenceSchemaVersion: 2,
    observationNote: 'This export records what a page showed at the time of the check; it does not establish who controlled the account.',
    statusConfidenceNote: `${STATUS_EVIDENCE_NOTE} ${STATUS_BUCKET_NOTE}`,
    caseId: ensureCurrentCaseId(),
    query,
    mode: currentMode,
    generatedAt: new Date().toISOString(),
    totals: { found: found.filter(r => r.status === 'found').length, deleted: found.filter(r => r.status === 'deleted').length },
    results: found.map(exportScanResult).filter(Boolean),
  };
  downloadText(JSON.stringify(payload, null, 2), `probe_${safeFilenameSlug(payload.query, 'scan')}_found_${Date.now()}.json`, 'application/json');
}

function openFoundLinks() {
  const foundLinks = results
    .filter(r => r.status === 'found' || r.status === 'deleted')
    .map(r => safeUrl(r.url || ''))
    .filter(url => url !== '#');

  foundLinks.forEach((url, idx) => {
    setTimeout(() => window.open(url, '_blank', 'noopener,noreferrer'), idx * 120);
  });
}

function copyFoundUrls() {
  const urls = results
    .filter(r => r.status === 'found')
    .map(r => r.url)
    .join('\n');
  navigator.clipboard.writeText(urls).then(() => {
    const btn = document.getElementById('copyUrlsBtn');
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = '✓ Copied!';
      setTimeout(() => { btn.textContent = orig; }, 2000);
    }
  }).catch(() => {
    // Fallback for environments without clipboard API
    const ta = document.createElement('textarea');
    ta.value = urls;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select(); document.execCommand('copy');
    document.body.removeChild(ta);
  });
}

function downloadText(content, filename, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ── Intersection observer for fade-in ───────────────────────────────── */
function initFadeIn() {
  const io = new IntersectionObserver((entries) => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        e.target.classList.add('fade-in');
        io.unobserve(e.target);
      }
    });
  }, { threshold: 0.08 });
  document.querySelectorAll('section').forEach(s => io.observe(s));
}

/* ── Event wiring ────────────────────────────────────────────────────── */
function initEvents() {
  // Scan button
  scanBtn.addEventListener('click', async () => {
    if (bulkScanStatus) bulkScanStatus.textContent = '';
    let val = usernameInput.value.trim();
    const parsed = val.includes(',') ? parseBulkUsernames(val) : null;
    const err = parsed ? parsed.error : validateUsername(val);
    if (err) {
      searchError.textContent = err;
      searchError.style.display = 'block';
      usernameInput.focus();
      return;
    }
    searchError.style.display = 'none';
    if (parsed) {
      if (parsed.usernames.length > 1) {
        beginBulkSearch(parsed.usernames);
        return;
      }
      val = parsed.usernames[0];
    }

    const hadToken = !!_ts.scan.token;
    const origText = scanBtn.textContent;
    if (!hadToken) {
      scanBtn.disabled = true;
      scanBtn.textContent = 'VERIFYING…';
    }
    const token = await acquireTurnstileToken('scan', 'turnstileContainer');
    if (!hadToken) {
      scanBtn.disabled = false;
      scanBtn.textContent = origText;
    }

    if (!_ts.scan.loadFailed) startScan(val, token);
  });

  // Enter key in input
  usernameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') scanBtn.click();
  });
  usernameInput.addEventListener('input', (e) => {
    queueQuickCheck(e.target.value.trim());
    if (typeof renderNextProbe === 'function') renderNextProbe();
  });

  if (dorkTabs) {
    dorkTabs.addEventListener('click', (e) => {
      const tab = e.target.closest('.dork-tab');
      if (!tab || tab.disabled) return;
      activeDorkEngine = tab.dataset.engine || 'google';
      dorkTabs.querySelectorAll('.dork-tab').forEach(btn => btn.classList.toggle('active', btn === tab));
      updateDorkPanel(lastScannedTarget);
      const cacheKey = `${lastScannedTarget}\n${activeDorkEngine}`;
      const searched = dorkResultsCache.has(cacheKey);
      const cached = dorkResultsCache.get(cacheKey);
      dorkResults = cached?.results || [];
      dorkProvider = cached?.provider || '';
      renderDorkResults(searched, false);
    });
  }
  if (dorkSearchBtn) dorkSearchBtn.addEventListener('click', () => { void runDorkSearch(); });

  // Cancel / Done button — same element, dual behaviour
  cancelBtn.addEventListener('click', () => {
    if (scanActive || bulkScan) {
      cancelScan();
    } else {
      // "Done" clicked — scroll back to search
      window.scrollTo({ top: 0, behavior: 'smooth' });
      usernameInput.focus();
    }
  });

  // Stat pill click → filter results by that status
  document.querySelectorAll('.stat-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      const filter = pill.dataset.statusFilter || null;
      if (activeStatusFilter === filter) {
        // toggle off
        activeStatusFilter = null;
        document.querySelectorAll('.stat-pill').forEach(p => p.classList.remove('active'));
      } else {
        activeStatusFilter = filter;
        document.querySelectorAll('.stat-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
      }
      applyFilters();
    });
  });

  // Manual check toggle
  manualCheckToggle.addEventListener('click', () => {
    manualOpen = !manualOpen;
    manualCheckBody.classList.toggle('open', manualOpen);
    manualChevron.classList.toggle('open', manualOpen);
    manualCheckToggle.setAttribute('aria-expanded', String(manualOpen));
  });
  manualCheckToggle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); manualCheckToggle.click(); }
  });

  // Download dropdown (progress header)
  const dlBtn  = $('dlBtn');
  const dlMenu = $('dlMenu');
  if (dlBtn && dlMenu) {
    const closeDownloadMenu = () => {
      dlMenu.classList.remove('open');
      dlBtn.setAttribute('aria-expanded', 'false');
    };
    dlBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = dlMenu.classList.toggle('open');
      dlBtn.setAttribute('aria-expanded', String(open));
      if (open) document.addEventListener('click', closeDownloadMenu, { once: true });
    });
    const wire = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', () => { fn(); closeDownloadMenu(); }); };
    wire('dlFoundCsv',  exportCsvFound);
    wire('dlAllCsv',    exportCsv);
    wire('dlFoundJson', exportJsonFound);
    wire('dlAllJson',   exportJson);
  }

  // Category filter pills
  filterCategories.addEventListener('click', (e) => {
    const pill = e.target.closest('.filter-pill');
    if (!pill) return;
    filterCategories.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    activeFilter = pill.dataset.cat;
    applyFilters();
  });

  // Found-only toggle
  foundOnlyToggle.addEventListener('change', () => {
    foundOnly = foundOnlyToggle.checked;
    activeStatusFilter = null;
    document.querySelectorAll('.stat-pill.active').forEach(p => p.classList.remove('active'));
    applyFilters();
  });

  resultsGrid.addEventListener('click', (e) => {
    // Report button
    const reportBtn = e.target.closest('.report-btn');
    if (reportBtn) {
      e.stopPropagation();
      const card     = reportBtn.closest('.result-card');
      const siteName = reportBtn.dataset.reportSite || '';
      openReportPopover(siteName, card);
      return;
    }
    // Pin button
    const pinBtn = e.target.closest('.pin-btn');
    if (pinBtn) {
      const key = pinBtn.dataset.pinKey;
      const cardIndex = Number(pinBtn.closest('.result-card')?.dataset.resultIndex);
      const r = Number.isInteger(cardIndex) && results[cardIndex]
        ? results[cardIndex] : results.find(res => pinIdentityKey(res) === key);
      if (r) togglePin(r, pinBtn, pinBtn.closest('.result-card')?.dataset.scanUsername || '');
      return;
    }
    const card = e.target.closest('.result-card');
    if (!card) return;
    const idx = Number(card.dataset.resultIndex);
    if (Number.isInteger(idx)) {
      renderEvidenceForResult(idx);
    }
  });

  researchToggle?.addEventListener('click', () => setResearchOpen(researchToggle.getAttribute('aria-expanded') !== 'true'));

  const mobileNavigation = window.matchMedia('(max-width: 900px)');
  function setMenuOpen(open) {
    hamburger.classList.toggle('open', open);
    navMenu.classList.toggle('open', open);
    hamburger.setAttribute('aria-expanded', String(open));
    hamburger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    navMenu.inert = mobileNavigation.matches && !open;
  }
  setMenuOpen(false);
  mobileNavigation.addEventListener('change', () => setMenuOpen(false));
  hamburger.addEventListener('click', () => setMenuOpen(!navMenu.classList.contains('open')));
  navMenu.addEventListener('click', (event) => {
    if (!event.target.closest('a')) return;
    setMenuOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && navMenu.classList.contains('open')) {
      setMenuOpen(false);
      hamburger.focus();
    }
  });
  document.addEventListener('click', (event) => {
    if (navMenu.classList.contains('open') && !event.target.closest('.nav-container')) setMenuOpen(false);
  });

  initSidePanel();
}

/* ── Report popover ────────────────────────────────────────────────── */
let _reportPopover   = null;
let _reportSiteName  = '';
let _reportCard      = null;
let _reportCloseTimer = null;
let _reportAttempt   = 0;

function initReportPopover() {
  _reportPopover = document.createElement('div');
  _reportPopover.className = 'report-popover';
  _reportPopover.innerHTML = `
    <div class="rp-header">Report incorrect result</div>
    <div class="rp-options">
      <label class="rp-opt"><input type="radio" name="rp-status" value="should_be_found"> Should be FOUND</label>
      <label class="rp-opt"><input type="radio" name="rp-status" value="should_be_not_found"> Should be NOT FOUND</label>
      <label class="rp-opt"><input type="radio" name="rp-status" value="other"> Other issue</label>
    </div>
    <textarea class="rp-notes" placeholder="Optional: describe the issue…" rows="2" maxlength="500"></textarea>
    <div id="turnstileContainerReport" style="margin-top:0.35rem;"></div>
    <div class="rp-footer">
      <button class="rp-submit">Send Report</button>
      <button class="rp-cancel">Cancel</button>
    </div>
    <div class="rp-status"></div>
  `;
  document.body.appendChild(_reportPopover);
  _reportPopover.querySelector('.rp-cancel').addEventListener('click', closeReportPopover);
  _reportPopover.querySelector('.rp-submit').addEventListener('click', submitReport);
  document.addEventListener('click', (e) => {
    if (_reportPopover.classList.contains('open') &&
        !_reportPopover.contains(e.target) &&
        !e.target.closest('.report-btn')) {
      closeReportPopover();
    }
  }, true);
}

function openReportPopover(siteName, card) {
  if (!_reportPopover) initReportPopover();
  clearTimeout(_reportCloseTimer);
  _reportAttempt++;
  _reportSiteName = siteName;
  _reportCard = card;
  _reportPopover.querySelectorAll('input[name="rp-status"]').forEach(r => { r.checked = false; });
  _reportPopover.querySelector('.rp-notes').value = '';
  _reportPopover.querySelector('.rp-submit').disabled = false;
  const statusEl = _reportPopover.querySelector('.rp-status');
  statusEl.textContent = ''; statusEl.className = 'rp-status';
  _reportPopover.classList.add('open');
  positionReportPopover();
}

function positionReportPopover() {
  if (!_reportPopover?.classList.contains('open') || !_reportCard?.isConnected) return;
  const rect = _reportCard.getBoundingClientRect();
  const popW = _reportPopover.offsetWidth;
  const popH = _reportPopover.offsetHeight;
  const pageLeft = window.scrollX;
  const pageTop = window.scrollY;
  let left = pageLeft + rect.right + 8;
  let top = pageTop + rect.top;

  if (window.innerWidth <= 600) {
    left = Math.max(pageLeft + 8, pageLeft + (window.innerWidth - popW) / 2);
    const below = pageTop + rect.bottom + 8;
    const above = pageTop + rect.top - popH - 8;
    if (below + popH <= pageTop + window.innerHeight - 8) top = below;
    else if (above >= pageTop + 8) top = above;
    else top = pageTop + 8;
  } else {
  if (left + popW > pageLeft + window.innerWidth - 8) {
    left = pageLeft + rect.left - popW - 8;
  }
  if (left < pageLeft + 8) {
    left = Math.max(pageLeft + 8, pageLeft + (window.innerWidth - popW) / 2);
    top = pageTop + rect.bottom + 8;
  }
  }

  _reportPopover.style.left = Math.round(left) + 'px';
  _reportPopover.style.top = Math.round(top) + 'px';
}

function closeReportPopover() {
  clearTimeout(_reportCloseTimer);
  _reportAttempt++;
  _reportCard = null;
  if (!_reportPopover) return;
  _reportPopover.classList.remove('open');
  _reportPopover.querySelector('.rp-submit').disabled = false;
  document.getElementById('turnstileContainerReport')?.classList.remove('turnstile-active');
  _ts.report.token = null;
  if (window.turnstile && _ts.report.widgetId !== null) {
    try { window.turnstile.reset(_ts.report.widgetId); } catch (_) {}
  }
}

async function submitReport() {
  const selected = _reportPopover.querySelector('input[name="rp-status"]:checked');
  const statusEl = _reportPopover.querySelector('.rp-status');
  if (!selected) {
    statusEl.textContent = 'Please select what should be different.';
    statusEl.className   = 'rp-status error';
    return;
  }
  const notes = (_reportPopover.querySelector('.rp-notes').value || '').trim();
  const btn   = _reportPopover.querySelector('.rp-submit');
  const attempt = ++_reportAttempt;
  btn.disabled = true;
  statusEl.textContent = ''; statusEl.className = 'rp-status';
  const cfToken = await acquireTurnstileToken('report', 'turnstileContainerReport');
  if (attempt !== _reportAttempt || !_reportPopover.classList.contains('open')) return;
  if (!cfToken) {
    statusEl.textContent = 'Security check failed. Please try again.';
    statusEl.className   = 'rp-status error';
    btn.disabled = false;
    return;
  }
  try {
    const r    = await fetch('/api/report', {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify({ site: _reportSiteName, username: lastScannedTarget || '', correctStatus: selected.value, notes, cfToken }),
    });
    const data = await readApiResponse(r);
    if (attempt !== _reportAttempt || !_reportPopover.classList.contains('open')) return;
    if (data.ok) {
      statusEl.textContent = '✓ Report sent. Thank you!';
      statusEl.className   = 'rp-status success';
      _reportCloseTimer = setTimeout(() => {
        if (attempt === _reportAttempt) closeReportPopover();
      }, 1800);
    } else {
      statusEl.textContent = data.error || 'Error. Please try again.';
      statusEl.className   = 'rp-status error';
    }
  } catch (_) {
    statusEl.textContent = 'Network error. Try again.';
    statusEl.className   = 'rp-status error';
  }
  btn.disabled = false;
}

/* ── Contact form ──────────────────────────────────────────────── */
function initContactForm() {
  const form   = document.getElementById('contactForm');
  if (!form) return;
  const status = document.getElementById('cfStatus');
  const btn    = document.getElementById('cfSubmitBtn');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name    = (document.getElementById('cfName')?.value    || '').trim();
    const email   = (document.getElementById('cfEmail')?.value   || '').trim();
    const message = (document.getElementById('cfMessage')?.value || '').trim();
    const category = document.getElementById('cfCategory')?.value || 'general';
    if (!name || !email || !message) {
      status.textContent = 'Please fill in all fields.'; status.className = 'cf-status error'; return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      status.textContent = 'Please enter a valid email address.'; status.className = 'cf-status error'; return;
    }
    btn.disabled = true; btn.textContent = 'Sending…'; status.textContent = '';
    const cfToken = await acquireTurnstileToken('contact', 'turnstileContainerContact');
    if (!cfToken) {
      status.textContent = 'Security check failed. Please try again.'; status.className = 'cf-status error';
      btn.disabled = false; btn.textContent = 'Send Message';
      return;
    }
    try {
      const r    = await fetch('/api/contact', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify({ name, email, message, category, cfToken }),
      });
      const data = await readApiResponse(r);
      if (data.ok) {
        status.textContent = '✓ Message sent! We\'ll get back to you.'; status.className = 'cf-status success';
        form.reset();
      } else {
        status.textContent = data.error || 'Something went wrong. Try again.'; status.className = 'cf-status error';
      }
    } catch (_) {
      status.textContent = 'Network error. Please try again.'; status.className = 'cf-status error';
    }
    btn.disabled = false; btn.textContent = 'Send Message';
  });
}

async function readApiResponse(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    return {
      error: response.ok
        ? 'The server returned an invalid response. Please try again.'
        : `The server could not process the request (HTTP ${response.status}). Please try again.`,
    };
  }
}

/* ── Bootstrap ───────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', () => {
  // Load sites.json to populate platforms grid + update counts
  fetch('./sites.json').then(r => r.ok ? r.json() : Promise.reject(new Error('Sites request failed')))
    .then(sites => { buildLinkMatchers(sites); initPlatformsGrid(sites); })
    .catch(() => {});

  initEvents();
  initFadeIn();
  initContactForm();
  initPublicDataLookup();
  $('npResolveLinks')?.addEventListener('click', resolvePivotLinks);
  $('npCompareAvatars')?.addEventListener('click', compareAvatars);
  $('npFetchDiscourseActivity')?.addEventListener('click', fetchPinnedDiscourseActivity);
  $('npDiscoursePinSelect')?.addEventListener('change', renderDiscourseActivity);
  initRecursiveExpansionUI();
  $('npArchiveLookup')?.addEventListener('click', lookupArchiveClues);
  $('npIndexedLookup')?.addEventListener('click', lookupIndexedTraces);
  $('npSelectedIndexedLookup')?.addEventListener('click', lookupSelectedIndexedTraces);
  $('npSelectedIndexedPin')?.addEventListener('change', () => {
    pendingIndexedResults = null;
    renderPendingIndexedResults();
  });
  $('npArchivePin')?.addEventListener('change', () => {
    const pin = pinnedItems.find(item => item.localId === $('npArchivePin').value);
    if ($('npArchiveHandle')) $('npArchiveHandle').value = pin?.username || '';
  });
  fetch('/api/public-config', { cache: 'no-store' }).then(response => response.ok ? response.json() : null)
    .then(config => {
      if (config?.archiveTraceEnabled && $('npArchiveSection')) {
        captureHonestyEnabled = true;
        $('npArchiveSection').hidden = false;
        updateNotepad();
      }
    })
    .catch(() => {});
  renderPivotSources();
  renderDiscourseActivity();
  void loadDiscourseActivityConfig();

  // Fetch the sitekey ahead of time so it's ready the moment the widget
  // needs to be rendered (on Scan click) — the widget itself is mounted
  // lazily, not here, so it isn't shown before the user does anything.
});
