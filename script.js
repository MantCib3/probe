'use strict';

let paidCaptureEnabled = false;
let paidRecoveryCodeConfigured = false;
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
document.addEventListener('DOMContentLoaded', async () => {
  const panel = document.getElementById('paid');
  if (!panel) return;
  const element = id => document.getElementById(id);
  const notice = element('paidStatus');
  const optIn = element('paidOptIn');
  const legacyMessage = 'This is a preserved, frozen AUD session. No amounts have been converted. Use a separate browser profile for a new USD session; contact the operator about the old record.';
  let config;
  let csrf;
  let state = 'new';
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
    panel.open = true;
    element('paidSessionHelp').open = true;
  }
  const sync = () => {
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
    element('paidBuyPack').disabled = busy || !config?.prepaid?.enabled ||
      !element('paidPackConsent').checked || (!paidRecoveryCodeConfigured &&
        (element('paidCodeOutput').hidden || !element('paidCodeSaved').checked));
    element('paidPackStatus').textContent = paidRecoveryCodeConfigured ? '' : paidRecoveryPrompt;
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
    }
    notice.textContent = `Sandbox: ${state}. A return from Stripe never authorizes spending by itself.`;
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
    const cfToken = await acquireTurnstileToken('paid', 'turnstileContainerPaid');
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
          legacy_currency_frozen: legacyMessage,
        };
        if (error.message === 'recovery_code_required') setPaidRecoveryCodeConfigured(false);
        notice.textContent = `Sandbox: ${messages[error.message] || error.message}. No automatic paid retry.`;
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
    const cfToken = await acquireTurnstileToken('paid', 'turnstileContainerPaid');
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
    const cfToken = await acquireTurnstileToken('paid', 'turnstileContainerPaid');
    if (!cfToken) throw new Error('Security check failed; try again.');
    await api('recovery-email/request',
      { email: element('paidRequestRecoveryEmail').value.trim(), cfToken });
    element('paidRequestRecoveryEmail').value = '';
    element('paidSessionStatus').textContent = 'If that email is verified for recovery, a single-use link is on its way. Anyone with the link can restore the balance.';
  });
  async function redeemRecoveryEmailLink() {
    if (!recoveryEmailToken) return;
    const cfToken = await acquireTurnstileToken('paid', 'turnstileContainerPaid');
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
  action('paidBuyPack', async () => {
    if (!config?.prepaid?.enabled) throw new Error('Prepaid credit packs are not enabled yet.');
    if (!element('paidPackConsent').checked) {
      throw new Error('Agree to the Terms and Privacy Policy before buying a pack.');
    }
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
    const cfToken = await acquireTurnstileToken('paid', 'turnstileContainerPaid');
    if (!cfToken) throw new Error('Security check failed; try again.');
    const pack = await api('pack', { consent: true,
      consentVersion: config.prepaid.consentVersion, cfToken });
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
      element('paidPackTerms').textContent = config.prepaid.consentText;
      element('paidPackSummary').textContent =
        `USD ${(config.prepaid.packPriceCents / 100).toFixed(2)} = ${config.prepaid.creditsPerPack} credits · capture 1–2 credits · failed capture or screenshot refunded · USD ${(config.prepaid.capCents / 100).toFixed(2)} balance cap · losing the session and recovery methods loses access to the balance.`;
      element('paidBuyPack').textContent =
        `Buy ${config.prepaid.creditsPerPack} credits for USD ${(config.prepaid.packPriceCents / 100).toFixed(2)} with Stripe`;
    }
    paidCaptureEnabled = Boolean(config.prepaid?.enabled);
    if (!revealPaidPanelIfEnabled(panel, config)) return;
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
      element('paidRates').textContent = 'Prepaid credit packs only; postpaid paid checks are disabled.';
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
  }
});

/* ── Constants ───────────────────────────────────────────────────────── */
const STATUS_LABEL = {
  found       : 'FOUND',
  not_found   : 'NOT FOUND',
  skipped     : 'SKIPPED',
  deleted     : 'DELETED',
  error       : 'ERROR',
  timeout     : 'TIMEOUT',
  unknown     : 'UNKNOWN',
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
  datacenter_ip_blocked: 'IP blocked by platform — check via CF Worker',
  blocked_http_403: 'HTTP 403 — access denied from server IP',
  blocked_http_429: 'Rate-limited from server IP',
  source_cooldown: 'Recently blocked from server IP — skipped briefly to avoid repeated requests',
  title_blocked_pattern: 'CF/bot protection page detected',
  body_blocked_pattern: 'CF/bot protection content detected',
  client_side_check_pending: 'Server skipped — browser will verify directly',
  username_format_incompatible: 'Username format not valid for this platform',
  probe_timeout: 'Site did not respond within 15 seconds',
  body_guard_username_match: 'Username matched on page',
  body_guard_no_username_match: 'Profile loaded but username was not confirmed',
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
  site_auth_redirect_found: 'Source-specific login redirect confirms the account',
  site_auth_redirect_not_found: 'Source-specific login redirect confirms the account is missing',
  adapter_json_positive: 'Source-specific JSON account-present evidence matched',
  adapter_json_negative: 'Source-specific JSON account-missing evidence matched',
  adapter_predicate_conflict: 'Conflicting JSON account evidence',
  adapter_json_inconclusive: 'JSON response did not establish whether the account exists',
  adapter_json_invalid: 'Source returned incomplete or invalid JSON',
  adapter_head_without_body_evidence: 'Header-only response did not provide account evidence',
  adapter_head_expected_status: 'Header-only response matched the verified source status',
  adapter_head_status_unexpected: 'Header-only response did not match the verified source status',
  invalid_source_request: 'Source request configuration could not be used',
  skip_body_check_enabled: 'Direct profile response accepted',
  username_present_in_body: 'Username explicitly present in page content',
  username_missing_in_body: 'Username missing from expected page content',
  title_not_found_pattern: 'Page title indicates account not found',
  body_not_found_pattern: 'Page content indicates account not found',
  body_deleted_pattern: 'Page content indicates a deleted or suspended account',
  redirect_auth_login: 'Redirected to login or auth flow',
  redirect_reachable: 'Profile URL remained reachable after redirect',
  title_blocked_pattern: 'Challenge or bot-check page detected',
  body_blocked_pattern: 'Bot-protection content detected',
  browser_fallback: 'Resolved after browser rendering',
  site_specific_not_found_status: 'Site returned a known not-found status',
  http_404: 'Profile returned HTTP 404',
  http_410: 'Profile returned HTTP 410',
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
  manual_search_pivot: 'Open a web-search pivot for this email',
  manual_intel_pivot: 'Open deeper investigation pivot',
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

const CASE_BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
const ANALYST_STORAGE_KEY = 'probe_case_analyst_v1';
const ANALYST_MAX_ACTIONS = 1000;
const ANALYST_MAX_STORAGE_BYTES = 512 * 1024;
const ANALYST_DISPOSITIONS = Object.freeze(['unreviewed', 'confirmed', 'rejected', 'excluded']);
const ANALYST_ACTION_TYPES = Object.freeze(['confirm', 'reject', 'exclude', 'include', 'annotate',
  'grade', 'requirement', 'export', 'import', 'revert',
  'next_probe_task', 'next_probe_dismiss', 'next_probe_restore', 'cluster_assign',
  'cluster_create', 'cluster_rename', 'handling', 'case_handling',
  'cluster_suggestion_dismiss', 'cluster_suggestion_restore',
  'next_probe_task_done', 'next_probe_task_reopen',
  'pivot_lead_vetted', 'pivot_lead_rejected', 'pivot_lead_review_cleared',
  'ach_rating_set', 'ach_diagnosticity_set', 'ach_hypothesis_note_set',
  'ach_assumption_added', 'ach_assumption_updated', 'ach_assumption_removed',
  'ach_sensitivity_added', 'ach_sensitivity_updated', 'ach_sensitivity_removed',
  'ach_cleared']);
const ANALYST_AXES = Object.freeze({
  sourceReliability: Object.freeze(['high', 'moderate', 'low', 'cannot_judge']),
  observationCredibility: Object.freeze(['confirmed', 'probable', 'possible', 'doubtful', 'cannot_judge']),
  samePersonProbability: Object.freeze(['almost_certainly_not', 'highly_unlikely', 'unlikely',
    'realistic_possibility', 'likely', 'highly_likely', 'almost_certain', 'cannot_judge']),
  analyticalConfidence: Object.freeze(['high', 'moderate', 'low', 'cannot_judge']),
});
const ACH_HYPOTHESES = Object.freeze([
  Object.freeze({ id: 'same_person', label: 'Same person' }),
  Object.freeze({ id: 'different_people', label: 'Different people' }),
  Object.freeze({ id: 'impersonation', label: 'Impersonation' }),
  Object.freeze({ id: 'reused_handle', label: 'Reused handle' }),
  Object.freeze({ id: 'shared_account', label: 'Shared account' }),
  Object.freeze({ id: 'automated_placeholder', label: 'Automated or placeholder account' }),
]);
const ACH_HYPOTHESIS_GLOSSES = Object.freeze([
  Object.freeze({ label: 'Same person', gloss: 'The pinned accounts belong to one person.' }),
  Object.freeze({ label: 'Different people', gloss: 'The pinned accounts belong to unrelated people.' }),
  Object.freeze({ label: 'Impersonation', gloss: 'At least one account is impersonating another person.' }),
  Object.freeze({ label: 'Reused handle', gloss: 'The handle was reused by a different person over time.' }),
  Object.freeze({ label: 'Shared account', gloss: 'At least one account is used by more than one person.' }),
  Object.freeze({ label: 'Automated or placeholder account', gloss: 'At least one account is automated or a placeholder.' }),
]);
const ACH_RATINGS = Object.freeze(['strongly_consistent', 'consistent', 'neutral', 'inconsistent',
  'strongly_inconsistent', 'not_applicable']);
const ACH_DIAGNOSTICITY = Object.freeze(['high', 'moderate', 'low']);
const ACH_ASSUMPTION_STATUSES = Object.freeze(['untested', 'checking', 'supported', 'challenged']);
const ACH_SENSITIVITY_OUTCOMES = Object.freeze(['would_change', 'would_not_change', 'unsure']);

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
    warning.textContent = caseStorageWarning;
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
        caseStorageWarning = 'Not saved in this browser — export your case bundle.';
        showCaseWarning(caseStorageWarning);
        return { ok: false, error };
      }
    },
    async deletePin(pin) {
      try {
        await tx('pins', 'readwrite', st => st.delete(pin.key || pin.localId || pin.id));
        return { ok: true };
      } catch (error) {
        caseStorageWarning = 'Not saved in this browser — export your case bundle.';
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
        showCaseWarning('Not saved in this browser — export your case bundle.');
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
              caseStorageWarning = 'Not saved in this browser — export your case bundle.';
              showCaseWarning(caseStorageWarning);
              return { ok: true, screenshotEvicted: true };
            } else throw e;
        }
        return { ok: true, screenshotEvicted: record.screenshotEvicted };
      } catch (_) { /* persistence failure never fails a capture */ }
        caseStorageWarning = 'Not saved in this browser — export your case bundle.';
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
    showCaseWarning('Saved pins and captures could not be restored. Browser storage may be unavailable.');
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
const TURNSTILE_ACTIONS = { scan: 'scan', contact: 'contact', report: 'report', paid: 'paid', aux: 'aux' };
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
  aux    : { token: null, widgetId: null, rendered: false, error: false, inFlight: null },
};

// Mounts the widget for `surface` ('scan' | 'contact' | 'report') into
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

function setResearchOpen(open) {
  researchToggle.setAttribute('aria-expanded', String(open));
  researchBody.classList.toggle('open', open);
  researchBody.inert = !open;
}

function statusBadgeHtml(status) {
  const label = STATUS_LABEL[status] || String(status || 'unknown').toUpperCase();
  return `<span class="status-badge ${escHtml(status || 'unknown')}" role="img" aria-label="${escHtml(label)}" title="${escHtml(label)}">${escHtml(label)}</span>`;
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

/* ── Security helpers ────────────────────────────────────────────────── */
function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(url) {
  try {
    const text = String(url == null ? '' : url);
    if (!text || /[\s\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(text)) return '#';
    const u = new URL(text);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '#';
    if (u.username || u.password) return '#';
    return u.href;
  } catch (_) { return '#'; }
}

function sanitizeRichHtml(html) {
  const maxBytes = 100 * 1024;
  const raw = String(html == null ? '' : html);
  if (new Blob([raw]).size > maxBytes) return null;
  const text = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  if (!text) return '';
  const template = document.createElement('template');
  template.innerHTML = text;
  const allowed = new Set(['B', 'STRONG', 'U', 'UL', 'OL', 'LI', 'BR', 'DIV', 'P']);
  const blocked = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED']);
  [...template.content.querySelectorAll('*')].forEach(element => {
    if (blocked.has(element.tagName)) {
      element.remove();
      return;
    }
    if (!allowed.has(element.tagName)) {
      element.replaceWith(...element.childNodes);
      return;
    }
    [...element.attributes].forEach(attribute => element.removeAttribute(attribute.name));
  });

  const output = template.innerHTML;
  return new Blob([output]).size <= maxBytes ? output : null;
}

function mdText(value) {
  return stripControls(value, 10000).replace(/\r\n?|\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/[*_{}\[\]()#+\-.!|<>&]/g, match => `\\${match}`);
}

function saveCaseNotes(html) {
  const saved = sanitizeRichHtml(html);
  if (saved === null) {
    showCaseWarning('Notes exceed 100 KiB after formatting and were not saved in this browser. Export your case bundle or shorten the notes.');
    return false;
  }
  const previous = localStorage.getItem('probe_case_content');
  if (previous && sanitizeRichHtml(previous) === null &&
      !window.confirm('Previously saved notes exceed 100 KiB and could not be loaded. Replace those saved notes with the current editor contents? The previous notes will be lost. Cancel to keep them.')) {
    showCaseWarning('Previously saved oversized notes are preserved. Current notes were not saved. Export the current case bundle before leaving.');
    return false;
  }
  localStorage.setItem('probe_case_content', saved);
  return true;
}

function mdUrl(value) {
  const safe = safeUrl(value);
  return safe === '#' ? '[url withheld]' : safe;
}

function stripControls(value, limit = 1000) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\r\n?/g, '\n')
    .slice(0, limit);
}

function encodePlainText(value) {
  return escHtml(stripControls(value, 100000));
}

function decodePlainText(value) {
  try {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = String(value || '');
    return stripControls(textarea.value, 100000);
  } catch (_) {
    return stripControls(String(value || '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'").replace(/&amp;/g, '&'), 100000);
  }
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime());
}

function safeImageMime(mimeType) {
  return mimeType === 'image/png' || mimeType === 'image/jpeg' ? mimeType : null;
}

function validBase64(value, maxBytes = 2 * 1024 * 1024) {
  if (typeof value !== 'string' || !value) return false;
  if (value.length > Math.ceil(maxBytes * 4 / 3) + 4) return false;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  return value.length % 4 === 0;
}

function safeFilenameSlug(value, fallback = 'export') {
  const slug = String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || fallback;
}

/* ── Validation ──────────────────────────────────────────────────────── */
function validateUsername(val) {
  if (!val)                   return 'Please enter a username.';
  if (val.length > 50)        return 'Username must be 50 characters or fewer.';
  if (!/^[a-zA-Z0-9._\-]+$/.test(val)) return 'Username may only contain letters, numbers, dots, hyphens, and underscores.';
  return null;
}
function validateName(val) {
  if (!val || val.trim().length < 2) return 'Please enter a full name.';
  if (val.trim().length > 80)        return 'Name must be 80 characters or fewer.';
  if (!/^[a-zA-Z][a-zA-Z '\-.]+$/.test(val.trim())) return 'Name may only contain letters, spaces, hyphens, apostrophes, and dots.';
  return null;
}

function validateEmail(val) {
  if (!val) return 'Please enter an email address.';
  if (val.length > 254) return 'Email must be 254 characters or fewer.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim())) return 'Please enter a valid email address.';
  return null;
}

function validatePhone(val) {
  if (!val) return 'Please enter a phone number.';
  const normalized = String(val).replace(/[\s().-]/g, '');
  if (!/^\+?[0-9]{7,15}$/.test(normalized)) {
    return 'Use a valid phone format (7-15 digits, optional leading +).';
  }
  return null;
}

function validateDomain(val) {
  if (!val) return 'Please enter a domain.';
  const cleaned = String(val).trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  if (cleaned.length > 253) return 'Domain must be 253 characters or fewer.';
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(cleaned)) {
    return 'Use a valid domain like example.com.';
  }
  return null;
}

function humanizeReasons(reasonCodes = []) {
  return reasonCodes.map(code => REASON_LABEL[code] || code.replace(/_/g, ' '));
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
    evidencePanel.textContent = 'Select a result card to inspect evidence.';
    return;
  }

  const reasons = humanizeReasons(Array.isArray(r.reasonCodes) ? r.reasonCodes : []);
  if (r.formatReason) reasons.push(r.formatReason);
  const lines = [
    `Source: ${r.name}`,
    `Status: ${r.status}`,
    `URL: ${r.url || ''}`,
    `Reason(s): ${reasons.join(' | ') || 'n/a'}`,
    `Checked: ${r.evidence && r.evidence.checkedAt ? r.evidence.checkedAt : 'n/a'}`,
    `Method: ${r.evidence && r.evidence.method ? r.evidence.method : 'n/a'}`,
    `HTTP: ${r.evidence && typeof r.evidence.statusCode !== 'undefined' ? r.evidence.statusCode : 'n/a'}`,
    `Body Hash: ${r.evidence && r.evidence.bodyHash ? r.evidence.bodyHash : 'n/a'}`,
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
    panel.style.left = Math.max(0, e.clientX - ox) + 'px';
    panel.style.top  = Math.max(0, e.clientY - oy) + 'px';
  });
  document.addEventListener('mouseup', () => { dragging = false; });
}

function updateDorkPanel(target) {
  lastScannedTarget = target || '';
  const tabs = $('dorkTabs');
  if (dorkSearchBtn) dorkSearchBtn.disabled = !lastScannedTarget;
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

function togglePin(r, btn) {
  const idx = pinnedItems.findIndex(p => p.name === r.name);
  if (idx >= 0) {
    const [removedPin] = pinnedItems.splice(idx, 1);
    pinStore.deletePin(removedPin);
    if (removedPin.url && !pinnedItems.some(p => p.url === removedPin.url)) {
      delete captures[removedPin.url]; pinStore.deleteCapture(removedPin.url);
    }
    btn.classList.remove('pinned');
  } else {
    const pinCaseId = (typeof ensureCurrentCaseId === 'function')
      ? ensureCurrentCaseId()
      : (typeof currentCaseId === 'string' && currentCaseId
        ? currentCaseId
        : `case-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
    const pinProvenance = r.provenance && typeof r.provenance === 'object'
      ? { ...r.provenance, caseId: pinCaseId }
      : null;
    const pin = { name: r.name, url: r.url || '', status: r.status, category: r.category || '',
      sourceId: r.sourceId || null,
      profile: r.profile || null, evidence: r.evidence || null, provenance: pinProvenance,
      caseId: pinCaseId, captureId: r.captureId || null, confidence: r.confidence,
      enrichment: r.enrichment || null,
      reasonCodes: r.reasonCodes, statusCode: r.statusCode, detectionMethod: r.detectionMethod,
      displayName: r.displayName, resolvedBy: r.resolvedBy, verificationLabel: r.verificationLabel,
      username: lastScannedTarget || (usernameInput ? usernameInput.value.trim() : ''),
      analystCluster: null, analystHandling: null, analystHandlingNote: '' };
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    pinnedItems.push(pin);
    pinStore.putPin(pin);
    btn.classList.add('pinned');
    // Auto-fetch metadata for newly pinned item
    if (r.url) fetchPinMeta(pinnedItems.length - 1);
  }
  updateNotepad();
}

function paidCaptureControlsHtml(idx) {
  if (!paidCaptureEnabled) return '';
  return `
    ${paidRecoveryCodeConfigured ? '' : `<span>${paidRecoveryPrompt}</span>`}
    <button class="np-capture-meta" data-capture-idx="${idx}" ${paidRecoveryCodeConfigured ? '' : 'disabled'}>Capture metadata paid (1–2 credits)</button>
    <button class="np-capture-shot" data-capture-idx="${idx}" ${paidRecoveryCodeConfigured ? '' : 'disabled'}>Screenshot page (2 credits)</button>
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
    else if (!computed.totalCandidates) list.innerHTML = '<p class="np-empty">No untested, manual, or undecided sources remain from the current scan.</p>';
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
              <button type="button" data-next-task="${escHtml(item.sourceKey)}">Task for manual check</button>
              <button type="button" data-next-dismiss="${escHtml(item.sourceKey)}">Dismiss</button>
              <button type="button" data-next-annotate="${escHtml(item.sourceKey)}">Annotate</button>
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
        const note = window.prompt('Analyst note:');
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

let resolvedPivotLinks = [];

function renderPivotLeads() {
  const list = $('npPivotLeadsList');
  if (!list) return;
  const computed = computePivotLeads(pinnedItems, { currentUsername: lastScannedTarget,
    reviews: typeof analystState !== 'undefined' ? analystState.pivotLeadReviews : [],
    resolved: typeof resolvedPivotLinks !== 'undefined' ? resolvedPivotLinks : [] });
  if (!pinnedItems.length) {
    list.innerHTML = '<p class="np-empty">Pin a found result to see pivot leads from its captured profile.</p>';
    return;
  }
  if (!computed.totalLeads && !computed.totalRejected) {
    list.innerHTML = '<p class="np-empty">No pivot leads in pinned profiles yet. Leads come only from captured profile links and bios.</p>';
    return;
  }
  const labels = { linked_handle: 'Linked handle', external_domain: 'External domain', bio_mention: 'Mentioned in bio' };
  list.innerHTML = `<p class="np-analyst-note">Vetted means you judged a lead worth probing, not that identity, existence, or same-person status is verified. Rarity is a spelling-pattern heuristic, not measured frequency.</p>
    ${computed.totalLeads > 20 ? `<p class="np-analyst-note">Showing 20 of ${computed.totalLeads} leads.</p>` : ''}
    ${computed.leads.map(lead => {
      const href = lead.url ? safeUrl(lead.url) : '#';
      const link = href !== '#' ? `<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">Open ${lead.kind === 'external_domain' ? 'domain' : 'profile'}</a>` : '';
      return `<article class="np-nextprobe-card">
        <strong>${escHtml(labels[lead.kind])}: ${escHtml(lead.handle ? `@${lead.handle}` : lead.domain)}</strong>
        ${lead.kind !== 'bio_mention' ? `<p>${lead.reciprocal ? 'reciprocally linked (rel=me verified)' : lead.sameAsBacklink ? 'sameAs backlink observed (unverified, could be anyone)' : lead.resolved ? 'linked from profile (unverified, could be anyone)' : 'link not resolved — unverified'}</p>` : ''}
        <p>${lead.vettingState === 'vetted' ? 'Vetted by you' : 'Unreviewed'}</p>
        ${lead.rarity ? `<p>${escHtml(({ distinctive: 'Distinctive', ordinary: 'Ordinary', common_looking: 'Common-looking' })[lead.rarity.category])} spelling — ${escHtml(lead.rarity.reasons.join(', '))}. Spelling heuristic only, not measured frequency.</p>` : ''}
        ${lead.reviewReason ? `<p>Review reason: ${escHtml(lead.reviewReason)}</p>` : ''}
        <ul>${lead.sources.map(source => {
          const provenance = source.provenance
            ? `${source.provenance.epistemicState} · ${source.provenance.schema} · ${source.provenance.host} · observed ${formatObservedAt(source.provenance.observedAt)}`
            : 'provenance unavailable — unverified clue';
          return `<li>from ${escHtml(source.pinLabel)} · ${escHtml(source.field)} · ${escHtml(provenance)}</li>`;
        }).join('')}</ul>
        ${lead.sourcesTruncated ? '<span>Additional sources omitted.</span>' : ''}
        <div class="np-analyst-actions">
          <button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="vetted">Mark vetted</button>
          <button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="rejected">Reject</button>
          ${lead.vettingState !== 'unreviewed' ? `<button type="button" data-pivot-review="${escHtml(lead.key)}" data-pivot-state="clear">Clear review</button>` : ''}
          ${lead.handle ? `<button type="button" data-pivot-probe="${escHtml(lead.handle)}">Probe @${escHtml(lead.handle)}</button>` : ''}
          ${link}
        </div>
      </article>`;
    }).join('')}
    ${computed.totalRejected ? `<details><summary>Rejected leads (${computed.totalRejected})</summary>
      ${computed.rejectedLeads.map(lead => `<article class="np-nextprobe-card">
        <strong>${escHtml(labels[lead.kind])}: ${escHtml(lead.handle ? `@${lead.handle}` : lead.domain)}</strong>
        <p>Rejected${lead.reviewReason ? `: ${escHtml(lead.reviewReason)}` : ''}</p>
        ${lead.rarity ? `<p>${escHtml(({ distinctive: 'Distinctive', ordinary: 'Ordinary', common_looking: 'Common-looking' })[lead.rarity.category])} spelling — ${escHtml(lead.rarity.reasons.join(', '))}. Spelling heuristic only, not measured frequency.</p>` : ''}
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
    list.innerHTML = '<p class="np-empty">Pin found results to compare their captured profile content.</p>';
    return;
  }
  if (computed.pinsConsidered < 2) {
    list.innerHTML = '<p class="np-empty">Pin at least two found profiles to compare content.</p>';
    return;
  }
  const notices = `${computed.totalClues > 50 ? '<p class="np-analyst-note">Showing 50 of ' + computed.totalClues + ' clues.</p>' : ''}
    ${computed.pinsTruncated ? '<p class="np-analyst-note">Comparison limited to the first 100 eligible pinned profiles.</p>' : ''}`;
  if (!computed.totalClues) {
    list.innerHTML = `${notices}<p class="np-empty">No shared content clues across pinned profiles yet.</p>`;
    return;
  }
  const labels = {
    image_hash_match: 'Same or near-same avatar image',
    same_picture_reference: 'Same picture reference',
    shared_bio_phrase: 'Shared bio phrase',
    shared_display_name: 'Shared display name',
    shared_location: 'Shared location',
    shared_hashtags: 'Shared hashtag',
    shared_bio_terms: 'Shared bio terms',
    default_picture_reference: 'Default-looking picture reference',
  };
  list.innerHTML = `${notices}
    ${computed.clues.map(clue => `<article class="np-nextprobe-card">
      <strong>${escHtml(labels[clue.kind])}</strong>
      <p>${escHtml(clue.detail)}</p>
      <ul>${clue.sources.map(source => {
        const provenance = source.provenance
          ? `${source.provenance.epistemicState} · ${source.provenance.schema} · ${source.provenance.host} · observed ${formatObservedAt(source.provenance.observedAt)}`
          : 'provenance unavailable — unverified clue';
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

async function resolvePivotLinks() {
  const button = $('npResolveLinks');
  const status = $('npResolveLinksStatus');
  if (!button || !status || button.disabled) return;
  const inputs = [];
  for (const pin of pinnedItems) {
    if (pin.status !== 'found' || ['excluded', 'rejected'].includes(pin.analystDisposition)) continue;
    const sourceUrl = httpsUrl(pin.url);
    const profile = normaliseProfile(pin.profile);
    if (!sourceUrl || !profile) continue;
    const bioUrls = (profile.bio || '').match(/https:\/\/[^\s<>"']+/gi) || [];
    for (const raw of [...profile.links, ...bioUrls.map(url => url.replace(/[).,;]+$/, ''))]) {
      const url = httpsUrl(raw);
      if (url && !inputs.some(item => item.url === url && item.sourceUrl === sourceUrl)) {
        inputs.push({ url, sourceUrl, handle: pin.username, sourceId: pin.sourceId, pinId: pin.localId });
      }
      if (inputs.length >= 12) break;
    }
    if (inputs.length >= 12) break;
  }
  if (!inputs.length) { status.textContent = 'No eligible public links to resolve.'; return; }
  button.disabled = true;
  status.textContent = 'Complete the security check to resolve links.';
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken) throw new Error('Security check failed or timed out.');
    status.textContent = 'Resolving public links…';
    const response = await fetch('/api/link-graph', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ links: inputs, cfToken }) });
    const data = await readApiResponse(response);
    if (!response.ok || !Array.isArray(data.results)) throw new Error(data.error || 'Unable to resolve links.');
    resolvedPivotLinks = data.results.map((result, index) => ({ ...result, pinId: inputs[index]?.pinId }));
    status.textContent = `Resolved ${data.results.filter(result => result.finalUrl).length} of ${inputs.length} links.`;
    renderPivotLeads();
  } catch (error) {
    status.textContent = `${error.message || 'Unable to resolve links.'} Please retry.`;
  } finally { button.disabled = false; }
}

async function compareAvatars() {
  const button = $('npCompareAvatars');
  const status = $('npCompareAvatarsStatus');
  if (!button || !status || button.disabled) return;
  const inputs = [];
  const groups = [];
  for (const pin of pinnedItems) {
    if (pin.status !== 'found' || ['excluded', 'rejected'].includes(pin.analystDisposition)) continue;
    const pictureUrl = httpsUrl(normaliseProfile(pin.profile)?.picture);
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
  if (!inputs.length) { status.textContent = 'No eligible public avatar images to compare.'; return; }
  button.disabled = true;
  status.textContent = 'Complete the security check to compare avatar images.';
  try {
    const cfToken = await acquireTurnstileToken('aux', 'turnstileContainerAux');
    if (!cfToken) throw new Error('Security check failed.');
    status.textContent = 'Comparing avatar images…';
    const response = await fetch('/api/avatar-hash', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: inputs, cfToken }) });
    const data = await readApiResponse(response);
    if (!response.ok || !Array.isArray(data.results) || data.results.length !== inputs.length) {
      throw new Error(data.error || 'Unable to compare avatar images.');
    }
    const counts = { compared: 0, matched: 0, defaultSuppressed: 0, lowInformation: 0, unsupported: 0, unavailable: 0 };
    const hashes = data.results.map(result => result && result.status === 'ok'
      && /^[0-9a-f]{16}$/.test(result.hash) && isIsoTimestamp(result.observedAt) ? result.hash : null);
    for (let index = 0; index < inputs.length; index++) {
      const result = data.results[index] || {};
      if (hashes[index]) {
        counts.compared++;
        if (hashes.some((hash, other) => other !== index && hash && avatarHashDistance(hashes[index], hash) <= 10)) counts.matched++;
      } else if (result.status === 'default_suppressed') counts.defaultSuppressed++;
      else if (result.status === 'low_information') counts.lowInformation++;
      else if (result.status === 'unsupported_format') counts.unsupported++;
      else counts.unavailable++;
      const reference = contentPictureReference(inputs[index].pictureUrl);
      for (const pin of groups[index].pins) {
        if (!pinnedItems.includes(pin) || httpsUrl(pin.url) !== inputs[index].sourceUrl
            || pin.status !== 'found' || ['excluded', 'rejected'].includes(pin.analystDisposition)
            || pin.username !== inputs[index].handle || pin.sourceId !== inputs[index].sourceId
            || httpsUrl(normaliseProfile(pin.profile)?.picture) !== inputs[index].pictureUrl) continue;
        if (hashes[index]) {
          pin.avatarHash = { hash: hashes[index], pictureReference: reference, observedAt: result.observedAt,
            width: result.width, height: result.height, format: result.format };
        } else delete pin.avatarHash;
        await pinStore.putPin(pin);
      }
    }
    status.textContent = `Compared ${counts.compared}; matched ${counts.matched}; default-suppressed ${counts.defaultSuppressed}; low-information ${counts.lowInformation}; unsupported ${counts.unsupported}; unavailable ${counts.unavailable}.`;
    renderContentClues();
  } catch (error) {
    status.textContent = error.message || 'Unable to compare avatar images.';
  } finally { button.disabled = false; }
}

function renderClusters() {
    const summaryEl = $('npClusterSummary');
    const listEl = $('npClusterList');
    const suggestionsEl = $('npClusterSuggestions');
    const dismissedEl = $('npClusterSuggestionDismissals');
    if (!summaryEl || typeof analystState === 'undefined') return;
    const summary = computeClusterSummary(pinnedItems, analystState.clusters);
    summaryEl.innerHTML = `<p>${summary.clusteredPinCount} pins in ${summary.distinctClusterCount} independence clusters (${summary.unclusteredPinCount} unclustered).</p>
      ${summary.singleClusterCorroboration ? '<p class="np-analyst-warning">All confirmed pins sit in a single independence cluster. Apparent corroboration may rest on one origin; treat it as one source until independence is established.</p>' : ''}
      ${summary.unclusteredConfirmed ? `<p class="np-analyst-note">${pinnedItems.filter(pin => pin.analystDisposition === 'confirmed' && !pin.analystCluster?.id).length} confirmed pin(s) have no independence cluster. Corroboration counts are incomplete until they are clustered or marked independent.</p>` : ''}`;
    if (listEl) {
      listEl.innerHTML = analystState.clusters.map(cluster => {
        const members = pinnedItems.filter(pin => pin.analystCluster?.id === cluster.id);
        return `<article class="np-cluster-card"><strong>${escHtml(cluster.label)}</strong>
          <span>${members.length} pin(s)</span>
          <ul>${members.map(pin => `<li>${escHtml(`${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`)}</li>`).join('')}</ul>
          <button type="button" data-cluster-rename="${escHtml(cluster.id)}">Rename</button></article>`;
      }).join('') || '<p class="np-empty">No clusters yet.</p>';
      listEl.querySelectorAll('[data-cluster-rename]').forEach(button => button.addEventListener('click', () => {
        const cluster = analystState.clusters.find(item => item.id === button.dataset.clusterRename);
        if (!cluster) return;
        const label = window.prompt('Cluster label:', cluster.label);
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
          ${item.mergesClusters ? '<p class="np-analyst-warning">Confirming this suggestion moves pins between existing clusters.</p>' : ''}
          <p class="np-analyst-note">Suggestion only — shared origin signals do not prove the same person or account. Confirm only if you judge these pins share an origin.</p>
          <label>Assign to <select data-suggestion-cluster="${escHtml(item.key)}">
            <option value="">Choose cluster</option>${analystState.clusters.map(cluster => `<option value="${escHtml(cluster.id)}">${escHtml(cluster.label)}</option>`).join('')}
            <option value="__new__">New cluster…</option></select></label>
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
          destination = window.prompt('New cluster label:') || '';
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
        const reason = window.prompt('Analyst note:');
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
    if (summaryEl) summaryEl.innerHTML = `<p>Handling: ${plan.localOnlyPins.length} local-only · ${plan.conditionsPins.length} with conditions · ${plan.shareableCount} shareable · ${plan.unmarkedCount} unmarked.</p>
      <p class="np-analyst-note">Unmarked does not mean cleared to share. CSV and scan JSON exports are not handling-checked.</p>`;
    if (checkpoint && checkpoint.dataset.exportKind && plan.requiresCheckpoint) {
      checkpoint.innerHTML = `<div role="group" aria-label="Export handling checkpoint">
        <p>${plan.localOnlyPins.length
          ? 'This export includes items marked local only. A full export contains them, marked.'
          : 'No local-only pins are currently marked; review any conditions and the unmarked count before export.'}
          A redacted export excludes local-only pins, their captures, and log entries about them. Free-text notes, requirement text, and hypothesis text are not scrubbed and may mention excluded items — review them before sharing. Markings are handling instructions, not encryption.</p>
        <ul>${state.caseHandling ? `<li>Case handling: ${escHtml(state.caseHandling)}</li>` : ''}
          ${plan.localOnlyPins.map(pin => `<li>Local only: ${escHtml(pin.label)}</li>`).join('')}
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
        const reason = window.prompt('Reason for changing case handling (required for restrictive markings or downgrades):') || '';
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

function updateNotepad() {
  const npPins     = $('npPins');
  const npPinCount = $('npPinCount');
  if (!npPins) return;
  if (typeof renderRequirement === 'function') renderRequirement();
  if (typeof renderAchWorksheet === 'function') renderAchWorksheet();
  if (typeof renderAnalystLog === 'function') renderAnalystLog();
  if (typeof renderPivotLeads === 'function') renderPivotLeads();
  if (typeof renderContentClues === 'function') renderContentClues();
  if (typeof renderNextProbe === 'function') renderNextProbe();
  if (typeof renderClusters === 'function') renderClusters();
  if (typeof renderHandling === 'function') renderHandling();
  const analystControlsEnabled = typeof ANALYST_AXES !== 'undefined'
    && typeof ANALYST_DISPOSITIONS !== 'undefined'
    && typeof sanitiseAnalystGrade === 'function';
  npPinCount.textContent = pinnedItems.length;
  if (!pinnedItems.length) {
    npPins.innerHTML = '<span class="np-empty">No pins yet — click 📌 on a result card</span>';
    const clearBtn = $('npClearSaved');
    const hasAnalystState = hasAnalystStateEntries();
    if (clearBtn) clearBtn.style.display = (Object.keys(captures).length || hasAnalystState) ? '' : 'none';
    renderCaptures();
    return;
  }
  npPins.innerHTML = pinnedItems.map((p, i) => {
    const profile = p.status === 'found' && p.profile ? normaliseProfile(p.profile) : null;
    const enrichment = profile && p.status === 'found' ? normaliseEnrichment(p.enrichment, profile) : null;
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
    if (typeof p.confidence === 'number') evidenceParts.push(`Confidence: ${Math.round(p.confidence * 100)}%`);
    if (Array.isArray(p.reasonCodes) && p.reasonCodes.length) evidenceParts.push(`Reasons: ${p.reasonCodes.join(', ')}`);
    if (p.evidence && p.evidence.checkedAt) evidenceParts.push(`Checked: ${p.evidence.checkedAt}`);
    const grade = analystControlsEnabled ? sanitiseAnalystGrade(p.analystGrade) : null;
    const clusterRef = analystControlsEnabled ? sanitiseAnalystClusterRef(p.analystCluster) : null;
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
    const axisLabels = {
      sourceReliability: 'Source reliability', observationCredibility: 'Observation credibility',
      samePersonProbability: 'Same-person probability', analyticalConfidence: 'Analytical confidence',
    };
    const summary = grade ? Object.keys(ANALYST_AXES).filter(axis => grade[axis])
      .map(axis => `${axisLabels[axis]}: ${displayValue(grade[axis])}`) : [];
    return `<div class="np-pin-item${disposition === 'excluded' ? ' np-analyst-excluded' : ''}">
      <div class="np-pin-row">
        <span class="np-pin-status ${escHtml(p.status)}">${escHtml(p.status)}</span>
        ${linkHtml}
        <button class="np-unpin" data-unpin-idx="${i}" title="Remove">✕</button>
      </div>
      ${profile ? profileBlockHtml(profile, enrichment, Object.prototype.hasOwnProperty.call(p, 'enrichment')) : ''}
      ${evidenceParts.length ? `<div class="np-pin-meta">${evidenceParts.map(escHtml).join(' · ')}</div>` : ''}
      ${disposition !== 'unreviewed' ? `<div class="np-analyst-note">Analyst disposition: ${escHtml(displayValue(disposition))}</div>` : ''}
      ${clusterRef ? `<span class="np-cluster-badge">${escHtml(clusterRef.label)}</span>` : ''}
      ${effectiveHandling ? `<span class="np-handling-badge${effectiveHandling === 'local_only' ? ' is-local-only' : ''}">${escHtml(handlingLabel)}</span>` : ''}
      ${summary.length ? `<div class="np-analyst-note">${summary.map(escHtml).join('<br>')}</div>` : ''}
      ${analystControlsEnabled ? `<div class="np-analyst-grade">
        ${Object.entries(ANALYST_AXES).map(([axis, values]) => `<label>${escHtml(axisLabels[axis])}
          <select data-grade-axis="${escHtml(axis)}" data-pin-idx="${i}">
            <option value="">Ungraded</option>
            ${values.map(value => `<option value="${escHtml(value)}"${grade && grade[axis] === value ? ' selected' : ''}>${escHtml(displayValue(value))}</option>`).join('')}
          </select></label>`).join('')}
      </div>
      <div class="np-analyst-grade np-analyst-markings">
        <label>Independence cluster
          <select data-pin-cluster="${i}">
            <option value="">No cluster</option>
            ${analystState.clusters.map(cluster => {
              const duplicateLabel = analystState.clusters.filter(item => item.label === cluster.label).length > 1;
              const count = pinnedItems.filter(item => item.analystCluster?.id === cluster.id).length;
              return `<option value="${escHtml(cluster.id)}"${clusterRef?.id === cluster.id ? ' selected' : ''}>${escHtml(cluster.label)} (${count} pins)${duplicateLabel ? ` · ${escHtml(cluster.id.slice(-6))}` : ''}</option>`;
            }).join('')}
            <option value="__new__">New cluster…</option>
          </select></label>
        <label>Handling marking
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
          showCaseWarning('Analyst action limit reached in this browser — export your case bundle before adding more.');
          updateNotepad();
          return;
        }
        const label = window.prompt('New independence cluster label:');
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
      const reason = window.prompt('Reason for changing pin handling (required for restrictive markings or downgrades):') || '';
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
        reason = window.prompt('Reason for this analyst disposition:');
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
      const text = window.prompt('Analyst note:');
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
        const pb = resultsGrid.querySelector(`.pin-btn[data-pin-name="${CSS.escape(removed.name)}"]`);
        if (pb) pb.classList.remove('pinned');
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
      <label>Diagnosticity<select data-ach-diagnosticity="${escHtml(id)}" aria-label="${escHtml(label)} diagnosticity"><option value="">Not rated</option>${ACH_DIAGNOSTICITY.map(v =>
        `<option value="${v}"${diagnosticity === v ? ' selected' : ''}>${escHtml(v.charAt(0).toUpperCase() + v.slice(1))}</option>`).join('')}</select></label></td></tr>`;
  }).join('');
  let html = '';
  if (!pinnedItems.length) html += '<p class="np-empty">Pin evidence first, then rate it against each hypothesis here.</p>';
  else html += `<p class="np-analyst-note">High means this evidence sits very differently with different hypotheses. Low means it fits most of them about equally.</p>
    <details><summary>Hypothesis meanings</summary><ul>${ACH_HYPOTHESIS_GLOSSES.map(item => `<li><strong>${escHtml(item.label)}:</strong> ${escHtml(item.gloss)}</li>`).join('')}</ul></details>
    <div class="np-analyst-log"><table><tbody>${pinRows}</tbody></table></div>
    <h4>Ratings summary</h4><p class="np-analyst-note">Counts of your ratings over pinned evidence. This is not a score and does not rank the hypotheses.</p>
    ${achSummaryHtml(ach)}`;
  html += `<details><summary>Notes on each hypothesis</summary>`;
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
      <details><summary>Basis pins</summary>${pinnedItems.map(pin => `<label><input type="checkbox" data-assumption-basis="${escHtml(item.id)}" value="${escHtml(ensurePinId(pin))}"${item.basisPinIds.includes(ensurePinId(pin)) ? ' checked' : ''}>${escHtml(pin.name || 'Source')}</label>`).join('')}</details>
      <button type="button" data-assumption-save="${escHtml(item.id)}">Save assumption</button>
      <button type="button" data-assumption-remove="${escHtml(item.id)}">Remove</button></div>`;
  }
  html += `<form class="np-analyst-form" id="npAchAssumptionForm"><label>Assumption<input name="text" maxlength="1000" required></label>
    <label>Note<input name="note" maxlength="1000"></label><label>Status<select name="status">${ACH_ASSUMPTION_STATUSES.map(v =>
      `<option value="${v}">${escHtml(v.charAt(0).toUpperCase() + v.slice(1))}</option>`).join('')}</select></label>
    <details><summary>Basis pins</summary>${pinnedItems.map(pin => `<label><input type="checkbox" name="basis" value="${escHtml(ensurePinId(pin))}">${escHtml(pin.name || 'Source')}</label>`).join('')}</details>
    <button type="submit">Add assumption</button></form></details>`;
  html += `<details><summary>Sensitivity</summary><p class="np-analyst-note">What would change if key evidence turned out to be wrong or was removed?</p>`;
  for (const item of ach.sensitivity) {
    html += `<div class="np-analyst-log-entry" data-sensitivity-entry="${escHtml(item.id)}">
      <label>What if<textarea maxlength="1000" data-sensitivity-text="${escHtml(item.id)}">${escHtml(item.text)}</textarea></label>
      <label>Outcome<select data-sensitivity-outcome="${escHtml(item.id)}">${ACH_SENSITIVITY_OUTCOMES.map(v =>
        `<option value="${v}"${item.outcome === v ? ' selected' : ''}>${escHtml(v.replace(/_/g, ' '))}</option>`).join('')}</select></label>
      <label>Target pin<select data-sensitivity-target="${escHtml(item.id)}"><option value="">None</option>${pinnedItems.map(pin =>
        `<option value="${escHtml(ensurePinId(pin))}"${item.targetPinId === ensurePinId(pin) ? ' selected' : ''}>${escHtml(pin.name || 'Source')}</option>`).join('')}</select></label>
      <label>Assumption<select data-sensitivity-assumption="${escHtml(item.id)}"><option value="">None</option>${ach.assumptions.map(a =>
        `<option value="${escHtml(a.id)}"${item.assumptionId === a.id ? ' selected' : ''}>${escHtml(a.text)}</option>`).join('')}</select></label>
      ${ACH_HYPOTHESES.map(h => `<label><input type="checkbox" data-sensitivity-affected="${escHtml(item.id)}" value="${h.id}"${item.affectedHypothesisIds.includes(h.id) ? ' checked' : ''}>${escHtml(h.label)}</label>`).join('')}
      <label>Note<input maxlength="1000" data-sensitivity-note="${escHtml(item.id)}" value="${escHtml(item.note)}"></label>
      <button type="button" data-sensitivity-save="${escHtml(item.id)}">Save sensitivity</button>
      <button type="button" data-sensitivity-remove="${escHtml(item.id)}">Remove</button></div>`;
  }
  html += `<form class="np-analyst-form" id="npAchSensitivityForm"><label>What if<input name="text" maxlength="1000" required></label>
    <label>Outcome<select name="outcome">${ACH_SENSITIVITY_OUTCOMES.map(v => `<option value="${v}">${escHtml(v.replace(/_/g, ' '))}</option>`).join('')}</select></label>
    <label>Target pin<select name="target"><option value="">None</option>${pinnedItems.map(pin => `<option value="${escHtml(ensurePinId(pin))}">${escHtml(pin.name || 'Source')}</option>`).join('')}</select></label>
    <label>Assumption<select name="assumption"><option value="">None</option>${ach.assumptions.map(a => `<option value="${escHtml(a.id)}">${escHtml(a.text)}</option>`).join('')}</select></label>
    ${ACH_HYPOTHESES.map(h => `<label><input type="checkbox" name="affected" value="${h.id}">${escHtml(h.label)}</label>`).join('')}
    <label>Note<input name="note" maxlength="1000"></label><button type="submit">Add sensitivity</button></form></details>`;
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
  btn.disabled = true;
  try {
    const res = await fetch('/api/capture/free', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: p.name, sourceId: p.sourceId, username: p.username }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error === 'free_capture_automatic_sources_only'
      ? 'Free capture covers automatic catalogue sources only; use paid capture for this pin.'
      : (data.error || 'Free capture failed.'));
    if (p.url) {
      captures[p.url] = { ...(captures[p.url] || {}), metadata: data.metadata };
      if (!captures[p.url].captureId) captures[p.url].captureId = localId('capture');
      const saved = await pinStore.putCapture(p.url, captures[p.url]);
      if (!saved || saved.ok === false) p.captureError = 'Capture was free, but it was not saved in this browser. Download important captures.';
    } else {
      ensurePinId(p);
      captures[p.localId] = { ...(captures[p.localId] || {}), metadata: data.metadata,
        captureId: p.captureId || localId('capture'), url: null };
      p.captureId = captures[p.localId].captureId;
      const saved = await pinStore.putCapture(p.localId, captures[p.localId]);
      if (!saved || saved.ok === false) p.captureError = 'Capture was free, but it was not saved in this browser.';
    }
    p.captureError = data.truncated ? 'Free capture truncated at 512 KiB.' : '';
    p.capturedMetadata = data.metadata;
  } catch (error) {
    p.captureError = error.message;
  } finally {
    btn.disabled = false;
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
    if (!config.prepaid?.enabled) throw new Error('Prepaid capture is not enabled yet.');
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
  if (c.screenshot && previewMime && validBase64(c.screenshot)) {
    body.insertAdjacentHTML('afterbegin',
      `<div class="meta-preview-screenshot">
        <img src="data:${previewMime};base64,${c.screenshot}" alt="Page screenshot" style="width:100%;border-radius:6px;margin-bottom:10px;">
       </div>`);
  }

  overlay.style.display = 'flex';
}

// Wire up preview modal close (runs once)
document.addEventListener('DOMContentLoaded', () => {
  const overlay = document.getElementById('metaPreviewOverlay');
  const closeBtn = document.getElementById('metaPreviewClose');
  if (overlay) {
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.style.display = 'none'; });
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', () => { if (overlay) overlay.style.display = 'none'; });
  }
});

function safeCaseUrl(value) {
  return safeUrl(value);
}

function caseExportFilename(title) {
  const slug = stripControls(title, 200)
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || 'case';
}

function sanitiseAnalystGrade(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const grade = {};
  for (const [axis, allowed] of Object.entries(ANALYST_AXES)) {
    grade[axis] = allowed.includes(value[axis]) ? value[axis] : null;
  }
  grade.gradedAt = isIsoTimestamp(value.gradedAt) ? value.gradedAt : null;
  return Object.keys(ANALYST_AXES).some(axis => grade[axis] !== null) ? grade : null;
}

function sanitiseAnalystRequirement(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const decision = typeof value.decision === 'string' ? stripControls(value.decision, 1000) : '';
  const stopCriteria = typeof value.stopCriteria === 'string' ? stripControls(value.stopCriteria, 2000) : '';
  let deadline = null;
  if (typeof value.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.deadline)) {
    const date = new Date(`${value.deadline}T00:00:00Z`);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.deadline) deadline = value.deadline;
  }
  if (!decision.trim() && !stopCriteria.trim() && !deadline) return null;
  return { decision, deadline, stopCriteria, updatedAt: isIsoTimestamp(value.updatedAt) ? value.updatedAt : null };
}

function emptyAchState() {
  return { ratings: {}, diagnosticity: {}, hypothesisNotes: {}, assumptions: [], sensitivity: [] };
}

function sanitiseAchRating(value) {
  return typeof value === 'string' && ACH_RATINGS.includes(value) ? value : null;
}

function sanitiseAchDiagnosticity(value) {
  return typeof value === 'string' && ACH_DIAGNOSTICITY.includes(value) ? value : null;
}

function sanitiseAchRatings(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let pinCount = 0;
  let cellCount = 0;
  for (const [rawPinId, rawCells] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(rawPinId)) continue;
    if (typeof rawPinId !== 'string') continue;
    const pinId = stripControls(rawPinId, 128).trim();
    if (!pinId || rawPinId.length > 128 || pinId.length > 128
        || !rawCells || typeof rawCells !== 'object' || Array.isArray(rawCells)) continue;
    const cells = {};
    for (const hypothesis of ACH_HYPOTHESES) {
      if (!Object.prototype.hasOwnProperty.call(rawCells, hypothesis.id)) continue;
      const rating = sanitiseAchRating(rawCells[hypothesis.id]);
      if (!rating || pinCount >= 200 || cellCount >= 1200) continue;
      cells[hypothesis.id] = rating;
      cellCount++;
    }
    if (Object.keys(cells).length) {
      out[pinId] = cells;
      pinCount++;
    }
  }
  return out;
}

function sanitiseAchDiagnosticityMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let count = 0;
  for (const [rawPinId, rawValue] of Object.entries(value)) {
    if (count >= 200 || ['__proto__', 'constructor', 'prototype'].includes(rawPinId)) continue;
    if (typeof rawPinId !== 'string' || rawPinId.length > 128) continue;
    const pinId = stripControls(rawPinId, 128).trim();
    const diagnosticity = sanitiseAchDiagnosticity(rawValue);
    if (pinId && diagnosticity) {
      out[pinId] = diagnosticity;
      count++;
    }
  }
  return out;
}

function sanitiseAchHypothesisNotes(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const hypothesis of ACH_HYPOTHESES) {
    if (typeof value[hypothesis.id] !== 'string') continue;
    const note = stripControls(value[hypothesis.id], 2000).trim().slice(0, 2000);
    if (note) out[hypothesis.id] = note;
  }
  return out;
}

function sanitiseAchAssumption(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || value.id.length > 128) return null;
  const id = stripControls(value.id, 128).trim();
  if (!id) return null;
  const text = typeof value.text === 'string' ? stripControls(value.text, 1000).trim().slice(0, 1000) : '';
  if (!text.trim()) return null;
  const seen = new Set();
  const basisPinIds = Array.isArray(value.basisPinIds) ? value.basisPinIds
    .map(id => typeof id === 'string' ? stripControls(id, 128).trim() : '')
    .filter(id => id && id.length <= 128 && !seen.has(id) && seen.add(id)).slice(0, 20) : [];
  return {
    id,
    text,
    basisPinIds,
    status: ACH_ASSUMPTION_STATUSES.includes(value.status) ? value.status : 'untested',
    note: typeof value.note === 'string' ? stripControls(value.note, 1000).trim().slice(0, 1000) : '',
  };
}

function sanitiseAchSensitivity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || value.id.length > 128) return null;
  const id = stripControls(value.id, 128).trim();
  const text = typeof value.text === 'string' ? stripControls(value.text, 1000).trim().slice(0, 1000) : '';
  if (!id || !text.trim()) return null;
  const affected = new Set();
  const affectedHypothesisIds = Array.isArray(value.affectedHypothesisIds)
    ? value.affectedHypothesisIds.filter(id => ACH_HYPOTHESES.some(h => h.id === id)
      && !affected.has(id) && affected.add(id)).slice(0, 6) : [];
  return {
    id,
    text,
    targetPinId: typeof value.targetPinId === 'string'
      ? (stripControls(value.targetPinId, 128).trim() || null) : null,
    assumptionId: typeof value.assumptionId === 'string'
      ? (stripControls(value.assumptionId, 128).trim() || null) : null,
    affectedHypothesisIds,
    outcome: ACH_SENSITIVITY_OUTCOMES.includes(value.outcome) ? value.outcome : 'unsure',
    note: typeof value.note === 'string' ? stripControls(value.note, 1000).trim().slice(0, 1000) : '',
  };
}

function sanitiseAchState(value) {
  const out = emptyAchState();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  out.ratings = sanitiseAchRatings(value.ratings);
  out.diagnosticity = sanitiseAchDiagnosticityMap(value.diagnosticity);
  out.hypothesisNotes = sanitiseAchHypothesisNotes(value.hypothesisNotes);
  if (Array.isArray(value.assumptions)) {
    const seen = new Set();
    for (const raw of value.assumptions) {
      const item = sanitiseAchAssumption(raw);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.assumptions.push(item);
        if (out.assumptions.length >= 50) break;
      }
    }
  }
  if (Array.isArray(value.sensitivity)) {
    const seen = new Set();
    for (const raw of value.sensitivity) {
      const item = sanitiseAchSensitivity(raw);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.sensitivity.push(item);
        if (out.sensitivity.length >= 50) break;
      }
    }
  }
  return out;
}

const ANALYST_HANDLING = Object.freeze(['shareable', 'share_with_conditions', 'local_only']);
const ANALYST_SOURCE_STATUSES = Object.freeze([
  'found', 'not_found', 'deleted', 'unknown', 'blocked', 'error',
  'timeout', 'skipped', 'auth_required', 'link',
]);
const CLUSTER_SUGGESTION_BASES = Object.freeze([
  'shared_host', 'shared_account_id', 'linked_account', 'profile_link',
]);
const ANALYST_CLUSTER_LIMIT = 100;
const NEXT_PROBE_TASK_LIMIT = 200;
const NEXT_PROBE_DISMISSAL_LIMIT = 200;
const CLUSTER_SUGGESTION_DISMISSAL_LIMIT = 200;
const PIVOT_LEAD_REVIEW_LIMIT = 200;

function sanitisePivotLeadReviews(value) {
  const records = new Map();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.key !== 'string' || item.key.length > 500
        || !['linked_handle', 'bio_mention', 'external_domain'].includes(item.kind)
        || !item.key.startsWith(`${item.kind}:`) || !['vetted', 'rejected'].includes(item.state)
        || !isIsoTimestamp(item.reviewedAt)) continue;
    const valuePart = item.key.slice(item.kind.length + 1);
    if (!(item.kind === 'external_domain' ? /^[a-z0-9.-]{1,253}$/ : /^[a-z0-9._-]{1,50}$/).test(valuePart)) continue;
    const label = typeof item.label === 'string' ? stripControls(item.label, 300).trim() : '';
    const reason = typeof item.reason === 'string' ? stripControls(item.reason, 1000).trim() : '';
    const expectedLabel = item.kind === 'external_domain' ? valuePart : `@${valuePart}`;
    if (label.toLowerCase() !== expectedLabel || (item.state === 'rejected' && !reason)) continue;
    const record = { key: item.key, kind: item.kind, label, state: item.state, reason,
      sourcePinIds: Array.isArray(item.sourcePinIds)
        ? item.sourcePinIds.filter(id => typeof id === 'string')
          .map(id => stripControls(id, 200).trim()).filter(Boolean).slice(0, 10) : [],
      reviewedAt: item.reviewedAt };
    const old = records.get(record.key);
    if (!old || Date.parse(record.reviewedAt) > Date.parse(old.reviewedAt)) records.set(record.key, record);
  }
  return [...records.values()].slice(0, PIVOT_LEAD_REVIEW_LIMIT);
}

function sanitiseAnalystHandling(value) {
  return ANALYST_HANDLING.includes(value) ? value : null;
}

function sanitiseHandlingPair(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const code = sanitiseAnalystHandling(value.code);
  if (!code) return null;
  const note = code === 'share_with_conditions' && typeof value.note === 'string'
    ? stripControls(value.note, 500).trim().slice(0, 500) : '';
  return { code, note };
}

function sanitiseAnalystClusterRef(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.id !== 'string' || typeof value.label !== 'string') return null;
  const id = stripControls(value.id, 200).trim();
  const label = stripControls(value.label, 120).trim();
  return id && label && !['__proto__', 'constructor', 'prototype'].includes(id)
    ? { id, label } : null;
}

function sanitiseClusterRegistry(value) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(value)) return out;
  for (const raw of value) {
    if (out.length >= ANALYST_CLUSTER_LIMIT) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || typeof raw.id !== 'string' || typeof raw.label !== 'string'
        || !isIsoTimestamp(raw.createdAt)) continue;
    const id = stripControls(raw.id, 200).trim();
    const label = stripControls(raw.label, 120).trim();
    if (!id || !label || ['__proto__', 'constructor', 'prototype'].includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label, createdAt: raw.createdAt,
      note: typeof raw.note === 'string' ? stripControls(raw.note, 500).trim().slice(0, 500) : '' });
  }
  return out;
}

function analystSourceKey(value) {
  if (!value || typeof value !== 'object') return '';
  if (typeof value.sourceId === 'string' && stripControls(value.sourceId, 200).trim()) {
    return stripControls(value.sourceId, 200).trim();
  }
  if (typeof value.sourceKey === 'string' && stripControls(value.sourceKey, 200).trim()) {
    return stripControls(value.sourceKey, 200).trim();
  }
  const name = typeof value.name === 'string' ? stripControls(value.name, 200).trim().toLowerCase() : '';
  return name ? `name:${name}` : '';
}

function normaliseProbeUsername(value) {
  return typeof value === 'string' ? stripControls(value, 100).trim().toLowerCase().slice(0, 100) : '';
}

function nextProbeKey(username, sourceKey) {
  return `${normaliseProbeUsername(username)}|${stripControls(sourceKey, 200).trim()}`;
}

function sanitiseNextProbeTasks(value) {
  const out = [];
  const byId = new Map();
  if (!Array.isArray(value)) return out;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = typeof raw.id === 'string' ? stripControls(raw.id, 200).trim() : '';
    const sourceKey = analystSourceKey(raw);
    const username = normaliseProbeUsername(raw.username);
    const key = nextProbeKey(username, sourceKey);
    if (!id || !sourceKey || !username || (raw.key && raw.key !== key)) continue;
    const status = typeof raw.status === 'string' ? stripControls(raw.status, 50).trim() : '';
    if (!ANALYST_SOURCE_STATUSES.includes(status)) continue;
    const item = {
      id, key, sourceKey, username,
      label: typeof raw.label === 'string' ? stripControls(raw.label, 300).trim() : '',
      category: typeof raw.category === 'string' ? stripControls(raw.category, 100).trim() : '',
      status,
      url: typeof raw.url === 'string' && safeUrl(raw.url) !== '#' ? safeUrl(raw.url) : '',
      reason: typeof raw.reason === 'string' ? stripControls(raw.reason, 1000).trim() : '',
      createdAt: isIsoTimestamp(raw.createdAt) ? raw.createdAt : null,
      doneAt: raw.doneAt === null || raw.doneAt === undefined ? null
        : (isIsoTimestamp(raw.doneAt) ? raw.doneAt : null),
      updatedAt: isIsoTimestamp(raw.updatedAt) ? raw.updatedAt : null,
    };
    if (!item.label || !item.createdAt) continue;
    const previous = byId.get(id);
    if (!previous || Date.parse(item.updatedAt || item.createdAt) > Date.parse(previous.updatedAt || previous.createdAt)) {
      byId.set(id, item);
    }
  }
  return [...byId.values()].slice(0, NEXT_PROBE_TASK_LIMIT);
}

function sanitiseNextProbeDismissals(value) {
  return sanitiseDatedKeyRecords(value, NEXT_PROBE_DISMISSAL_LIMIT, 'dismissedAt',
    raw => {
      const sourceKey = analystSourceKey(raw);
      const username = normaliseProbeUsername(raw.username);
      const key = nextProbeKey(username, sourceKey);
      if (!sourceKey || !username || raw.key !== key) return null;
      return {
        key, sourceKey, username,
        label: typeof raw.label === 'string' ? stripControls(raw.label, 300).trim() : '',
        reason: typeof raw.reason === 'string' ? stripControls(raw.reason, 1000).trim() : '',
        dismissedAt: raw.dismissedAt,
        restoredAt: raw.restoredAt == null ? null : (isIsoTimestamp(raw.restoredAt) ? raw.restoredAt : null),
      };
    });
}

function sanitiseClusterSuggestionDismissals(value) {
  return sanitiseDatedKeyRecords(value, CLUSTER_SUGGESTION_DISMISSAL_LIMIT, 'dismissedAt',
    raw => {
      if (typeof raw.key !== 'string' || !raw.key || !CLUSTER_SUGGESTION_BASES.includes(raw.basis)) return null;
      return {
        key: stripControls(raw.key, 500000).trim(),
        basis: stripControls(raw.basis, 50).trim(),
        dismissedAt: raw.dismissedAt,
        restoredAt: raw.restoredAt == null ? null : (isIsoTimestamp(raw.restoredAt) ? raw.restoredAt : null),
      };
    });
}

function sanitiseDatedKeyRecords(value, limit, timestampKey, cleanRecord) {
  const byKey = new Map();
  if (!Array.isArray(value)) return [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isIsoTimestamp(raw[timestampKey])) continue;
    const item = cleanRecord(raw);
    if (!item || !item.key) continue;
    const currentTime = Math.max(Date.parse(item.dismissedAt || '') || 0, Date.parse(item.restoredAt || '') || 0);
    const existing = byKey.get(item.key);
    const existingTime = existing
      ? Math.max(Date.parse(existing.dismissedAt || '') || 0, Date.parse(existing.restoredAt || '') || 0) : -Infinity;
    if (!existing || currentTime > existingTime) byKey.set(item.key, item);
  }
  return [...byKey.values()].slice(0, limit);
}

function sanitiseAnalystAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !ANALYST_ACTION_TYPES.includes(value.type) || !isIsoTimestamp(value.at)) return null;
  const id = typeof value.id === 'string' ? stripControls(value.id, 200).trim() : '';
  if (!id) return null;
  const achTypes = ['ach_rating_set', 'ach_diagnosticity_set', 'ach_hypothesis_note_set',
    'ach_assumption_added', 'ach_assumption_updated', 'ach_assumption_removed',
    'ach_sensitivity_added', 'ach_sensitivity_updated', 'ach_sensitivity_removed', 'ach_cleared'];
  if (achTypes.includes(value.type)) {
    const action = {
      id, at: value.at, type: value.type,
      targetPinId: typeof value.targetPinId === 'string'
        ? (stripControls(value.targetPinId, 128).trim() || null) : null,
      targetLabel: typeof value.targetLabel === 'string' ? stripControls(value.targetLabel, 300).trim() : '',
      reason: typeof value.reason === 'string' ? stripControls(value.reason, 1000).trim() : '',
      field: null, prev: null, next: null, reverts: null,
      hypothesisId: ACH_HYPOTHESES.some(h => h.id === value.hypothesisId) ? value.hypothesisId : null,
      assumptionId: typeof value.assumptionId === 'string'
        ? (stripControls(value.assumptionId, 128).trim() || null) : null,
      sensitivityId: typeof value.sensitivityId === 'string'
        ? (stripControls(value.sensitivityId, 128).trim() || null) : null,
    };
    if (value.type === 'ach_rating_set') {
      action.before = sanitiseAchRating(value.before);
      action.after = sanitiseAchRating(value.after);
      if ((value.targetPinId !== null && !action.targetPinId) || !action.hypothesisId
          || (value.before !== null && action.before === null)
          || (value.after !== null && action.after === null)) return null;
    } else if (value.type === 'ach_diagnosticity_set') {
      if (value.before !== null && !ACH_DIAGNOSTICITY.includes(value.before)) return null;
      if (value.after !== null && !ACH_DIAGNOSTICITY.includes(value.after)) return null;
      action.before = value.before === null ? null : value.before;
      action.after = value.after === null ? null : value.after;
      if (value.targetPinId !== null && (!action.targetPinId || action.targetPinId.length > 128)) return null;
    } else if (value.type === 'ach_hypothesis_note_set') {
      action.before = typeof value.before === 'string' ? stripControls(value.before, 2000).trim() : '';
      action.after = typeof value.after === 'string' ? stripControls(value.after, 2000).trim() : '';
      if (!action.hypothesisId) return null;
    } else if (value.type === 'ach_assumption_added' || value.type === 'ach_assumption_updated') {
      action.after = sanitiseAchAssumption(value.after);
      if (!action.after || !action.assumptionId) return null;
      action.before = value.type === 'ach_assumption_updated' ? sanitiseAchAssumption(value.before) : null;
      if (value.type === 'ach_assumption_updated' && (!action.before || action.before.id !== action.assumptionId)) return null;
    } else if (value.type === 'ach_assumption_removed') {
      action.before = sanitiseAchAssumption(value.before);
      action.unlinkedSensitivityIds = Array.isArray(value.unlinkedSensitivityIds)
        ? value.unlinkedSensitivityIds.filter(id => typeof id === 'string')
          .map(id => stripControls(id, 128).trim()).filter(Boolean).slice(0, 50) : [];
      if (!action.before || !action.assumptionId) return null;
    } else if (value.type === 'ach_sensitivity_added' || value.type === 'ach_sensitivity_updated') {
      action.after = sanitiseAchSensitivity(value.after);
      if (!action.after || !action.sensitivityId) return null;
      action.before = value.type === 'ach_sensitivity_updated' ? sanitiseAchSensitivity(value.before) : null;
      if (value.type === 'ach_sensitivity_updated' && (!action.before || action.before.id !== action.sensitivityId)) return null;
    } else if (value.type === 'ach_sensitivity_removed') {
      action.before = sanitiseAchSensitivity(value.before);
      if (!action.before || !action.sensitivityId) return null;
    } else if (value.type === 'ach_cleared') {
      action.beforeOmitted = value.beforeOmitted === true;
      action.before = action.beforeOmitted ? null : sanitiseAchState(value.before);
      if (!action.beforeOmitted && !action.before) return null;
    }
    return action;
  }
  const field = ['disposition', 'grade', 'requirement', 'cluster', 'handling',
    'case_handling', 'next_probe', 'pivot_lead'].includes(value.field)
    ? value.field : null;
  const cleanValue = item => {
    if (field === 'disposition') return ANALYST_DISPOSITIONS.includes(item) ? item : null;
    if (field === 'grade') return sanitiseAnalystGrade(item);
    if (field === 'requirement') return sanitiseAnalystRequirement(item);
    if (field === 'cluster') return sanitiseAnalystClusterRef(item);
    if (field === 'handling' || field === 'case_handling') return sanitiseHandlingPair(item);
    if (field === 'next_probe') {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string'
          || !['tasked', 'dismissed', 'restored', 'done', 'open', null].includes(item.state)) return null;
      return { key: stripControls(item.key, 500000).trim(), state: item.state };
    }
    if (field === 'pivot_lead') {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string'
          || !['vetted', 'rejected', null].includes(item.state)) return null;
      return { key: stripControls(item.key, 500).trim(), state: item.state };
    }
    return null;
  };
  const action = {
    id, at: value.at, type: value.type,
    targetPinId: typeof value.targetPinId === 'string' ? stripControls(value.targetPinId, 200) || null : null,
    targetLabel: typeof value.targetLabel === 'string' ? stripControls(value.targetLabel, 300) : '',
    reason: typeof value.reason === 'string' ? stripControls(value.reason, 1000) : '',
    field, prev: cleanValue(value.prev), next: cleanValue(value.next),
    achFieldKey: typeof value.achFieldKey === 'string' ? stripControls(value.achFieldKey, 300) : null,
    achHypothesisId: typeof value.achHypothesisId === 'string'
      && ACH_HYPOTHESES.some(h => h.id === value.achHypothesisId) ? value.achHypothesisId : null,
    reverts: value.type === 'revert' && typeof value.reverts === 'string'
      ? stripControls(value.reverts, 200) || null : null,
  };
  if (field === 'pivot_lead') {
    action.beforeReview = sanitisePivotLeadReviews(value.beforeReview ? [value.beforeReview] : [])[0] || null;
    action.afterReview = sanitisePivotLeadReviews(value.afterReview ? [value.afterReview] : [])[0] || null;
  }
  return action;
}

function sanitiseAnalystState(value) {
  if (value !== null && value !== undefined) {
    if (typeof value !== 'object' || Array.isArray(value) ||
        ![1, 2, 3].includes(value.analystVersion)) {
      return emptyAnalystState();
    }
  }
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const seen = new Set();
  const actions = (Array.isArray(source.actions) ? source.actions : [])
    .map(sanitiseAnalystAction).filter(action => {
      if (!action || seen.has(action.id)) return false;
      seen.add(action.id);
      return true;
    });
  actions.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    analystVersion: 3, requirement: sanitiseAnalystRequirement(source.requirement),
    actions: actions.slice(-ANALYST_MAX_ACTIONS), ach: sanitiseAchState(source.ach),
    caseHandling: sanitiseAnalystHandling(source.caseHandling),
    caseHandlingNote: source.caseHandling === 'share_with_conditions'
      ? (typeof source.caseHandlingNote === 'string' ? stripControls(source.caseHandlingNote, 500).trim().slice(0, 500) : '') : '',
    clusters: sanitiseClusterRegistry(source.clusters),
    nextProbeTasks: sanitiseNextProbeTasks(source.nextProbeTasks),
    nextProbeDismissals: sanitiseNextProbeDismissals(source.nextProbeDismissals),
    clusterSuggestionDismissals: sanitiseClusterSuggestionDismissals(source.clusterSuggestionDismissals),
    pivotLeadReviews: sanitisePivotLeadReviews(source.pivotLeadReviews),
  };
}

function emptyAnalystState() {
  return { analystVersion: 3, requirement: null, actions: [], ach: emptyAchState(),
    caseHandling: null, caseHandlingNote: '', clusters: [], nextProbeTasks: [],
    nextProbeDismissals: [], clusterSuggestionDismissals: [], pivotLeadReviews: [] };
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function computeNextProbeRecommendations(input = {}) {
  const results = Array.isArray(input.results) ? input.results : [];
  const manualResults = Array.isArray(input.manualResults) ? input.manualResults : [];
  const pins = Array.isArray(input.pins) ? input.pins : [];
  const state = sanitiseAnalystState(input.analystState);
  const username = normaliseProbeUsername(input.username);
  if ((!results.length && !manualResults.length) || !username) {
    return { recommendations: [], totalCandidates: 0 };
  }
  const alreadyPinned = candidate => pins.some(pin => {
    if (candidate.sourceId && pin.sourceId) return candidate.sourceId === pin.sourceId;
    const candidateName = typeof candidate.name === 'string' ? candidate.name.trim().toLowerCase() : '';
    const pinName = typeof pin.name === 'string' ? pin.name.trim().toLowerCase() : '';
    if (candidateName && pinName) return candidateName === pinName;
    return Boolean(candidate.url && pin.url && candidate.url === pin.url);
  });
  const candidates = new Map();
  const add = (item, manual) => {
    if (!item || typeof item !== 'object' || !['unknown', 'blocked'].includes(item.status)) return;
    const name = typeof item.name === 'string' ? stripControls(item.name, 300).trim() : '';
    const sourceKey = analystSourceKey(item);
    if (!name || !sourceKey || alreadyPinned(item)) return;
    const key = nextProbeKey(username, sourceKey);
    if (state.nextProbeDismissals.some(record => record.key === key && record.restoredAt === null)) return;
    if (state.nextProbeTasks.some(task => task.key === key && !task.doneAt)) return;
    const existing = candidates.get(sourceKey);
    if (existing) {
      existing.inManualList ||= manual;
      if (manual) {
        const resultStatus = existing.resultStatus;
        existing.name = name;
        existing.category = typeof item.category === 'string' ? stripControls(item.category, 100).trim() : '';
        existing.status = item.status;
        existing.url = typeof item.url === 'string' && safeUrl(item.url) !== '#' ? safeUrl(item.url) : '';
        existing.manualResult = true;
        if (resultStatus !== item.status) {
          existing.extraReason = `Also listed with status ${resultStatus}.`;
        }
      } else {
        existing.resultStatus = item.status;
        if (existing.manualResult && existing.status !== item.status) {
          existing.extraReason = `Also listed with status ${item.status}.`;
        }
      }
      return;
    }
    candidates.set(sourceKey, {
      key, sourceKey, name,
      category: typeof item.category === 'string' ? stripControls(item.category, 100).trim() : '',
      status: item.status,
      url: typeof item.url === 'string' && safeUrl(item.url) !== '#' ? safeUrl(item.url) : '',
      resultStatus: item.status, manualResult: manual, inManualList: manual,
    });
  };
  manualResults.forEach(item => add(item, true));
  results.forEach(item => add(item, false));
  const candidateList = [...candidates.values()];
  const graded = pin => {
    const grade = sanitiseAnalystGrade(pin.analystGrade);
    return Boolean(grade && Object.keys(ANALYST_AXES).some(axis => grade[axis]));
  };
  const hasAnyRating = Object.values(state.ach.ratings).some(cells =>
    cells && Object.values(cells).some(Boolean));
  const ranked = candidateList.map(candidate => {
    let points = 30;
    const reasons = [candidate.status === 'blocked'
      ? 'Automatic check was blocked. A manual check may resolve it.'
      : 'Automatic check could not decide (unknown). A manual check may resolve it.'];
    if (candidate.extraReason) reasons.push(candidate.extraReason);
    const categoryPins = pins.filter(pin => pin.category === candidate.category);
    const confirmedPins = categoryPins.filter(pin => pin.analystDisposition === 'confirmed');
    const foundPins = categoryPins.filter(pin => pin.status === 'found');
    const gradedPins = categoryPins.filter(graded);
    if (confirmedPins.length) {
      points += 25;
      reasons.push(`Category '${candidate.category}' already has confirmed pin(s); this source could corroborate or contradict them.`);
    } else if (!foundPins.length) {
      points += 20;
      reasons.push(`No confirmed or found pin yet in category '${candidate.category}'; this would open a new category.`);
    } else if (gradedPins.length) {
      points += 10;
      reasons.push(`Category '${candidate.category}' has graded pin(s) under review but none confirmed.`);
    }
    const categoryHasRating = categoryPins.some(pin => {
      const cells = state.ach.ratings[pin.localId];
      return cells && Object.values(cells).some(Boolean);
    });
    if (hasAnyRating && !categoryHasRating) {
      points += 15;
      reasons.push(`Open hypotheses have no rated evidence in category '${candidate.category}' yet; a result here could help discriminate between them.`);
    }
    return { ...candidate, points, reasons };
  });
  ranked.sort((a, b) => b.points - a.points
    || compareCodeUnits(a.category, b.category)
    || compareCodeUnits(a.name, b.name)
    || compareCodeUnits(a.sourceKey, b.sourceKey));
  return {
    recommendations: ranked.slice(0, 10).map(({ key, sourceKey, name, category, status, url, reasons }) =>
      ({ key, sourceKey, name, category, status, url, reasons })),
    totalCandidates: ranked.length,
  };
}

function computeClusterSummary(pins, clusters) {
  const list = Array.isArray(pins) ? pins : [];
  const registry = sanitiseClusterRegistry(clusters);
  const rows = registry.map(cluster => {
    const members = list.filter(pin => pin.analystCluster?.id === cluster.id);
    const dispositionCounts = { confirmed: 0, rejected: 0, excluded: 0, unreviewed: 0 };
    const categories = new Set();
    for (const pin of members) {
      const disposition = ANALYST_DISPOSITIONS.includes(pin.analystDisposition)
        ? pin.analystDisposition : 'unreviewed';
      dispositionCounts[disposition]++;
      if (typeof pin.category === 'string' && pin.category) categories.add(pin.category);
    }
    return { id: cluster.id, label: cluster.label, pinCount: members.length,
      dispositionCounts, categories: [...categories].sort(compareCodeUnits) };
  });
  const confirmed = list.filter(pin => pin.analystDisposition === 'confirmed');
  const clusteredConfirmed = confirmed.filter(pin => pin.analystCluster?.id);
  const clusterIds = new Set(clusteredConfirmed.map(pin => pin.analystCluster.id));
  return {
    distinctClusterCount: rows.filter(row => row.pinCount > 0).length,
    clusteredPinCount: list.filter(pin => pin.analystCluster?.id).length,
    unclusteredPinCount: list.filter(pin => !pin.analystCluster?.id).length,
    clusters: rows,
    largestClusterSize: rows.reduce((largest, row) => Math.max(largest, row.pinCount), 0),
    singleClusterCorroboration: confirmed.length >= 3 && clusteredConfirmed.length === confirmed.length && clusterIds.size === 1,
    unclusteredConfirmed: confirmed.some(pin => !pin.analystCluster?.id),
  };
}

function clusterSuggestionKey(basis, pins) {
  const keys = (Array.isArray(pins) ? pins : []).map(pin =>
    analystSourceKey(pin) || (typeof pin.localId === 'string' ? stripControls(pin.localId, 200) : ''))
    .filter(Boolean).sort(compareCodeUnits);
  return `${basis}|${keys.join(',')}`;
}

function computeClusterSuggestions(pins, analystStateValue) {
  const list = Array.isArray(pins) ? pins : [];
  const state = sanitiseAnalystState(analystStateValue);
  const groups = [];
  const addGroup = (basis, detail, members) => {
    const unique = [...new Map(members.map(pin => [pin.localId, pin])).values()];
    if (unique.length < 2) return;
    const assigned = unique.map(pin => pin.analystCluster?.id || null);
    if (assigned.every(id => id && id === assigned[0])) return;
    const key = clusterSuggestionKey(basis, unique);
    const dismissal = state.clusterSuggestionDismissals.find(item => item.key === key);
    if (dismissal && dismissal.restoredAt === null) return;
    groups.push({
      key, basis, detail, pinIds: unique.map(pin => pin.localId),
      pinLabels: unique.map(pin => `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`),
      mergesClusters: new Set(assigned.filter(Boolean)).size > 1,
    });
  };
  const byHost = new Map();
  const byAccount = new Map();
  for (const pin of list) {
    try {
      const host = new URL(pin.url).hostname.toLowerCase();
      if (host) {
        if (!byHost.has(host)) byHost.set(host, []);
        byHost.get(host).push(pin);
      }
    } catch (_) {}
    const accountId = pin.profile?.accountId;
    const source = (typeof pin.sourceId === 'string' && pin.sourceId.trim())
      || (typeof pin.name === 'string' && pin.name.trim()) || '';
    if (source && typeof accountId === 'string' && accountId.trim()) {
      const key = JSON.stringify([source.toLowerCase(), accountId.trim()]);
      if (!byAccount.has(key)) byAccount.set(key, []);
      byAccount.get(key).push(pin);
    }
  }
  for (const [host, members] of byHost) addGroup('shared_host', `Same host: ${host}`, members);
  for (const members of byAccount.values()) {
    if (members.length > 1) {
      const sourceNames = [...new Set(members.map(pin => pin.name || pin.sourceId || 'source'))];
      addGroup('shared_account_id', `Same account ID on ${sourceNames.join(', ')}`, members);
    }
  }
  const label = pin => `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`;
  for (const pin of list) {
    const links = linkedAccountsFor(pin.profile?.links || []);
    for (const account of links) {
      const other = list.find(candidate => candidate !== pin
        && candidate.name === account.site && candidate.username === account.username);
      if (other) addGroup('linked_account', `${label(pin)} lists ${label(other)} as a linked account`, [pin, other]);
    }
    for (const link of pin.profile?.links || []) {
      let linked;
      try { linked = new URL(link); } catch (_) { continue; }
      const linkedUsername = linked.pathname.split('/').filter(Boolean).pop() || '';
      for (const other of list) {
        if (other === pin || !other.url) continue;
        let target;
        try { target = new URL(other.url); } catch (_) { continue; }
        const targetUsername = target.pathname.split('/').filter(Boolean).pop() || '';
        if (linked.hostname.toLowerCase() === target.hostname.toLowerCase()
            && linkedUsername && targetUsername && linkedUsername === targetUsername
            && (!other.username || linkedUsername === other.username)) {
          addGroup('profile_link', `${label(pin)} links to ${label(other)}`, [pin, other]);
        }
      }
    }
  }
  const unique = new Map();
  for (const suggestion of groups) {
    const existing = unique.get(suggestion.key);
    if (!existing) unique.set(suggestion.key, suggestion);
    else if (!existing.detail.includes(suggestion.detail)) existing.detail += `; ${suggestion.detail}`;
  }
  return [...unique.values()];
}

function assessHandleRarity(handle) {
  if (typeof handle !== 'string' || !/^[A-Za-z0-9._-]{1,50}$/.test(handle)) {
    return { category: 'ordinary', reasons: [] };
  }
  const text = handle.toLowerCase();
  const letters = text.replace(/[^a-z]/g, '');
  const hasDigit = /\d/.test(text);
  const hasSeparator = /[._-]/.test(text);
  const lettersOnly = /^[a-z]+$/.test(text);
  const vowelRatio = letters.length ? (letters.match(/[aeiou]/g) || []).length / letters.length : 0;
  const suffix = /^([a-z]+)\d{1,4}$/.exec(text);
  const repeated = /(.)\1{2}/.test(text);
  const reasons = [];
  if (text.length >= 12) reasons.push(`${text.length} characters`);
  if (text.length >= 9 && (hasDigit || hasSeparator)) reasons.push(`${text.length} characters with ${hasDigit ? 'digits' : 'separators'}`);
  if (hasDigit && hasSeparator) reasons.push('mixes digits and separators');
  if (letters.length && vowelRatio <= 0.2 && text.length >= 7) reasons.push('unusual letter pattern');
  if (reasons.length) return { category: 'distinctive', reasons };
  if (text.length <= 6 && lettersOnly) reasons.push('short, letters only');
  if (suffix && suffix[1].length <= 8) reasons.push('common name-plus-digits pattern');
  if (text.length <= 8 && lettersOnly && vowelRatio >= 0.3 && vowelRatio <= 0.6) reasons.push('letters only with a balanced vowel pattern');
  if (reasons.length) return { category: 'common_looking', reasons };
  reasons.push(`${text.length} characters`);
  if (hasDigit) reasons.push('contains digits');
  if (hasSeparator) reasons.push('contains separators');
  if (lettersOnly) reasons.push('letters only');
  if (repeated) reasons.push('repeated character');
  return { category: 'ordinary', reasons };
}

function computePivotLeads(pins, options = {}) {
  const leads = new Map();
  const sourcePins = new Map();
  const sourceKeys = new Map();
  const sourceUrls = new Map();
  const mentions = [];
  const current = typeof options.currentUsername === 'string' ? options.currentUsername.toLowerCase() : '';
  const add = (kind, value, source) => {
    const key = `${kind}:${(value.handle || value.domain).toLowerCase()}`;
    if (!leads.has(key)) {
      leads.set(key, { key, kind, clueKind: kind === 'bio_mention' ? 'handle_lead' : 'profile_link',
        ...value, epistemicState: 'inferred', vettingState: 'unreviewed', reviewReason: '',
        rarity: value.handle ? assessHandleRarity(value.handle) : null, verdictContribution: 'none', sources: [] });
      sourcePins.set(key, new Set());
      sourceKeys.set(key, new Set());
      sourceUrls.set(key, []);
    }
    const lead = leads.get(key);
    if (value.url) sourceUrls.get(key).push({ pinId: source.pinId, url: value.url });
    const identities = sourcePins.get(key);
    identities.add(source.pinId);
    const sources = sourceKeys.get(key);
    const sourceKey = JSON.stringify([source.pinId, source.field]);
    if (!sources.has(sourceKey)) {
      sources.add(sourceKey);
      if (lead.sources.length < 10) lead.sources.push(source);
      else lead.sourcesTruncated = true;
    }
    if (kind === 'external_domain' && identities.size >= 2) lead.clueKind = 'shared_link';
  };
  for (const [index, pin] of (Array.isArray(pins) ? pins : []).entries()) {
    if (!pin || pin.status !== 'found' || pin.analystDisposition === 'excluded' || pin.analystDisposition === 'rejected') continue;
    if (!pin.profile) continue;
    if (Array.isArray(pin.profile?.links) && pin.profile.links.length > 12) continue;
    const profile = normaliseProfile(pin.profile);
    if (!profile) continue;
    const enrichment = normaliseEnrichment(pin.enrichment, profile);
    const source = field => {
      const p = enrichment?.fields?.[field]?.provenance;
      return { pinId: pin.localId || `pin-${index}`, pinLabel: stripControls(`${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`),
        field, provenance: p ? { epistemicState: p.epistemicState, schema: p.schema, host: p.source.host, observedAt: p.observedAt } : null };
    };
    const own = typeof pin.username === 'string' ? pin.username.toLowerCase() : '';
    const validHandle = handle => typeof handle === 'string' && /^[A-Za-z0-9._-]{1,50}$/.test(handle)
      && handle.toLowerCase() !== own && handle.toLowerCase() !== current;
    const linkedHere = new Set();
    let ownHost = '';
    try { ownHost = new URL(pin.url).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) {}
    const considerUrl = (raw, field) => {
      const url = httpsUrl(raw);
      if (!url || safeUrl(url) === '#') return;
      const matches = linkedAccountsFor([url]);
      if (matches.length) {
        for (const account of matches) {
          if (!validHandle(account.username)) continue;
          linkedHere.add(account.username.toLowerCase());
          add('linked_handle', { handle: account.username, site: account.site, url }, source(field));
        }
        return;
      }
      const domain = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
      if (domain && domain !== ownHost) add('external_domain', { domain, url }, source(field));
    };
    for (const url of profile.links) considerUrl(url, 'links');
    const bio = profile.bio || '';
    if (/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(bio)) continue;
    const urls = bio.match(/https:\/\/[^\s<>"']+/gi) || [];
    for (const url of urls.slice(0, 12)) considerUrl(url.replace(/[).,;]+$/, ''), 'bio');
    const re = /(?:^|[\s(])@([A-Za-z0-9._-]{2,50})(?![A-Za-z0-9._-])/g;
    for (const match of bio.matchAll(re)) {
      const handle = match[1].replace(/[._-]+$/, '');
      if (handle.length < 2 || /^\d+$/.test(handle) || !validHandle(handle) || linkedHere.has(handle.toLowerCase())) continue;
      mentions.push({ handle, source: source('bio') });
    }
  }
  for (const mention of mentions) {
    const linked = leads.get(`linked_handle:${mention.handle.toLowerCase()}`);
    if (linked) add('linked_handle', { handle: linked.handle, site: linked.site, url: linked.url }, mention.source);
    else add('bio_mention', { handle: mention.handle }, mention.source);
  }
  for (const result of Array.isArray(options.resolved) ? options.resolved : []) {
    const pin = (Array.isArray(pins) ? pins : []).find(item => item.localId === result.pinId && item.status === 'found' &&
      !['excluded', 'rejected'].includes(item.analystDisposition) && httpsUrl(item.url) === result.sourceUrl);
    if (!pin) continue;
    const source = { pinId: pin.localId, pinLabel: stripControls(`${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}`),
      field: 'resolved link', provenance: null };
    const normaliseLink = raw => {
      try {
        const url = new URL(httpsUrl(raw));
        return { host: url.hostname.toLowerCase().replace(/^www\./, ''), port: url.port,
          path: url.pathname.replace(/\/+$/, '') || '/', search: url.search };
      } catch (_) { return null; }
    };
    const matches = (left, right, domainOnly) => {
      const a = normaliseLink(left), b = normaliseLink(right);
      return !!a && !!b && a.host === b.host && a.port === b.port &&
        (domainOnly || (a.path === b.path && a.search === b.search));
    };
    const annotate = lead => {
      if (!result.finalUrl) return;
      lead.resolved = true;
      if (result.reciprocal === true) lead.reciprocal = true;
      if (result.sameAsBacklink === true) lead.sameAsBacklink = true;
    };
    for (const lead of leads.values()) {
      if (lead.kind === 'bio_mention') continue;
      if (sourceUrls.get(lead.key).some(item => item.pinId === pin.localId &&
          [result.url, result.finalUrl].some(url => matches(item.url, url, lead.kind === 'external_domain')))) annotate(lead);
    }
    if (!result.finalUrl) continue;
    const urls = [result.finalUrl, ...(result.relMe || []), ...(result.sameAs || [])];
    for (const raw of urls) {
      const url = httpsUrl(raw);
      if (!url) continue;
      for (const account of linkedAccountsFor([url])) {
        if (account.username.toLowerCase() === String(pin.username || '').toLowerCase() ||
            account.username.toLowerCase() === current) continue;
        const evidence = raw === result.finalUrl ? source
          : { ...source, pinLabel: `${source.pinLabel} → ${result.finalHost || 'resolved page'}`, field: 'resolved page link' };
        add('linked_handle', { handle: account.username, site: account.site, url }, evidence);
        const lead = leads.get(`linked_handle:${account.username.toLowerCase()}`);
        if (raw === result.finalUrl) annotate(lead);
      }
    }
  }
  const reviews = new Map((Array.isArray(options.reviews) ? options.reviews : []).map(item => [item.key, item]));
  for (const lead of leads.values()) {
    const review = reviews.get(lead.key);
    if (review && ['vetted', 'rejected'].includes(review.state)) {
      lead.vettingState = review.state;
      lead.reviewReason = review.reason || '';
    }
  }
  const rank = { linked_handle: 0, external_domain: 1, bio_mention: 2 };
  const rarityRank = { distinctive: 0, ordinary: 1, common_looking: 2 };
  const sorted = [...leads.values()].sort((a, b) =>
    (a.vettingState === 'vetted' ? 0 : 1) - (b.vettingState === 'vetted' ? 0 : 1)
    || rank[a.kind] - rank[b.kind] ||
    sourceKeys.get(b.key).size - sourceKeys.get(a.key).size ||
    (rarityRank[a.rarity?.category] ?? 1) - (rarityRank[b.rarity?.category] ?? 1) ||
    compareCodeUnits((a.handle || a.domain).toLowerCase(), (b.handle || b.domain).toLowerCase()));
  const active = sorted.filter(lead => lead.vettingState !== 'rejected');
  const rejected = sorted.filter(lead => lead.vettingState === 'rejected');
  const limit = options.forRedaction ? Infinity : 20;
  return { leads: active.slice(0, limit), totalLeads: active.length,
    rejectedLeads: rejected.slice(0, limit), totalRejected: rejected.length };
}

function contentNormText(value) {
  return stripControls(String(value == null ? '' : value).normalize('NFKC').toLowerCase(), 1000)
    .replace(/\s+/g, ' ').trim();
}

function contentPictureReference(value) {
  const valid = httpsUrl(value);
  if (!valid) return null;
  try {
    const url = new URL(valid);
    return `${url.hostname.toLowerCase().replace(/^www\./, '')}${url.pathname.toLowerCase()}`;
  } catch (_) { return null; }
}

function avatarHashDistance(a, b) {
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let bits = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (bits) { distance++; bits &= bits - 1; }
  }
  return distance;
}

function computeContentClues(pins) {
  const stopwords = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'you', 'your', 'are',
    'was', 'not', 'all', 'can', 'has', 'have', 'its', 'it', 'in', 'on', 'of', 'to', 'a', 'an',
    'i', 'me', 'my', 'we', 'our', 'is', 'at', 'by', 'or', 'be', 'do', 'if', 'so', 'no', 'up']);
  const unsafeText = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
  const defaultPicture = /(default|placeholder|blank|no[-_]?avatar|avatar[-_]?default|profile[-_]?default|missing|silhouette|gravatar\.com\/avatar\/0{32})/i;
  const eligible = [];
  for (const [index, pin] of (Array.isArray(pins) ? pins : []).entries()) {
    if (!pin || pin.status !== 'found' || pin.analystDisposition === 'excluded'
        || pin.analystDisposition === 'rejected' || !pin.profile) continue;
    const profile = normaliseProfile(pin.profile);
    if (!profile) continue;
    eligible.push({ pin, profile, index });
    if (eligible.length > 100) break;
  }
  const considered = eligible.slice(0, 100);
  const clues = new Map();
  const pinCounts = new Map();
  const rank = { image_hash_match: -1, same_picture_reference: 0, shared_bio_phrase: 1, shared_display_name: 2,
    shared_location: 3, shared_hashtags: 4, shared_bio_terms: 5, default_picture_reference: 6 };
  const sourceFor = (entry, field) => {
    const enrichment = normaliseEnrichment(entry.pin.enrichment, entry.profile);
    const provenance = enrichment?.fields?.[field]?.provenance;
    return {
      pinId: entry.pin.localId || `pin-${entry.index}`,
      pinLabel: stripControls(`${entry.pin.name || 'Source'}${entry.pin.username ? ` @${entry.pin.username}` : ''}`),
      field,
      provenance: provenance ? { epistemicState: provenance.epistemicState, schema: provenance.schema,
        host: provenance.source.host, observedAt: provenance.observedAt } : null,
    };
  };
  const add = (kind, normalized, detail, entries, field) => {
    const unique = new Map();
    for (const entry of entries) {
      const source = sourceFor(entry, field);
      if (!unique.has(source.pinId)) unique.set(source.pinId, source);
    }
    if (unique.size < 2) return;
    const key = `${kind}:${normalized}`;
    pinCounts.set(key, Math.max(pinCounts.get(key) || 0, unique.size));
    if (!clues.has(key)) {
      const sources = [...unique.values()];
      clues.set(key, {
        key, kind, detail: String(detail).slice(0, kind === 'image_hash_match' ? 300 : 200),
        pinIds: sources.slice(0, 10).map(source => source.pinId),
        pinLabels: sources.slice(0, 10).map(source => source.pinLabel),
        fields: [field], sources: sources.slice(0, 10),
        ...(sources.length > 10 ? { sourcesTruncated: true } : {}),
        epistemicState: 'inferred', verdictContribution: 'none',
      });
    } else {
      const clue = clues.get(key);
      for (const source of unique.values()) {
        if (clue.sources.some(existing => existing.pinId === source.pinId)) continue;
        if (clue.sources.length < 10) {
          clue.sources.push(source);
          clue.pinIds.push(source.pinId);
          clue.pinLabels.push(source.pinLabel);
        } else clue.sourcesTruncated = true;
      }
    }
  };
  const safeField = (entry, field) => {
    const value = entry.profile[field];
    return typeof value === 'string' && !unsafeText.test(value) ? contentNormText(value) : '';
  };
  const pictureInfo = entry => {
    const reference = contentPictureReference(entry.profile.picture);
    return reference ? { reference, detail: reference.slice(0, 200), isDefault: defaultPicture.test(reference) } : null;
  };
  const hashed = considered.filter(entry => {
    const avatar = entry.pin.avatarHash;
    const reference = contentPictureReference(entry.profile.picture);
    return reference && avatar && (!avatar.status || avatar.status === 'ok')
      && /^[0-9a-f]{16}$/.test(avatar.hash) && avatar.pictureReference === reference;
  });
  const visited = new Set();
  for (const first of hashed) {
    if (visited.has(first)) continue;
    const cluster = [first];
    visited.add(first);
    for (let i = 0; i < cluster.length; i++) {
      for (const candidate of hashed) {
        if (!visited.has(candidate) && avatarHashDistance(cluster[i].pin.avatarHash.hash, candidate.pin.avatarHash.hash) <= 10) {
          visited.add(candidate);
          cluster.push(candidate);
        }
      }
    }
    if (cluster.length < 2) continue;
    let maxDistance = 0;
    for (let i = 0; i < cluster.length; i++) for (let j = i + 1; j < cluster.length; j++) {
      maxDistance = Math.max(maxDistance, avatarHashDistance(cluster[i].pin.avatarHash.hash, cluster[j].pin.avatarHash.hash));
    }
    const commonImage = (selected, candidates) => {
      if (selected.length >= 5) return true;
      if (selected.length + candidates.length < 5) return false;
      for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        const source = entry.pin.sourceId || entry.pin.name || entry.pin.url || entry.pin.localId;
        if (selected.some(other => (other.pin.sourceId || other.pin.name || other.pin.url || other.pin.localId) === source)) continue;
        if (commonImage([...selected, entry], candidates.slice(i + 1).filter(other =>
          avatarHashDistance(entry.pin.avatarHash.hash, other.pin.avatarHash.hash) <= 4))) return true;
      }
      return false;
    };
    const caution = commonImage([], cluster)
      ? ' This image appears on many profiles and may be a common/default image; treat with extra caution.' : '';
    const detail = `Same or near-same avatar image (hash distance ${maxDistance}, threshold 10). Visual similarity only — not the same person, not face recognition.${caution}`;
    add('image_hash_match', JSON.stringify(cluster.map(entry => entry.pin.localId || `pin-${entry.index}`).sort(compareCodeUnits)),
      detail, cluster, 'picture');
  }
  const pictures = new Map();
  for (const entry of considered) {
    const picture = pictureInfo(entry);
    if (!picture) continue;
    if (!pictures.has(picture.reference)) pictures.set(picture.reference, { picture, entries: [] });
    pictures.get(picture.reference).entries.push(entry);
  }
  for (const [reference, group] of pictures) {
    if (group.entries.length < 2) continue;
    if (group.picture.isDefault) {
      add('default_picture_reference', reference,
        `Looks like a default or placeholder picture reference: ${group.picture.detail}; carries little weight.`,
        group.entries, 'picture');
    } else add('same_picture_reference', reference, group.picture.detail, group.entries, 'picture');
  }

  const nameGroups = new Map();
  const locationGroups = new Map();
  for (const entry of considered) {
    const name = safeField(entry, 'name');
    const own = typeof entry.pin.username === 'string' && !unsafeText.test(entry.pin.username)
      ? contentNormText(entry.pin.username) : '';
    if (name.length >= 3 && name !== own) {
      if (!nameGroups.has(name)) nameGroups.set(name, []);
      nameGroups.get(name).push(entry);
    }
    const location = safeField(entry, 'location');
    if (location.length >= 3) {
      if (!locationGroups.has(location)) locationGroups.set(location, []);
      locationGroups.get(location).push(entry);
    }
  }
  for (const [value, entries] of nameGroups) {
    if (entries.length >= 2) add('shared_display_name', value, value, entries, 'name');
  }
  for (const [value, entries] of locationGroups) {
    if (entries.length >= 2) add('shared_location', value, value, entries, 'location');
  }

  const bios = new Map();
  const hashtags = new Map();
  for (const entry of considered) {
    const bio = safeField(entry, 'bio');
    if (!bio) continue;
    const tokens = bio.match(/[a-z0-9]+/g) || [];
    const hashtagsHere = new Set([...bio.matchAll(/#([a-z0-9_]{2,50})/g)].map(match => match[1]));
    const handlesHere = new Set([...bio.matchAll(/@([a-z0-9._-]{2,50})/g)]
      .flatMap(match => match[1].match(/[a-z0-9]+/g) || []));
    const excludedTerms = new Set([...hashtagsHere].flatMap(tag => tag.match(/[a-z0-9]+/g) || []));
    for (const token of handlesHere) excludedTerms.add(token);
    const terms = new Set(tokens.filter(token => token.length >= 4 && !stopwords.has(token)
      && !excludedTerms.has(token)));
    bios.set(entry, { bio, tokens, terms });
    for (const tag of hashtagsHere) {
      if (!hashtags.has(tag)) hashtags.set(tag, []);
      hashtags.get(tag).push(entry);
    }
  }
  for (const [tag, entries] of hashtags) {
    if (entries.length >= 2) add('shared_hashtags', `#${tag}`, `#${tag}`, entries, 'bio');
  }

  const phraseGroups = new Map();
  for (const [entry, data] of bios) {
    for (let size = 4; size <= data.tokens.length; size++) {
      for (let start = 0; start + size <= data.tokens.length; start++) {
        const phraseTokens = data.tokens.slice(start, start + size);
        const phrase = phraseTokens.join(' ');
        if (phrase.length < 15 || phraseTokens.filter(token => !stopwords.has(token)).length < 2) continue;
        if (!phraseGroups.has(phrase)) phraseGroups.set(phrase, { tokens: phraseTokens, entries: [] });
        if (!phraseGroups.get(phrase).entries.includes(entry)) phraseGroups.get(phrase).entries.push(entry);
      }
    }
  }
  const sharedPhrases = [...phraseGroups.entries()].filter(([, group]) => group.entries.length >= 2);
  const emittedPhrases = sharedPhrases.filter(([phrase, group]) => !sharedPhrases.some(([longer, longerGroup]) =>
    longer.length > phrase.length && longerGroup.entries.length >= 2
    && longer.split(' ').some((_, index, tokens) => tokens.slice(index, index + group.tokens.length).join(' ') === phrase)));
  const excludedByPin = new Map();
  for (const [phrase, group] of emittedPhrases) {
    for (const entry of group.entries) {
      if (!excludedByPin.has(entry)) excludedByPin.set(entry, new Set());
      for (const token of group.tokens) excludedByPin.get(entry).add(token);
    }
    add('shared_bio_phrase', phrase, phrase, group.entries, 'bio');
  }

  const termSets = new Map();
  for (const [entry, data] of bios) {
    const excluded = excludedByPin.get(entry) || new Set();
    termSets.set(entry, new Set([...data.terms].filter(token => !excluded.has(token))));
  }
  const entries = [...termSets.keys()];
  for (let first = 0; first < entries.length; first++) {
    for (let second = first + 1; second < entries.length; second++) {
      const left = entries[first];
      const right = entries[second];
      const overlap = [...termSets.get(left)].filter(token => termSets.get(right).has(token)).sort(compareCodeUnits);
      if (overlap.length < 3) continue;
      const pair = [left, right].sort((a, b) => compareCodeUnits(
        a.pin.localId || `pin-${a.index}`, b.pin.localId || `pin-${b.index}`));
      const normalized = JSON.stringify(pair.map(entry => entry.pin.localId || `pin-${entry.index}`));
      add('shared_bio_terms', normalized, overlap.slice(0, 8).join(', '), pair, 'bio');
    }
  }

  const sorted = [...clues.values()].sort((a, b) => rank[a.kind] - rank[b.kind]
    || pinCounts.get(b.key) - pinCounts.get(a.key) || compareCodeUnits(a.key, b.key));
  const totalClues = sorted.length;
  return { clues: sorted.slice(0, 50), totalClues, pinsConsidered: considered.length,
    pinsTruncated: eligible.length > 100 };
}

function planHandlingExport(pins, analystStateValue) {
  const state = sanitiseAnalystState(analystStateValue);
  const localOnlyPins = [];
  const conditionsPins = [];
  let unmarkedCount = 0;
  let shareableCount = 0;
  for (const pin of Array.isArray(pins) ? pins : []) {
    const code = effectiveHandlingCode(pin, state);
    const ref = { localId: pin.localId || null,
      label: `${pin.name || 'Source'}${pin.username ? ` @${pin.username}` : ''}` };
    if (code === 'local_only') localOnlyPins.push(ref);
    else if (code === 'share_with_conditions') {
      conditionsPins.push({ ...ref, note: pin.analystHandling === code
        ? (pin.analystHandlingNote || '') : (state.caseHandlingNote || '') });
    } else if (code === 'shareable') shareableCount++;
    else if (!code) unmarkedCount++;
  }
  const requiresCheckpoint = state.caseHandling === 'local_only' || localOnlyPins.length > 0
    || state.caseHandling === 'share_with_conditions'
    || conditionsPins.length > 0;
  return {
    caseHandling: state.caseHandling, localOnlyPins, conditionsPins, shareableCount, unmarkedCount,
    requiresCheckpoint, redactionAvailable: state.caseHandling !== 'local_only',
  };
}

function handlingRank(code) {
  return ({ local_only: 3, share_with_conditions: 2, shareable: 1 })[code] || 0;
}

function effectiveHandlingCode(pin, state) {
  if (state.caseHandling === 'local_only') return 'local_only';
  return handlingRank(pin.analystHandling) > handlingRank(state.caseHandling)
    ? pin.analystHandling || null : state.caseHandling || null;
}

function buildRedactedExport(pins, captureMap, analystStateValue) {
  const state = sanitiseAnalystState(analystStateValue);
  const allPins = Array.isArray(pins) ? pins : [];
  const excluded = allPins.filter(pin => state.caseHandling === 'local_only'
    || pin.analystHandling === 'local_only');
  const excludedIds = new Set(excluded.map(pin => pin.localId).filter(Boolean));
  const excludedLabels = new Set(excluded.flatMap(pin => [pin.name, pin.displayName].filter(Boolean).map(name =>
    `${name}${pin.username ? ` @${pin.username}` : ''}`.trim())));
  const excludedUrls = new Set(excluded.map(pin => pin.url).filter(Boolean));
  const excludedCaptureIds = new Set(excluded.map(pin => pin.captureId).filter(Boolean));
  const excludedSourceKeys = new Set(excluded.map(analystSourceKey).filter(Boolean));
  const retainedPins = allPins.filter(pin => !excluded.includes(pin));
  const retainedIds = new Set(retainedPins.map(pin => pin.localId));
  const retainedCaptures = Object.fromEntries(Object.entries(captureMap || {}).filter(([key, capture]) =>
    !excludedUrls.has(key) && !excludedIds.has(key) && !excludedCaptureIds.has(key) && !excludedUrls.has(capture?.url)
    && !excludedCaptureIds.has(capture?.captureId)));
  const clusterIds = new Set(retainedPins.map(pin => pin.analystCluster?.id).filter(Boolean));
  const removedClusterLabels = new Set(state.clusters.filter(cluster => !clusterIds.has(cluster.id))
    .map(cluster => cluster.label));
  const analyst = sanitiseAnalystState(state);
  const excludedLeads = computePivotLeads(excluded, { forRedaction: true }).leads;
  const droppedReviewKeys = new Set(excludedLeads.flatMap(lead => lead.handle
    ? [`linked_handle:${lead.handle.toLowerCase()}`, `bio_mention:${lead.handle.toLowerCase()}`] : [lead.key]));
  const touchesExcluded = review => review && review.sourcePinIds.some(id => excludedIds.has(id));
  for (const review of analyst.pivotLeadReviews) {
    if (touchesExcluded(review)) droppedReviewKeys.add(review.key);
  }
  for (const action of analyst.actions) {
    for (const review of [action.beforeReview, action.afterReview]) {
      if (touchesExcluded(review)) droppedReviewKeys.add(review.key);
    }
  }
  analyst.pivotLeadReviews = analyst.pivotLeadReviews.filter(review => !droppedReviewKeys.has(review.key));
  analyst.clusters = analyst.clusters.filter(cluster => clusterIds.has(cluster.id));
  for (const pinId of excludedIds) {
    delete analyst.ach.ratings[pinId];
    delete analyst.ach.diagnosticity[pinId];
  }
  analyst.ach.assumptions = analyst.ach.assumptions.map(item => ({
    ...item, basisPinIds: item.basisPinIds.filter(id => !excludedIds.has(id)),
  }));
  analyst.ach.sensitivity = analyst.ach.sensitivity.map(item => ({
    ...item, targetPinId: excludedIds.has(item.targetPinId) ? null : item.targetPinId,
  }));
  analyst.nextProbeTasks = analyst.nextProbeTasks.filter(task => !excludedSourceKeys.has(task.sourceKey));
  analyst.nextProbeDismissals = analyst.nextProbeDismissals.filter(item => !excludedSourceKeys.has(item.sourceKey));
  analyst.clusterSuggestionDismissals = analyst.clusterSuggestionDismissals.filter(item =>
    ![...excludedSourceKeys].some(sourceKey => item.key.includes(sourceKey)));
  analyst.actions = analyst.actions.filter(action => {
    if (action.targetPinId && excludedIds.has(action.targetPinId)) return false;
    if (action.targetLabel && excludedLabels.has(action.targetLabel)) return false;
    if (action.field === 'pivot_lead' && [action.prev?.key, action.next?.key]
      .some(key => droppedReviewKeys.has(key))) return false;
    if (['cluster_create', 'cluster_rename'].includes(action.type)
        && removedClusterLabels.has(action.targetLabel)) return false;
    if (action.field === 'cluster') {
      const ids = [action.prev?.id, action.next?.id].filter(Boolean);
      if (ids.some(id => !clusterIds.has(id))) return false;
    }
    if (action.field === 'next_probe'
        && [...excludedSourceKeys].some(sourceKey => [action.prev?.key, action.next?.key]
          .some(key => typeof key === 'string' && key.split('|').slice(1).join('|').split(',').includes(sourceKey)))) return false;
    if (action.type === 'ach_cleared' && action.before && typeof action.before === 'object') {
      for (const pinId of excludedIds) {
        delete action.before.ratings?.[pinId];
        delete action.before.diagnosticity?.[pinId];
      }
      action.before.assumptions = (action.before.assumptions || []).map(item => ({
        ...item, basisPinIds: (item.basisPinIds || []).filter(id => !excludedIds.has(id)),
      }));
      action.before.sensitivity = (action.before.sensitivity || []).map(item => ({
        ...item, targetPinId: excludedIds.has(item.targetPinId) ? null : item.targetPinId,
      }));
    }
    for (const snapshot of [action.before, action.after]) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      if (Array.isArray(snapshot.basisPinIds)) {
        snapshot.basisPinIds = snapshot.basisPinIds.filter(id => !excludedIds.has(id));
      }
      if (Object.prototype.hasOwnProperty.call(snapshot, 'targetPinId')
          && excludedIds.has(snapshot.targetPinId)) snapshot.targetPinId = null;
    }
    return true;
  });
  analyst.ach.ratings = Object.fromEntries(Object.entries(analyst.ach.ratings)
    .filter(([id]) => retainedIds.has(id)));
  analyst.ach.diagnosticity = Object.fromEntries(Object.entries(analyst.ach.diagnosticity)
    .filter(([id]) => retainedIds.has(id)));
  return {
    pins: retainedPins, captures: retainedCaptures, analyst,
    excludedCount: excluded.length,
  };
}

function loadAnalystState() {
  let raw = null;
  try {
    raw = localStorage.getItem(ANALYST_STORAGE_KEY);
    if (raw === null) {
      analystState = sanitiseAnalystState(null);
      analystBaselineRequirement = null;
      analystBaselineAch = emptyAchState();
      analystBaselineState = analystStateBaseline(analystState);
      analystCorruptRaw = null;
      return analystState;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || ![1, 2, 3].includes(parsed.analystVersion) ||
        !Array.isArray(parsed.actions)) throw new Error('Invalid analyst state');
    analystState = sanitiseAnalystState(parsed);
    analystBaselineRequirement = analystState.requirement;
    analystBaselineAch = sanitiseAchState(analystState.ach);
    analystBaselineState = analystStateBaseline(analystState);
    analystCorruptRaw = null;
  } catch (_) {
    if (raw !== null) {
      try {
        const backupKey = `${ANALYST_STORAGE_KEY}_backup`;
        if (localStorage.getItem(backupKey) === null) localStorage.setItem(backupKey, raw);
      } catch (_) {}
    }
    analystState = sanitiseAnalystState(null);
    analystBaselineRequirement = null;
    analystBaselineAch = emptyAchState();
    analystBaselineState = analystStateBaseline(analystState);
    analystCorruptRaw = raw;
    showCaseWarning('Saved analyst log could not be read and was preserved as a backup. Export your case bundle.');
  }
  return analystState;
}

function analystStateBaseline(state) {
  const clean = sanitiseAnalystState(state);
  return JSON.stringify({
    requirement: clean.requirement, ach: clean.ach,
    caseHandling: clean.caseHandling, caseHandlingNote: clean.caseHandlingNote,
    clusters: clean.clusters, nextProbeTasks: clean.nextProbeTasks,
    nextProbeDismissals: clean.nextProbeDismissals,
    clusterSuggestionDismissals: clean.clusterSuggestionDismissals,
    pivotLeadReviews: clean.pivotLeadReviews,
  });
}

function saveAnalystState() {
  try {
    if (!Array.isArray(analystState.actions) || analystState.actions.length > ANALYST_MAX_ACTIONS) {
      showCaseWarning('Analyst log is full in this browser — export your case bundle before adding more actions.');
      return false;
    }
    const localState = sanitiseAnalystState(analystState);
    if (!achWithinStructuralCaps(localState.ach)) {
      showCaseWarning('ACH worksheet is over its browser-storage limit.');
      return false;
    }
    const stored = localStorage.getItem(ANALYST_STORAGE_KEY);
    let remoteState = sanitiseAnalystState(null);
    if (stored !== null && stored !== analystCorruptRaw) {
      const parsed = JSON.parse(stored);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || ![1, 2, 3].includes(parsed.analystVersion) || !Array.isArray(parsed.actions)) {
        showCaseWarning('Saved analyst log could not be read. Export your case bundle before saving changes.');
        return false;
      }
      remoteState = sanitiseAnalystState(parsed);
    }
    const proposalBaseline = analystStateBaseline(localState);
    const remoteBaseline = analystStateBaseline(remoteState);
    const baseline = analystBaselineState || analystStateBaseline({
      analystVersion: 3, requirement: analystBaselineRequirement,
      ach: analystBaselineAch || emptyAchState(),
    });
    if (remoteBaseline !== baseline && remoteBaseline !== proposalBaseline) {
      showCaseWarning('This case was changed in another tab, including analyst markings. Reload to see the latest version before saving.');
      return false;
    }
    const actions = remoteState.actions.slice();
    const actionIds = new Set(actions.map(action => action.id));
    for (const action of localState.actions) {
      if (!actionIds.has(action.id)) {
        actions.push(action);
        actionIds.add(action.id);
      }
    }
    actions.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (actions.length > ANALYST_MAX_ACTIONS) {
      showCaseWarning('Analyst log is full in this browser — export your case bundle before adding more actions.');
      return false;
    }
    const merged = {
      ...localState, analystVersion: 3,
      actions,
    };
    const text = JSON.stringify(merged);
    if (new Blob([text]).size > ANALYST_MAX_STORAGE_BYTES) {
      showCaseWarning('Analyst log is full in this browser — export your case bundle before adding more actions.');
      return false;
    }
    localStorage.setItem(ANALYST_STORAGE_KEY, text);
    analystState = merged;
    analystBaselineRequirement = merged.requirement;
    analystBaselineAch = sanitiseAchState(merged.ach);
    analystBaselineState = analystStateBaseline(merged);
    analystCorruptRaw = null;
    return true;
  } catch (_) {
    showCaseWarning('Not saved in this browser — export your case bundle.');
    return false;
  }
}

function recordAnalystAction({ type, pin = null, reason = '', field = null, prev = null, next = null,
  reverts = null, targetPinId = null, targetLabel = '',
  hypothesisId = null, assumptionId = null, sensitivityId = null,
  before = null, after = null, unlinkedSensitivityIds = null, beforeOmitted = false,
  beforeReview = null, afterReview = null }, save = true) {
  const label = pin ? `${pin.displayName || pin.name || ''}${pin.username ? ` @${pin.username}` : ''}`.trim() : targetLabel;
  const action = sanitiseAnalystAction({
    id: localId('action'), at: new Date().toISOString(), type,
    targetPinId: pin ? ensurePinId(pin) : targetPinId, targetLabel: label,
    reason, field, prev, next, reverts, hypothesisId, assumptionId, sensitivityId,
    before, after, unlinkedSensitivityIds, beforeOmitted, beforeReview, afterReview,
  });
  if (!action) return null;
  analystState.actions.push(action);
  if (save && !saveAnalystState()) {
    analystState.actions.pop();
    return null;
  }
  if (save && typeof renderAnalystLog === 'function') renderAnalystLog();
  return action;
}

function setPinDisposition(pin, disposition, reason = '') {
  if (!pin || !ANALYST_DISPOSITIONS.includes(disposition)) return false;
  const previous = ANALYST_DISPOSITIONS.includes(pin.analystDisposition) ? pin.analystDisposition : 'unreviewed';
  if (previous === disposition) return false;
  const type = { confirmed: 'confirm', rejected: 'reject', excluded: 'exclude', unreviewed: 'include' }[disposition];
  const oldValue = pin.analystDisposition;
  pin.analystDisposition = disposition;
  if (!recordAnalystAction({ type, pin, reason, field: 'disposition', prev: previous, next: disposition })) {
    if (oldValue === undefined) delete pin.analystDisposition; else pin.analystDisposition = oldValue;
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function setPinGradeAxis(pin, axis, value) {
  if (!pin || !Object.prototype.hasOwnProperty.call(ANALYST_AXES, axis) ||
      (value !== null && !ANALYST_AXES[axis].includes(value))) return false;
  const previous = sanitiseAnalystGrade(pin.analystGrade);
  if ((previous ? previous[axis] : null) === value) return false;
  const grade = previous ? { ...previous } : Object.fromEntries(Object.keys(ANALYST_AXES).map(key => [key, null]));
  grade[axis] = value;
  grade.gradedAt = new Date().toISOString();
  const next = Object.keys(ANALYST_AXES).some(key => grade[key] !== null) ? grade : null;
  const oldValue = pin.analystGrade;
  pin.analystGrade = next;
  if (!recordAnalystAction({ type: 'grade', pin, field: 'grade', prev: previous, next })) {
    if (oldValue === undefined) delete pin.analystGrade; else pin.analystGrade = oldValue;
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function saveRequirement({ decision, deadline, stopCriteria }) {
  const previous = sanitiseAnalystRequirement(analystState.requirement);
  const next = sanitiseAnalystRequirement({ decision, deadline, stopCriteria, updatedAt: new Date().toISOString() });
  const comparable = value => value && [value.decision, value.deadline, value.stopCriteria];
  if (JSON.stringify(comparable(previous)) === JSON.stringify(comparable(next))) return false;
  analystState.requirement = next;
  if (!recordAnalystAction({ type: 'requirement', field: 'requirement', prev: previous, next })) {
    analystState.requirement = previous;
    return false;
  }
  return true;
}

function annotatePin(pin, text) {
  if (typeof text !== 'string') return null;
  const reason = stripControls(text, 1000).trim();
  return reason ? recordAnalystAction({ type: 'annotate', pin, reason }) : null;
}

function achRatingsSummary(ach, pinIds) {
  const state = sanitiseAchState(ach);
  const pinned = new Set((Array.isArray(pinIds) ? pinIds : []).map(id =>
    typeof id === 'string' ? stripControls(id, 128).trim() : '').filter(Boolean));
  return ACH_HYPOTHESES.map(hypothesis => {
    const counts = { inconsistent: 0, stronglyInconsistent: 0, consistent: 0,
      unrated: 0, neutralOrNotApplicable: 0 };
    for (const pinId of pinned) {
      const rating = state.ratings[pinId]?.[hypothesis.id] || null;
      if (rating === 'inconsistent') counts.inconsistent++;
      else if (rating === 'strongly_inconsistent') counts.stronglyInconsistent++;
      else if (rating === 'consistent' || rating === 'strongly_consistent') counts.consistent++;
      else if (rating === 'neutral' || rating === 'not_applicable') counts.neutralOrNotApplicable++;
      else counts.unrated++;
    }
    return { hypothesisId: hypothesis.id, label: hypothesis.label, counts };
  });
}

function remapAchReferences(ach, pinIdMap) {
  const out = sanitiseAchState(ach);
  const mapId = id => pinIdMap.get(id) || null;
  const ratings = {};
  for (const [pinId, cells] of Object.entries(out.ratings)) {
    const mapped = mapId(pinId);
    if (mapped) ratings[mapped] = cells;
  }
  out.ratings = ratings;
  const diagnosticity = {};
  for (const [pinId, value] of Object.entries(out.diagnosticity)) {
    const mapped = mapId(pinId);
    if (mapped) diagnosticity[mapped] = value;
  }
  out.diagnosticity = diagnosticity;
  out.assumptions = out.assumptions.map(item => ({
    ...item,
    basisPinIds: item.basisPinIds.map(mapId).filter(Boolean),
  }));
  out.sensitivity = out.sensitivity.map(item => ({
    ...item,
    targetPinId: item.targetPinId ? mapId(item.targetPinId) : null,
  }));
  return out;
}

function mergeAchStates(localValue, importedValue) {
  const local = sanitiseAchState(localValue);
  const imported = sanitiseAchState(importedValue);
  const conflicts = { ratings: 0, diagnosticity: 0, hypothesisNotes: 0 };
  for (const [pinId, cells] of Object.entries(imported.ratings)) {
    local.ratings[pinId] = local.ratings[pinId] || {};
    for (const [hypothesisId, rating] of Object.entries(cells)) {
      if (!Object.prototype.hasOwnProperty.call(local.ratings[pinId], hypothesisId)) {
        local.ratings[pinId][hypothesisId] = rating;
      } else if (local.ratings[pinId][hypothesisId] !== rating) {
        conflicts.ratings++;
      }
    }
    if (!Object.keys(local.ratings[pinId]).length) delete local.ratings[pinId];
  }
  for (const [pinId, value] of Object.entries(imported.diagnosticity)) {
    if (!Object.prototype.hasOwnProperty.call(local.diagnosticity, pinId)) local.diagnosticity[pinId] = value;
    else if (local.diagnosticity[pinId] !== value) conflicts.diagnosticity++;
  }
  for (const [hypothesisId, note] of Object.entries(imported.hypothesisNotes)) {
    if (!local.hypothesisNotes[hypothesisId]) local.hypothesisNotes[hypothesisId] = note;
    else if (local.hypothesisNotes[hypothesisId] !== note) conflicts.hypothesisNotes++;
  }
  const normaliseAssumption = item => JSON.stringify([item.text.trim(), item.status,
    item.basisPinIds.join('|'), item.note.trim()]);
  const assumptionIds = new Set(local.assumptions.map(item => item.id));
  const assumptionDuplicates = new Set(local.assumptions.map(normaliseAssumption));
  const assumptionIdMap = new Map();
  for (const localItem of local.assumptions) assumptionIdMap.set(localItem.id, localItem.id);
  for (const item of imported.assumptions) {
    const normalised = normaliseAssumption(item);
    const duplicate = local.assumptions.find(localItem => normaliseAssumption(localItem) === normalised);
    if (duplicate) {
      assumptionIdMap.set(item.id, duplicate.id);
      continue;
    }
    let id = item.id;
    if (assumptionIds.has(id)) id = stripControls(localId('assumption'), 128);
    assumptionIdMap.set(item.id, id);
    local.assumptions.push({ ...item, id });
    assumptionIds.add(id);
    assumptionDuplicates.add(normalised);
  }
  const sensitivityDuplicates = new Set(local.sensitivity.map(item =>
    JSON.stringify([item.text.trim(), item.targetPinId, item.assumptionId,
      item.affectedHypothesisIds.join('|'), item.outcome, item.note.trim()])));
  const sensitivityIds = new Set(local.sensitivity.map(item => item.id));
  const sensitivityIdMap = new Map();
  for (const localItem of local.sensitivity) sensitivityIdMap.set(localItem.id, localItem.id);
  for (const item of imported.sensitivity) {
    const mappedAssumptionId = item.assumptionId ? (assumptionIdMap.get(item.assumptionId) || null) : null;
    const mappedItem = { ...item, assumptionId: mappedAssumptionId };
    const normalised = JSON.stringify([mappedItem.text.trim(), mappedItem.targetPinId, mappedItem.assumptionId,
      item.affectedHypothesisIds.join('|'), item.outcome, item.note.trim()]);
    if (sensitivityDuplicates.has(normalised)) {
      const duplicate = local.sensitivity.find(localItem =>
        JSON.stringify([localItem.text.trim(), localItem.targetPinId, localItem.assumptionId,
          localItem.affectedHypothesisIds.join('|'), localItem.outcome, localItem.note.trim()]) === normalised);
      if (duplicate) sensitivityIdMap.set(mappedItem.id, duplicate.id);
      continue;
    }
    let id = mappedItem.id;
    if (sensitivityIds.has(id)) id = stripControls(localId('sensitivity'), 128);
    sensitivityIdMap.set(mappedItem.id, id);
    local.sensitivity.push({ ...mappedItem, id });
    sensitivityIds.add(id);
    sensitivityDuplicates.add(normalised);
  }
  return {
    ach: local,
    conflicts,
    assumptionIdMap,
    sensitivityIdMap,
  };
}

function achWithinStructuralCaps(ach) {
  const value = ach && typeof ach === 'object' ? ach : emptyAchState();
  let ratedPins = 0;
  let ratingCells = 0;
  for (const cells of Object.values(value.ratings || {})) {
    if (cells && typeof cells === 'object' && !Array.isArray(cells)
        && Object.keys(cells).length) {
      ratedPins++;
      ratingCells += Object.keys(cells).length;
    }
  }
  const unionPinIds = new Set([
    ...Object.keys(value.ratings || {}),
    ...Object.keys(value.diagnosticity || {}),
  ]);
  return ratedPins <= 200 && ratingCells <= 1200
    && unionPinIds.size <= 200
    && Object.keys(value.hypothesisNotes || {}).length <= 6
    && (value.assumptions || []).length <= 50
    && (value.sensitivity || []).length <= 50;
}

function setAchRating(pinId, hypothesisId, ratingOrNull) {
  const id = typeof pinId === 'string' && pinId.length <= 128
    ? stripControls(pinId, 128).trim() : '';
  if (!id || !ACH_HYPOTHESES.some(h => h.id === hypothesisId)) return false;
  const rating = ratingOrNull === null ? null : sanitiseAchRating(ratingOrNull);
  if (ratingOrNull !== null && !rating) return false;
  const before = sanitiseAchRating(analystState.ach?.ratings?.[id]?.[hypothesisId]) || null;
  if (before === rating) return false;
  const next = sanitiseAchState(analystState.ach);
  next.ratings = sanitiseAchRatings(next.ratings);
  if (rating) {
    const unionSize = new Set([...Object.keys(next.ratings || {}),
      ...Object.keys(next.diagnosticity || {})]).size;
    if (!Object.prototype.hasOwnProperty.call(next.ratings, id)
        && !Object.prototype.hasOwnProperty.call(next.diagnosticity, id)
        && unionSize >= 200) {
      showCaseWarning('ACH worksheet has reached the 200-pin worksheet limit.');
      return false;
    }
    if (next.ratings[id] && !next.ratings[id][hypothesisId]
        && Object.values(next.ratings).reduce((sum, cells) => sum + Object.keys(cells).length, 0) >= 1200) {
      showCaseWarning('ACH worksheet has reached the 1,200-rating limit.');
      return false;
    }
    if (!next.ratings[id]) next.ratings[id] = {};
    next.ratings[id][hypothesisId] = rating;
  } else if (next.ratings[id]) {
    delete next.ratings[id][hypothesisId];
    if (!Object.keys(next.ratings[id]).length) delete next.ratings[id];
  }
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_rating_set', pin: pinnedItems.find(item => item.localId === id) || null, targetPinId: id,
    hypothesisId, before, after: rating, field: null })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function setAchDiagnosticity(pinId, valueOrNull) {
  const id = typeof pinId === 'string' && pinId.length <= 128
    ? stripControls(pinId, 128).trim() : '';
  if (!id) return false;
  const value = valueOrNull === null ? null : sanitiseAchDiagnosticity(valueOrNull);
  if (valueOrNull !== null && !value) return false;
  const before = sanitiseAchDiagnosticity(analystState.ach?.diagnosticity?.[id]) || null;
  if (before === value) return false;
  const next = sanitiseAchState(analystState.ach);
  if (value && !Object.prototype.hasOwnProperty.call(next.diagnosticity, id)) {
    const unionSize = new Set([...Object.keys(next.ratings || {}),
      ...Object.keys(next.diagnosticity || {})]).size;
    if (unionSize >= 200 && !Object.prototype.hasOwnProperty.call(next.ratings, id)) {
      showCaseWarning('ACH worksheet has reached the 200-pin worksheet limit.');
      return false;
    }
  }
  if (value) next.diagnosticity[id] = value;
  else delete next.diagnosticity[id];
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_diagnosticity_set', pin: pinnedItems.find(item => item.localId === id) || null, targetPinId: id,
    before, after: value })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function setAchHypothesisNote(hypothesisId, text) {
  if (!ACH_HYPOTHESES.some(h => h.id === hypothesisId) || typeof text !== 'string'
      || text.trim().length > 2000) return false;
  const after = stripControls(text, 2000).trim();
  const before = analystState.ach?.hypothesisNotes?.[hypothesisId] || '';
  if (before === after) return false;
  const next = sanitiseAchState(analystState.ach);
  if (after) next.hypothesisNotes[hypothesisId] = after;
  else delete next.hypothesisNotes[hypothesisId];
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_hypothesis_note_set', hypothesisId,
    before, after })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function addAchAssumption({ text, basisPinIds = [], status = 'untested', note = '' } = {}) {
  if (analystState.ach.assumptions.length >= 50) {
    showCaseWarning('ACH assumptions are full in this browser.');
    return null;
  }
  if (typeof text !== 'string' || text.trim().length > 1000
      || typeof note !== 'string' || note.trim().length > 1000
      || !Array.isArray(basisPinIds) || basisPinIds.length > 20
      || basisPinIds.some(id => typeof id !== 'string' || id.length > 128)
      || !ACH_ASSUMPTION_STATUSES.includes(status)) return null;
  const entry = sanitiseAchAssumption({
    id: stripControls(localId('assumption'), 128),
    text, basisPinIds, status, note,
  });
  if (!entry) return null;
  const next = sanitiseAchState(analystState.ach);
  if (next.assumptions.some(item => item.id === entry.id)) entry.id = stripControls(localId('assumption'), 128);
  next.assumptions.push(entry);
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_assumption_added', assumptionId: entry.id, after: entry })) {
    analystState.ach = old;
    return null;
  }
  return entry;
}

function updateAchAssumption(id, patch = {}) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const index = next.assumptions.findIndex(item => item.id === entryId);
  if (index < 0) return false;
  const before = next.assumptions[index];
  const allowed = {};
  for (const key of ['text', 'basisPinIds', 'status', 'note']) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) allowed[key] = patch[key];
  }
  if ((Object.prototype.hasOwnProperty.call(allowed, 'text') && (typeof allowed.text !== 'string' || allowed.text.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'note') && (typeof allowed.note !== 'string' || allowed.note.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'basisPinIds') && (!Array.isArray(allowed.basisPinIds)
        || allowed.basisPinIds.length > 20 || allowed.basisPinIds.some(id => typeof id !== 'string' || id.length > 128)))
      || (Object.prototype.hasOwnProperty.call(allowed, 'status') && !ACH_ASSUMPTION_STATUSES.includes(allowed.status))) return false;
  const after = sanitiseAchAssumption({ ...before, ...allowed });
  if (!after || JSON.stringify(before) === JSON.stringify(after)) return false;
  next.assumptions[index] = after;
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_assumption_updated', assumptionId: entryId,
    before, after })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function removeAchAssumption(id) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const before = next.assumptions.find(item => item.id === entryId);
  if (!before) return false;
  const unlinkedSensitivityIds = [];
  next.assumptions = next.assumptions.filter(item => item.id !== entryId);
  for (const sensitivity of next.sensitivity) {
    if (sensitivity.assumptionId === entryId) {
      sensitivity.assumptionId = null;
      unlinkedSensitivityIds.push(sensitivity.id);
    }
  }
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_assumption_removed', assumptionId: entryId,
    before, unlinkedSensitivityIds })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function addAchSensitivity({ text, targetPinId = null, assumptionId = null,
  affectedHypothesisIds = [], outcome = 'unsure', note = '' } = {}) {
  if (analystState.ach.sensitivity.length >= 50) {
    showCaseWarning('ACH sensitivity entries are full in this browser.');
    return null;
  }
  if (typeof text !== 'string' || text.trim().length > 1000
      || typeof note !== 'string' || note.trim().length > 1000
      || (targetPinId !== null && (typeof targetPinId !== 'string' || targetPinId.length > 128))
      || (assumptionId !== null && (typeof assumptionId !== 'string' || assumptionId.length > 128))
      || !Array.isArray(affectedHypothesisIds) || affectedHypothesisIds.length > 6
      || affectedHypothesisIds.some(id => !ACH_HYPOTHESES.some(h => h.id === id))
      || !ACH_SENSITIVITY_OUTCOMES.includes(outcome)) return null;
  const entry = sanitiseAchSensitivity({
    id: stripControls(localId('sensitivity'), 128),
    text, targetPinId, assumptionId, affectedHypothesisIds, outcome, note,
  });
  if (!entry) return null;
  const next = sanitiseAchState(analystState.ach);
  next.sensitivity.push(entry);
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_sensitivity_added', sensitivityId: entry.id, after: entry })) {
    analystState.ach = old;
    return null;
  }
  return entry;
}

function updateAchSensitivity(id, patch = {}) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const index = next.sensitivity.findIndex(item => item.id === entryId);
  if (index < 0) return false;
  const before = next.sensitivity[index];
  const allowed = {};
  for (const key of ['text', 'targetPinId', 'assumptionId', 'affectedHypothesisIds', 'outcome', 'note']) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) allowed[key] = patch[key];
  }
  if ((Object.prototype.hasOwnProperty.call(allowed, 'text') && (typeof allowed.text !== 'string' || allowed.text.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'note') && (typeof allowed.note !== 'string' || allowed.note.trim().length > 1000))
      || (Object.prototype.hasOwnProperty.call(allowed, 'targetPinId') && allowed.targetPinId !== null
        && (typeof allowed.targetPinId !== 'string' || allowed.targetPinId.length > 128))
      || (Object.prototype.hasOwnProperty.call(allowed, 'assumptionId') && allowed.assumptionId !== null
        && (typeof allowed.assumptionId !== 'string' || allowed.assumptionId.length > 128))
      || (Object.prototype.hasOwnProperty.call(allowed, 'affectedHypothesisIds')
        && (!Array.isArray(allowed.affectedHypothesisIds) || allowed.affectedHypothesisIds.length > 6
          || allowed.affectedHypothesisIds.some(h => !ACH_HYPOTHESES.some(x => x.id === h))))
      || (Object.prototype.hasOwnProperty.call(allowed, 'outcome') && !ACH_SENSITIVITY_OUTCOMES.includes(allowed.outcome))) return false;
  const after = sanitiseAchSensitivity({ ...before, ...allowed });
  if (!after || JSON.stringify(before) === JSON.stringify(after)) return false;
  next.sensitivity[index] = after;
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_sensitivity_updated', sensitivityId: entryId,
    before, after })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function removeAchSensitivity(id) {
  const entryId = typeof id === 'string' ? stripControls(id, 128).trim() : '';
  const next = sanitiseAchState(analystState.ach);
  const before = next.sensitivity.find(item => item.id === entryId);
  if (!before) return false;
  next.sensitivity = next.sensitivity.filter(item => item.id !== entryId);
  const old = analystState.ach;
  analystState.ach = next;
  if (!recordAnalystAction({ type: 'ach_sensitivity_removed', sensitivityId: entryId, before })) {
    analystState.ach = old;
    return false;
  }
  return true;
}

function clearAchWorksheet() {
  const before = sanitiseAchState(analystState.ach);
  if (!Object.keys(before.ratings).length && !Object.keys(before.diagnosticity).length
      && !Object.keys(before.hypothesisNotes).length && !before.assumptions.length
      && !before.sensitivity.length) return false;
  analystState.ach = emptyAchState();
  if (analystState.actions.length >= ANALYST_MAX_ACTIONS) {
    const saved = saveAnalystState();
    if (!saved) {
      analystState.ach = before;
      showCaseWarning('ACH worksheet could not be cleared because the save was refused. Reload or export the case bundle.');
      return false;
    } else {
      analystBaselineAch = emptyAchState();
      analystBaselineState = analystStateBaseline(analystState);
      showCaseWarning('ACH worksheet cleared, but the clear could not be added to the full analyst log. Export a case bundle to keep the audit trail.');
      return true;
    }
  }
  let action = recordAnalystAction({ type: 'ach_cleared', before,
    beforeOmitted: false });
  if (!action) {
    // Try the size-safe omitted-before audit entry.
    analystState.ach = emptyAchState();
    action = recordAnalystAction({ type: 'ach_cleared', before: null,
      beforeOmitted: true });
  }
  if (!action) {
    // Cross-tab/storage refusal must not leave unsaved worksheet changes.
    analystState.ach = before;
  }
  return Boolean(action);
}

function achFieldKey(action) {
  if (!action || !action.type) return null;
  if (action.type === 'ach_rating_set') return `rating:${action.targetPinId || ''}:${action.hypothesisId || ''}`;
  if (action.type === 'ach_diagnosticity_set') return `diagnosticity:${action.targetPinId || ''}`;
  if (action.type === 'ach_hypothesis_note_set') return `hypothesis-note:${action.hypothesisId || ''}`;
  if (action.type.startsWith('ach_assumption_')) return `assumption:${action.assumptionId || ''}`;
  if (action.type.startsWith('ach_sensitivity_')) return `sensitivity:${action.sensitivityId || ''}`;
  if (action.type === 'ach_cleared') return 'ach:clear';
  return action.achFieldKey || null;
}

function achActionCurrentMatchesAfter(action) {
  const ach = sanitiseAchState(analystState.ach);
  if (action.type === 'ach_rating_set') {
    return (ach.ratings[action.targetPinId]?.[action.hypothesisId] || null) === (action.after || null);
  }
  if (action.type === 'ach_diagnosticity_set') {
    return (ach.diagnosticity[action.targetPinId] || null) === (action.after || null);
  }
  if (action.type === 'ach_hypothesis_note_set') {
    return (ach.hypothesisNotes[action.hypothesisId] || '') === (action.after || '');
  }
  if (action.type === 'ach_assumption_added') {
    return ach.assumptions.some(item => item.id === action.assumptionId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_assumption_updated') {
    return ach.assumptions.some(item => item.id === action.assumptionId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_assumption_removed') {
    if (ach.assumptions.some(item => item.id === action.assumptionId)) return false;
    for (const sensitivityId of action.unlinkedSensitivityIds || []) {
      const sensitivity = ach.sensitivity.find(item => item.id === sensitivityId);
      if (!sensitivity || sensitivity.assumptionId !== null) return false;
    }
    return true;
  }
  if (action.type === 'ach_sensitivity_added') {
    return ach.sensitivity.some(item => item.id === action.sensitivityId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_sensitivity_updated') {
    return ach.sensitivity.some(item => item.id === action.sensitivityId
      && JSON.stringify(item) === JSON.stringify(action.after));
  }
  if (action.type === 'ach_sensitivity_removed') return !ach.sensitivity.some(item => item.id === action.sensitivityId);
  if (action.type === 'ach_cleared') return JSON.stringify(ach) === JSON.stringify(emptyAchState());
  return false;
}

function canRevertAnalystAction(actionId) {
  const actions = analystState.actions;
  const index = actions.findIndex(action => action.id === actionId);
  const entry = actions[index];
  const achType = entry && entry.type && entry.type.startsWith('ach_');
  if (achType) {
    if (entry.type === 'ach_cleared' && (entry.beforeOmitted || entry.before === null)) return false;
    const key = achFieldKey(entry);
    if (!key) return false;
    for (let i = index + 1; i < actions.length; i++) {
      const later = actions[i];
      if (later.type === 'ach_cleared' && later.reverts !== entry.id
          && entry.type !== 'ach_cleared') return false;
      if (entry.type === 'ach_cleared' && later.type
          && later.type.startsWith('ach_') && !later.reverts) return false;
      if (!later.reverts && achFieldKey(later) === key) return false;
      if (later.reverts === actionId) return false;
      if (entry.type === 'ach_assumption_removed'
          && later.type && later.type.startsWith('ach_sensitivity_')
          && (entry.unlinkedSensitivityIds || []).includes(later.sensitivityId)) return false;
    }
    if (!achActionCurrentMatchesAfter(entry)) return false;
    return true;
  }
  if (!entry || !entry.field || actions.slice(index + 1).some(action =>
    action.reverts === actionId || analystActionFieldKey(action) === analystActionFieldKey(entry))) return false;
  if (entry.field === 'requirement') {
    return JSON.stringify(sanitiseAnalystRequirement(analystState.requirement))
      === JSON.stringify(sanitiseAnalystRequirement(entry.next));
  }
  if (entry.field === 'case_handling') {
    return JSON.stringify(sanitiseHandlingPair(analystState.caseHandling
      ? { code: analystState.caseHandling, note: analystState.caseHandlingNote } : null))
      === JSON.stringify(sanitiseHandlingPair(entry.next));
  }
  if (entry.field === 'pivot_lead') {
    const key = entry.next?.key || entry.prev?.key;
    const record = analystState.pivotLeadReviews.find(item => item.key === key);
    return (record?.state || null) === (entry.next?.state || null);
  }
  if (entry.field === 'next_probe') {
    const key = entry.next?.key || entry.prev?.key;
    if (entry.type.startsWith('cluster_suggestion_')) {
      const record = analystState.clusterSuggestionDismissals.find(item => item.key === key);
      return entry.next?.state === 'dismissed' ? Boolean(record && record.restoredAt === null)
        : entry.next?.state === 'restored' ? Boolean(record && record.restoredAt !== null)
          : !record;
    }
    if (['next_probe_dismiss', 'next_probe_restore'].includes(entry.type)) {
      const record = analystState.nextProbeDismissals.find(item => item.key === key);
      return entry.next?.state === 'dismissed' ? Boolean(record && record.restoredAt === null)
        : Boolean(record && record.restoredAt !== null);
    }
    const task = analystState.nextProbeTasks.filter(item => item.key === key)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (entry.next?.state === null) return !task;
    return Boolean(task && (entry.next?.state === 'done' ? task.doneAt : !task.doneAt));
  }
  const pin = pinnedItems.find(item => item.localId === entry.targetPinId);
  if (!pin) return true;
  const current = entry.field === 'grade' ? sanitiseAnalystGrade(pin.analystGrade)
    : entry.field === 'disposition'
      ? (ANALYST_DISPOSITIONS.includes(pin.analystDisposition) ? pin.analystDisposition : 'unreviewed')
      : entry.field === 'cluster' ? sanitiseAnalystClusterRef(pin.analystCluster)
        : sanitiseHandlingPair(pin.analystHandling ? { code: pin.analystHandling, note: pin.analystHandlingNote } : null);
  const expected = entry.field === 'grade' ? sanitiseAnalystGrade(entry.next)
    : entry.field === 'disposition' ? entry.next
      : entry.field === 'cluster' ? sanitiseAnalystClusterRef(entry.next) : sanitiseHandlingPair(entry.next);
  return JSON.stringify(current) === JSON.stringify(expected);
}

function analystActionFieldKey(action) {
  if (!action?.field) return '';
  const target = action.field === 'requirement' || action.field === 'case_handling'
    ? 'case' : ['next_probe', 'pivot_lead'].includes(action.field)
      ? (action.prev?.key || action.next?.key || '') : (action.targetPinId || '');
  return `${action.field}|${target}`;
}

function revertAnalystAction(actionId, reason = '') {
  const actions = analystState.actions;
  const index = actions.findIndex(action => action.id === actionId);
  const entry = actions[index];
  if (!canRevertAnalystAction(actionId)) {
    showCaseWarning('Only the latest unreverted change to this field can be reverted.');
    return false;
  }
  if (entry.type && entry.type.startsWith('ach_')) {
    const oldAch = sanitiseAchState(analystState.ach);
    const inverse = JSON.parse(JSON.stringify(oldAch));
    if (entry.type === 'ach_rating_set') {
      if (entry.before === null) {
        delete inverse.ratings[entry.targetPinId]?.[entry.hypothesisId];
        if (inverse.ratings[entry.targetPinId] && !Object.keys(inverse.ratings[entry.targetPinId]).length) delete inverse.ratings[entry.targetPinId];
      } else {
        inverse.ratings[entry.targetPinId] = inverse.ratings[entry.targetPinId] || {};
        inverse.ratings[entry.targetPinId][entry.hypothesisId] = entry.before;
      }
    } else if (entry.type === 'ach_diagnosticity_set') {
      if (entry.before === null) delete inverse.diagnosticity[entry.targetPinId];
      else inverse.diagnosticity[entry.targetPinId] = entry.before;
    } else if (entry.type === 'ach_hypothesis_note_set') {
      if (entry.before) inverse.hypothesisNotes[entry.hypothesisId] = entry.before;
      else delete inverse.hypothesisNotes[entry.hypothesisId];
    } else if (entry.type === 'ach_assumption_added') {
      inverse.assumptions = inverse.assumptions.filter(item => item.id !== entry.assumptionId);
    } else if (entry.type === 'ach_assumption_updated') {
      const index = inverse.assumptions.findIndex(item => item.id === entry.assumptionId);
      if (index >= 0) inverse.assumptions[index] = sanitiseAchAssumption(entry.before);
    } else if (entry.type === 'ach_assumption_removed') {
      inverse.assumptions.push(sanitiseAchAssumption(entry.before));
      for (const sensitivityId of entry.unlinkedSensitivityIds || []) {
        const sensitivity = inverse.sensitivity.find(item => item.id === sensitivityId);
        if (sensitivity) sensitivity.assumptionId = entry.assumptionId;
      }
    } else if (entry.type === 'ach_sensitivity_added') {
      inverse.sensitivity = inverse.sensitivity.filter(item => item.id !== entry.sensitivityId);
    } else if (entry.type === 'ach_sensitivity_updated') {
      const index = inverse.sensitivity.findIndex(item => item.id === entry.sensitivityId);
      if (index >= 0) inverse.sensitivity[index] = sanitiseAchSensitivity(entry.before);
    } else if (entry.type === 'ach_sensitivity_removed') {
      inverse.sensitivity.push(sanitiseAchSensitivity(entry.before));
    } else if (entry.type === 'ach_cleared') {
      if (!entry.beforeOmitted) analystState.ach = sanitiseAchState(entry.before);
    }
    if (entry.type !== 'ach_cleared') analystState.ach = sanitiseAchState(inverse);
    const action = recordAnalystAction({ type: 'revert', reason,
      reverts: entry.id, field: null, targetPinId: entry.targetPinId || null,
      targetLabel: entry.targetLabel || '' });
    if (!action) {
      analystState.ach = oldAch;
      return false;
    }
    return true;
  }
  if (entry.field === 'pivot_lead') {
    const key = entry.next?.key || entry.prev?.key;
    const old = analystState.pivotLeadReviews.slice();
    const current = old.find(item => item.key === key) || null;
    const previous = entry.beforeReview;
    if (entry.prev?.state && (!previous || previous.key !== key || previous.state !== entry.prev.state)) return false;
    analystState.pivotLeadReviews = old.filter(item => item.key !== key);
    if (previous) analystState.pivotLeadReviews.push(previous);
    if (!recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel, reason,
      field: 'pivot_lead', prev: { key, state: current?.state || null },
      next: { key, state: previous?.state || null }, beforeReview: current,
      afterReview: previous, reverts: entry.id })) {
      analystState.pivotLeadReviews = old;
      return false;
    }
    return true;
  }
  if (entry.field === 'next_probe') {
    const key = entry.next?.key || entry.prev?.key;
    const previousState = entry.next?.state || null;
    let restored = false;
    if (entry.type.startsWith('cluster_suggestion_')) {
      const dismissal = analystState.clusterSuggestionDismissals.find(item => item.key === key);
      if (!dismissal) return false;
      const old = dismissal.restoredAt;
      dismissal.restoredAt = entry.prev?.state === 'dismissed' ? null : new Date().toISOString();
      restored = recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel,
        reason, field: 'next_probe', prev: { key, state: previousState },
        next: entry.prev, reverts: entry.id });
      if (!restored) dismissal.restoredAt = old;
    } else if (previousState === 'tasked' || previousState === 'done') {
      const task = analystState.nextProbeTasks.filter(item => item.key === key)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      if (task) {
        const old = { ...task };
        if (entry.prev?.state === null) analystState.nextProbeTasks =
          analystState.nextProbeTasks.filter(item => item.id !== task.id);
        else {
          task.doneAt = entry.prev.state === 'done' ? new Date().toISOString() : null;
          task.updatedAt = new Date().toISOString();
        }
        restored = recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel,
          reason, field: 'next_probe', prev: { key, state: previousState },
          next: entry.prev, reverts: entry.id });
        if (!restored) {
          if (entry.prev?.state === null) analystState.nextProbeTasks.push(old);
          else Object.assign(task, old);
        }
      }
    } else {
      const dismissal = analystState.nextProbeDismissals.find(item => item.key === key);
      if (dismissal) {
        const old = dismissal.restoredAt;
        dismissal.restoredAt = entry.prev?.state === 'dismissed' ? null : new Date().toISOString();
        restored = recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel,
          reason, field: 'next_probe', prev: { key, state: previousState },
          next: entry.prev, reverts: entry.id });
        if (!restored) dismissal.restoredAt = old;
      }
    }
    return restored;
  }
  if (entry.field === 'case_handling') {
    const current = sanitiseHandlingPair(analystState.caseHandling
      ? { code: analystState.caseHandling, note: analystState.caseHandlingNote } : null);
    analystState.caseHandling = entry.prev?.code || null;
    analystState.caseHandlingNote = entry.prev?.note || '';
    if (!recordAnalystAction({ type: 'revert', targetLabel: entry.targetLabel, reason,
      field: 'case_handling', prev: current, next: entry.prev, reverts: entry.id })) {
      analystState.caseHandling = current?.code || null;
      analystState.caseHandlingNote = current?.note || '';
      return false;
    }
    return true;
  }
  const pin = entry.field === 'requirement' ? null : pinnedItems.find(item => item.localId === entry.targetPinId);
  const property = ({ grade: 'analystGrade', disposition: 'analystDisposition',
    cluster: 'analystCluster', handling: 'analystHandling' })[entry.field];
  const oldValue = pin ? pin[property] : undefined;
  const current = entry.field === 'requirement' ? sanitiseAnalystRequirement(analystState.requirement)
    : pin ? entry.field === 'grade' ? sanitiseAnalystGrade(pin[property])
      : entry.field === 'disposition' ? (ANALYST_DISPOSITIONS.includes(pin[property]) ? pin[property] : 'unreviewed')
        : entry.field === 'cluster' ? sanitiseAnalystClusterRef(pin[property])
          : sanitiseHandlingPair(pin[property] ? { code: pin[property], note: pin.analystHandlingNote } : null)
      : entry.next;
  const previous = entry.field === 'handling' ? sanitiseHandlingPair(entry.prev) : entry.prev;
  if (entry.field === 'requirement') analystState.requirement = entry.prev;
  else if (pin && entry.field === 'handling') {
    pin.analystHandling = previous?.code || null;
    pin.analystHandlingNote = previous?.note || '';
  } else if (pin) pin[property] = previous;
  const action = recordAnalystAction({ type: 'revert', pin, reason, field: entry.field,
    prev: current, next: previous, reverts: entry.id,
    targetPinId: entry.targetPinId, targetLabel: entry.targetLabel });
  if (!action) {
    if (entry.field === 'requirement') analystState.requirement = current;
    else if (pin) {
      if (oldValue === undefined) delete pin[property]; else pin[property] = oldValue;
      if (entry.field === 'handling') pin.analystHandlingNote = current?.note || '';
    }
    return false;
  }
  if (pin) pinStore.putPin(pin);
  return true;
}

function taskNextProbe(candidate, reason = '') {
  const username = normaliseProbeUsername((typeof lastScannedTarget !== 'undefined' && lastScannedTarget)
    || ($('usernameInput') || {}).value || '');
  const sourceKey = analystSourceKey(candidate);
  if (!candidate || !username || !sourceKey || !['unknown', 'blocked'].includes(candidate.status)) return false;
  const key = nextProbeKey(username, sourceKey);
  if (analystState.nextProbeTasks.some(task => task.key === key && !task.doneAt)) return false;
  if (analystState.nextProbeTasks.length >= NEXT_PROBE_TASK_LIMIT) {
    showCaseWarning('Manual-check task limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const now = new Date().toISOString();
  const item = {
    id: localId('task'), key, sourceKey, username,
    label: `${stripControls(candidate.name || 'Source', 200).trim()} @${username}`.slice(0, 300),
    category: stripControls(candidate.category || '', 100).trim(),
    status: stripControls(candidate.status, 50).trim(),
    url: typeof candidate.url === 'string' && safeUrl(candidate.url) !== '#' ? safeUrl(candidate.url) : '',
    reason: stripControls(reason, 1000).trim(), createdAt: now, doneAt: null, updatedAt: now,
  };
  analystState.nextProbeTasks.push(item);
  if (!recordAnalystAction({ type: 'next_probe_task', targetLabel: item.label,
    reason: item.reason, field: 'next_probe', prev: { key, state: null }, next: { key, state: 'tasked' } })) {
    analystState.nextProbeTasks.pop();
    return false;
  }
  return true;
}

function setPivotLeadReview(lead, state, reason = '') {
  if (!lead || !['vetted', 'rejected', null].includes(state)) return false;
  const key = lead.key;
  const identity = sanitisePivotLeadReviews([{
    key, kind: lead.kind, label: lead.handle ? `@${lead.handle}` : lead.domain,
    state: 'vetted', reason: '', sourcePinIds: [], reviewedAt: new Date().toISOString(),
  }])[0];
  if (!identity) return false;
  const old = analystState.pivotLeadReviews.find(item => item.key === key) || null;
  if (!state && !old) return false;
  const record = state ? sanitisePivotLeadReviews([{
    key, kind: lead.kind, label: lead.handle ? `@${lead.handle}` : lead.domain,
    state, reason, sourcePinIds: [...new Set((lead.sources || []).map(source => source.pinId))],
    reviewedAt: new Date().toISOString(),
  }])[0] : null;
  if (state && !record) return false;
  if (!old && analystState.pivotLeadReviews.length >= PIVOT_LEAD_REVIEW_LIMIT) {
    showCaseWarning('Pivot lead review limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const previous = analystState.pivotLeadReviews.slice();
  analystState.pivotLeadReviews = previous.filter(item => item.key !== key);
  if (record) analystState.pivotLeadReviews.push(record);
  if (!recordAnalystAction({ type: state ? `pivot_lead_${state}` : 'pivot_lead_review_cleared',
    targetLabel: record?.label || old.label, reason: record?.reason || '',
    field: 'pivot_lead', prev: { key, state: old?.state || null },
    next: { key, state }, beforeReview: old, afterReview: record })) {
    analystState.pivotLeadReviews = previous;
    return false;
  }
  return true;
}

function dismissNextProbe(candidate, reason = '') {
  const username = normaliseProbeUsername((typeof lastScannedTarget !== 'undefined' && lastScannedTarget)
    || ($('usernameInput') || {}).value || '');
  const sourceKey = analystSourceKey(candidate);
  const cleanReason = stripControls(reason, 1000).trim();
  if (!candidate || !username || !sourceKey || !cleanReason) return false;
  const key = nextProbeKey(username, sourceKey);
  const now = new Date().toISOString();
  let record = analystState.nextProbeDismissals.find(item => item.key === key);
  const previous = record ? { key, state: record.restoredAt === null ? 'dismissed' : 'restored' } : null;
  if (!record && analystState.nextProbeDismissals.length >= NEXT_PROBE_DISMISSAL_LIMIT) {
    showCaseWarning('Recommendation dismissal limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const old = record ? { ...record } : null;
  if (!record) {
    record = { key, sourceKey, username, label: `${candidate.name} @${username}`.slice(0, 300),
      reason: cleanReason, dismissedAt: now, restoredAt: null };
    analystState.nextProbeDismissals.push(record);
  } else Object.assign(record, { sourceKey, username, label: `${candidate.name} @${username}`.slice(0, 300),
    reason: cleanReason, dismissedAt: now, restoredAt: null });
  if (!recordAnalystAction({ type: 'next_probe_dismiss', targetLabel: record.label,
    reason: cleanReason, field: 'next_probe', prev: previous, next: { key, state: 'dismissed' } })) {
    if (old) Object.assign(record, old);
    else analystState.nextProbeDismissals.pop();
    return false;
  }
  return true;
}

function restoreNextProbeDismissal(key) {
  const record = analystState.nextProbeDismissals.find(item => item.key === key && item.restoredAt === null);
  if (!record) return false;
  const previous = { key, state: 'dismissed' };
  record.restoredAt = new Date().toISOString();
  if (!recordAnalystAction({ type: 'next_probe_restore', targetLabel: record.label,
    field: 'next_probe', prev: previous, next: { key, state: 'restored' } })) {
    record.restoredAt = null;
    return false;
  }
  return true;
}

function setNextProbeTaskDone(taskId, done) {
  const task = analystState.nextProbeTasks.find(item => item.id === taskId);
  if (!task || typeof done !== 'boolean') return false;
  const previous = { doneAt: task.doneAt, updatedAt: task.updatedAt };
  if (Boolean(previous.doneAt) === done) return false;
  task.doneAt = done ? new Date().toISOString() : null;
  task.updatedAt = new Date().toISOString();
  if (!recordAnalystAction({ type: done ? 'next_probe_task_done' : 'next_probe_task_reopen',
    targetLabel: task.label, field: 'next_probe',
    prev: { key: task.key, state: done ? 'tasked' : 'done' },
    next: { key: task.key, state: done ? 'done' : 'tasked' } })) {
    task.doneAt = previous.doneAt;
    task.updatedAt = previous.updatedAt;
    return false;
  }
  return true;
}

function createCluster(label, note = '') {
  const cleanLabel = stripControls(label, 120).trim();
  if (!cleanLabel) return null;
  if (analystState.clusters.length >= ANALYST_CLUSTER_LIMIT) {
    showCaseWarning('Cluster limit reached in this browser — export your case bundle before adding more.');
    return null;
  }
  const cluster = { id: localId('cluster'), label: cleanLabel,
    createdAt: new Date().toISOString(), note: stripControls(note, 500).trim() };
  analystState.clusters.push(cluster);
  if (!recordAnalystAction({ type: 'cluster_create', targetLabel: cluster.label,
    reason: cluster.note, field: null })) {
    analystState.clusters.pop();
    return null;
  }
  return cluster;
}

function renameCluster(clusterId, label, reason = '') {
  const cluster = analystState.clusters.find(item => item.id === clusterId);
  const cleanLabel = stripControls(label, 120).trim();
  if (!cluster || !cleanLabel || cluster.label === cleanLabel) return false;
  const previous = cluster.label;
  const oldRefs = pinnedItems.filter(pin => pin.analystCluster?.id === clusterId)
    .map(pin => [pin, pin.analystCluster]);
  cluster.label = cleanLabel;
  for (const [pin] of oldRefs) {
    pin.analystCluster = { id: clusterId, label: cleanLabel };
    pinStore.putPin(pin);
  }
  if (!recordAnalystAction({ type: 'cluster_rename', targetLabel: cleanLabel,
    reason: stripControls(reason, 1000).trim() || `${previous} → ${cleanLabel}`, field: null })) {
    cluster.label = previous;
    for (const [pin, ref] of oldRefs) { pin.analystCluster = ref; pinStore.putPin(pin); }
    return false;
  }
  return true;
}

function assignPinCluster(pin, clusterIdOrNull, reason = '') {
  if (!pin) return false;
  const cluster = clusterIdOrNull === null ? null
    : analystState.clusters.find(item => item.id === clusterIdOrNull);
  if (clusterIdOrNull !== null && !cluster) return false;
  const previous = sanitiseAnalystClusterRef(pin.analystCluster);
  const next = cluster ? { id: cluster.id, label: cluster.label } : null;
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  pin.analystCluster = next;
  if (!recordAnalystAction({ type: 'cluster_assign', pin, reason, field: 'cluster', prev: previous, next })) {
    if (previous) pin.analystCluster = previous; else delete pin.analystCluster;
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function confirmClusterSuggestion(suggestion, clusterIdOrNewLabel) {
  if (!suggestion || !Array.isArray(suggestion.pinIds)) return false;
  let cluster = analystState.clusters.find(item => item.id === clusterIdOrNewLabel);
  const createNew = !cluster;
  const pins = suggestion.pinIds.map(pinId => pinnedItems.find(item => item.localId === pinId)).filter(Boolean);
  const changedPins = pins.filter(pin => pin.analystCluster?.id !== (cluster?.id || null));
  if (!changedPins.length) return false;
  if (analystState.actions.length + changedPins.length + Number(createNew) > ANALYST_MAX_ACTIONS) {
    showCaseWarning('Analyst action limit reached in this browser — export your case bundle before confirming this suggestion.');
    return false;
  }
  if (createNew && analystState.clusters.length >= ANALYST_CLUSTER_LIMIT) {
    showCaseWarning('Cluster limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const oldActions = analystState.actions.slice();
  const oldClusters = analystState.clusters.slice();
  const oldRefs = changedPins.map(pin => [pin, pin.analystCluster]);
  const rollback = () => {
    analystState.actions = oldActions;
    analystState.clusters = oldClusters;
    for (const [pin, ref] of oldRefs) {
      if (ref === undefined) delete pin.analystCluster; else pin.analystCluster = ref;
    }
  };
  if (createNew) {
    const label = stripControls(clusterIdOrNewLabel, 120).trim();
    if (!label) return false;
    cluster = { id: localId('cluster'), label, createdAt: new Date().toISOString(), note: '' };
    analystState.clusters.push(cluster);
    if (!recordAnalystAction({ type: 'cluster_create', targetLabel: label, field: null }, false)) {
      rollback();
      return false;
    }
  }
  const reason = `Confirmed suggestion: ${suggestion.detail}`;
  for (const pin of changedPins) {
    const previous = sanitiseAnalystClusterRef(pin.analystCluster);
    const next = { id: cluster.id, label: cluster.label };
    pin.analystCluster = next;
    if (!recordAnalystAction({ type: 'cluster_assign', pin, reason, field: 'cluster', prev: previous, next }, false)) {
      rollback();
      return false;
    }
  }
  if (!saveAnalystState()) {
    rollback();
    return false;
  }
  for (const pin of changedPins) pinStore.putPin(pin);
  if (typeof renderAnalystLog === 'function') renderAnalystLog();
  return true;
}

function dismissClusterSuggestion(suggestion, reason = '') {
  const cleanReason = stripControls(reason, 1000).trim();
  if (!suggestion || !suggestion.key || !cleanReason) return false;
  const previous = analystState.clusterSuggestionDismissals.find(item => item.key === suggestion.key);
  if (!previous && analystState.clusterSuggestionDismissals.length >= CLUSTER_SUGGESTION_DISMISSAL_LIMIT) {
    showCaseWarning('Suggestion dismissal limit reached in this browser — export your case bundle before adding more.');
    return false;
  }
  const old = previous ? { ...previous } : null;
  const item = previous || { key: stripControls(suggestion.key, 500000).trim(), basis: suggestion.basis,
    dismissedAt: new Date().toISOString(), restoredAt: null };
  Object.assign(item, { dismissedAt: new Date().toISOString(), restoredAt: null });
  if (!previous) analystState.clusterSuggestionDismissals.push(item);
  const targetLabel = suggestion.pinLabels.join(', ').slice(0, 300);
  if (!recordAnalystAction({ type: 'cluster_suggestion_dismiss', targetLabel, reason: cleanReason,
    field: 'next_probe', prev: old ? { key: item.key, state: old.restoredAt ? 'restored' : 'dismissed' } : null,
    next: { key: item.key, state: 'dismissed' } })) {
    if (old) Object.assign(item, old); else analystState.clusterSuggestionDismissals.pop();
    return false;
  }
  return true;
}

function restoreClusterSuggestionDismissal(key) {
  const item = analystState.clusterSuggestionDismissals.find(record => record.key === key && record.restoredAt === null);
  if (!item) return false;
  item.restoredAt = new Date().toISOString();
  if (!recordAnalystAction({ type: 'cluster_suggestion_restore', field: 'next_probe',
    prev: { key, state: 'dismissed' }, next: { key, state: 'restored' } })) {
    item.restoredAt = null;
    return false;
  }
  return true;
}

function setPinHandling(pin, codeOrNull, note = '', reason = '') {
  if (!pin || (codeOrNull !== null && !ANALYST_HANDLING.includes(codeOrNull))) return false;
  const previous = sanitiseHandlingPair(pin.analystHandling
    ? { code: pin.analystHandling, note: pin.analystHandlingNote } : null);
  const next = codeOrNull ? sanitiseHandlingPair({ code: codeOrNull, note }) : null;
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  const cleanReason = stripControls(reason, 1000).trim();
  if ((codeOrNull === 'local_only' || codeOrNull === 'share_with_conditions'
      || (previous && (!next || handlingRank(next.code) < handlingRank(previous.code)))) && !cleanReason) return false;
  pin.analystHandling = next?.code || null;
  pin.analystHandlingNote = next?.note || '';
  if (!recordAnalystAction({ type: 'handling', pin, reason: cleanReason, field: 'handling', prev: previous, next })) {
    pin.analystHandling = previous?.code || null;
    pin.analystHandlingNote = previous?.note || '';
    return false;
  }
  pinStore.putPin(pin);
  return true;
}

function setCaseHandling(codeOrNull, note = '', reason = '') {
  if (codeOrNull !== null && !ANALYST_HANDLING.includes(codeOrNull)) return false;
  const previous = sanitiseHandlingPair(analystState.caseHandling
    ? { code: analystState.caseHandling, note: analystState.caseHandlingNote } : null);
  const next = codeOrNull ? sanitiseHandlingPair({ code: codeOrNull, note }) : null;
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  const cleanReason = stripControls(reason, 1000).trim();
  if ((codeOrNull === 'local_only' || codeOrNull === 'share_with_conditions'
      || (previous && (!next || handlingRank(next.code) < handlingRank(previous.code)))) && !cleanReason) return false;
  analystState.caseHandling = next?.code || null;
  analystState.caseHandlingNote = next?.note || '';
  if (!recordAnalystAction({ type: 'case_handling', reason: cleanReason,
    field: 'case_handling', prev: previous, next })) {
    analystState.caseHandling = previous?.code || null;
    analystState.caseHandlingNote = previous?.note || '';
    return false;
  }
  return true;
}

function exportEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  const out = {};
  for (const key of ['schemaVersion', 'classifierVersion', 'catalogueHash', 'evidenceHash']) {
    if (typeof evidence[key] === 'string') out[key] = stripControls(evidence[key], 1000);
    else if (typeof evidence[key] === 'number') out[key] = evidence[key];
  }
  if (typeof evidence.checkedAt === 'string') out.checkedAt = stripControls(evidence.checkedAt, 100);
  if (typeof evidence.method === 'string') out.method = stripControls(evidence.method, 100);
  if (typeof evidence.statusCode === 'number') out.statusCode = evidence.statusCode;
  return Object.keys(out).length ? out : null;
}

function exportProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return null;
  const out = {};
  for (const key of ['name', 'bio', 'location', 'joined', 'followers', 'following', 'posts',
    'verified', 'accountId', 'lastActive', 'contactEmail']) {
    if (!Object.prototype.hasOwnProperty.call(profile, key)) continue;
    const value = profile[key];
    if (typeof value === 'string') out[key] = stripControls(value, key === 'bio' ? 10000 : 1000);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'lastPosted') &&
      typeof profile.lastPosted === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(profile.lastPosted) &&
      typeof validEnrichmentDate === 'function' &&
      validEnrichmentDate(`${profile.lastPosted}T00:00:00Z`)) {
    out.lastPosted = profile.lastPosted;
  }
  for (const key of ['trustLevel', 'badgeCount', 'profileViews', 'timeRead']) {
    const value = profile[key];
    if (!Object.prototype.hasOwnProperty.call(profile, key) || !Number.isSafeInteger(value) || value < 0 ||
        (key === 'trustLevel' && value > 10)) continue;
    out[key] = value;
  }
  if (Object.prototype.hasOwnProperty.call(profile, 'groups') &&
      Array.isArray(profile.groups) && profile.groups.every(value => typeof value === 'string')) {
    out.groups = [...new Set(profile.groups.map(value => stripControls(value).trim().slice(0, 40)).filter(Boolean))].slice(0, 10);
  }
  for (const [key, max] of [['pronouns', 40], ['timezone', 64], ['title', 80]]) {
    if (Object.prototype.hasOwnProperty.call(profile, key) && typeof profile[key] === 'string') {
      out[key] = stripControls(profile[key]).trim().slice(0, max);
    }
  }
  for (const key of ['isAdmin', 'isModerator']) {
    if (Object.prototype.hasOwnProperty.call(profile, key) && typeof profile[key] === 'boolean') {
      out[key] = profile[key];
    }
  }
  out.picture = typeof profile.picture === 'string' ? (safeCaseUrl(profile.picture) === '#' ? null : safeCaseUrl(profile.picture)) : null;
  out.links = Array.isArray(profile.links)
    ? profile.links.filter(v => typeof v === 'string').map(v => safeCaseUrl(v)).filter(v => v !== '#').slice(0, 100)
    : [];
  out.linkedAccounts = Array.isArray(profile.linkedAccounts)
    ? profile.linkedAccounts.filter(v => v && typeof v === 'object').slice(0, 100).map(v => ({
        site: typeof v.site === 'string' ? stripControls(v.site, 200) : '',
        username: typeof v.username === 'string' ? stripControls(v.username, 200) : '',
        url: typeof v.url === 'string' ? (safeCaseUrl(v.url) === '#' ? null : safeCaseUrl(v.url)) : null,
      }))
    : [];
  return out;
}

function exportProvenance(provenance) {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return null;
  const out = {};
  for (const key of ['schemaVersion', 'classifierVersion', 'catalogueHash', 'evidenceHash', 'observedAt', 'captureId', 'caseId', 'handle', 'metadataHintsHash']) {
    if (typeof provenance[key] === 'string') out[key] = stripControls(provenance[key], 1000);
    else if (typeof provenance[key] === 'number') out[key] = provenance[key];
    else if (provenance[key] === null) out[key] = null;
  }
  if (provenance.source && typeof provenance.source === 'object' && !Array.isArray(provenance.source)) {
    out.source = {
      sourceId: typeof provenance.source.sourceId === 'string' ? stripControls(provenance.source.sourceId, 500) : null,
      name: typeof provenance.source.name === 'string' ? stripControls(provenance.source.name, 500) : null,
      // Additive url/host: omitted when absent so v1 pins round-trip exactly.
      ...(typeof provenance.source.url === 'string' && safeCaseUrl(provenance.source.url) !== '#'
        ? { url: stripControls(provenance.source.url, 2000) } : {}),
      ...(typeof provenance.source.host === 'string' && provenance.source.host
        ? { host: stripControls(provenance.source.host, 500) } : {}),
    };
  }
  if (provenance.decision && typeof provenance.decision === 'object' && !Array.isArray(provenance.decision)) {
    out.decision = {};
    if (typeof provenance.decision.status === 'string') out.decision.status = stripControls(provenance.decision.status, 100);
    if (typeof provenance.decision.confidence === 'number') out.decision.confidence = provenance.decision.confidence;
    if (Array.isArray(provenance.decision.reasonCodes)) {
      out.decision.reasonCodes = provenance.decision.reasonCodes.filter(v => typeof v === 'string').slice(0, 200).map(v => stripControls(v, 500));
    }
  }
  return Object.keys(out).length ? out : null;
}

function exportResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const out = {};
  for (const key of ['name', 'category', 'sourceId', 'status', 'statusCode', 'confidence',
    'reasonCodes', 'username', 'detectionMethod', 'localId', 'captureId']) {
    if (!Object.prototype.hasOwnProperty.call(result, key)) continue;
    const value = result[key];
    if (typeof value === 'string') out[key] = stripControls(value, key === 'name' ? 300 : 1000);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (key === 'reasonCodes' && Array.isArray(value)) {
      out.reasonCodes = value.filter(v => typeof v === 'string').slice(0, 200).map(v => stripControls(v, 500));
    }
  }
  out.url = typeof result.url === 'string' && safeCaseUrl(result.url) !== '#' ? stripControls(result.url, 2000) : null;
  out.profile = exportProfile(result.profile);
  out.evidence = exportEvidence(result.evidence);
  out.provenance = exportProvenance(result.provenance);
  if (result.avatarHash && (!result.avatarHash.status || result.avatarHash.status === 'ok')
      && /^[0-9a-f]{16}$/.test(result.avatarHash.hash)
      && isIsoTimestamp(result.avatarHash.observedAt)
      && (!result.avatarHash.pictureReference || (typeof contentPictureReference === 'function'
        && result.avatarHash.pictureReference === contentPictureReference(result.profile?.picture)))) {
    out.avatarHash = { hash: result.avatarHash.hash, observedAt: result.avatarHash.observedAt };
  }
  if (out.profile && typeof normaliseProfile === 'function' && typeof normaliseEnrichment === 'function') {
    const profile = normaliseProfile(out.profile);
    out.enrichment = profile ? normaliseEnrichment(result.enrichment, profile) : null;
  }
  if (typeof ANALYST_DISPOSITIONS !== 'undefined'
    && ANALYST_DISPOSITIONS.includes(result.analystDisposition)
    && result.analystDisposition !== 'unreviewed') {
    out.analystDisposition = result.analystDisposition;
  }
  if (typeof sanitiseAnalystGrade === 'function') {
    const grade = sanitiseAnalystGrade(result.analystGrade);
    if (grade) out.analystGrade = grade;
  }
  if (typeof sanitiseAnalystClusterRef === 'function') {
    const cluster = sanitiseAnalystClusterRef(result.analystCluster);
    if (cluster) out.analystCluster = cluster;
  }
  if (typeof sanitiseAnalystHandling === 'function') {
    const handling = sanitiseAnalystHandling(result.analystHandling);
    if (handling) out.analystHandling = handling;
    if (handling === 'share_with_conditions' && typeof result.analystHandlingNote === 'string') {
      out.analystHandlingNote = stripControls(result.analystHandlingNote, 500).trim().slice(0, 500);
    }
  }
  return out;
}

function exportCapture(capture, url) {
  if (!capture || typeof capture !== 'object') return null;
  const metadata = capture.metadata && typeof capture.metadata === 'object' ? exportMetadata(capture.metadata) : {};
  const captureTime = typeof capture.capturedAt === 'number' && Number.isFinite(capture.capturedAt)
    ? capture.capturedAt
    : (typeof capture.capturedAt === 'string' && isIsoTimestamp(capture.capturedAt)
      ? Date.parse(capture.capturedAt)
      : (typeof metadata.capturedAt === 'string' && isIsoTimestamp(metadata.capturedAt)
        ? Date.parse(metadata.capturedAt) : null));
  return {
    url: typeof url === 'string' && safeCaseUrl(url) !== '#' ? stripControls(url, 2000) : null,
    captureId: typeof capture.captureId === 'string' ? stripControls(capture.captureId, 200) : localId('capture'),
    capturedAt: captureTime,
    mimeType: safeImageMime(capture.mimeType),
    metadata,
    screenshotOmitted: true,
  };
}

function exportMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const out = {};
  for (const key of ['title', 'description', 'ogTitle', 'ogSiteName', 'author',
    'keywords', 'publishedTime', 'twitterCard', 'capturedAt']) {
    if (typeof metadata[key] === 'string'
      && (key !== 'capturedAt' || isIsoTimestamp(metadata[key]))) {
      out[key] = stripControls(metadata[key], key === 'description' ? 10000 : 1000);
    }
  }
  for (const key of ['url', 'ogImage', 'canonical']) {
    out[key] = typeof metadata[key] === 'string' && safeCaseUrl(metadata[key]) !== '#'
      ? stripControls(metadata[key], 2000) : null;
  }
  return out;
}

function buildCaseBundle(mode = 'full') {
  const screenshotOmissionNotice = 'Screenshots are omitted from case bundles.';
  if (!['full', 'redacted'].includes(mode)) throw new Error('Unsupported export mode.');
  const hasAnalystState = typeof analystState !== 'undefined'
    && typeof sanitiseAnalystState === 'function';
  const exportPlan = hasAnalystState && typeof planHandlingExport === 'function'
    ? planHandlingExport(pinnedItems, analystState)
    : { unmarkedCount: pinnedItems.length, redactionAvailable: false };
  if (mode === 'redacted' && !exportPlan.redactionAvailable) {
    throw new Error('Redacted export is unavailable when the whole case is marked local only.');
  }
  if (pinnedItems.length > 2000 || Object.keys(captures).length > 2000) {
    throw new Error('Case bundle contains too many pins or captures.');
  }
  const title = stripControls(($('npTitle') || {}).value || '', 200);
  const editor = $('npEditor') || {};
  const notesText = stripControls(editor.innerText || '', 100000);
  const caseId = ensureCurrentCaseId();
  const allPins = pinnedItems.slice(0, 2000).map(pin => {
    if (typeof ensurePinId === 'function') ensurePinId(pin);
    else if (!pin.localId) pin.localId = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const exported = exportResult(pin) || {};
    exported.localId = pin.localId;
    exported.pinnedAt = typeof pin.pinnedAt === 'number' ? pin.pinnedAt : Date.now();
    return exported;
  });
  const redacted = mode === 'redacted' ? buildRedactedExport(allPins, captures, analystState) : null;
  const pins = redacted ? redacted.pins : allPins;
  const captureSource = redacted ? redacted.captures : captures;
  const captureEntries = Object.keys(captureSource).slice(0, 2000)
    .map(url => exportCapture(captureSource[url], url)).filter(Boolean);
  const exportAnalyst = redacted ? redacted.analyst
    : hasAnalystState ? sanitiseAnalystState(analystState) : null;
  if (mode === 'redacted' && exportAnalyst) {
    exportAnalyst.redaction = {
      excludedLocalOnlyCount: redacted.excludedCount,
      redactedAt: new Date().toISOString(),
    };
  }
  const bundle = {
    bundleVersion: 1,
    schemaVersion: 1,
    evidenceSchemaVersion: 2,
    caseId,
    title,
    notesText,
    generatedAt: new Date().toISOString(),
    pins,
    captures: captureEntries,
    notes: screenshotOmissionNotice,
  };
  if (exportAnalyst) bundle.analyst = exportAnalyst;
  return bundle;
}

function validateCaseBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('Invalid case bundle.');
  if (bundle.bundleVersion !== 1 || bundle.schemaVersion !== 1 || ![1, 2].includes(bundle.evidenceSchemaVersion)) {
    throw new Error('Unsupported case bundle version.');
  }
  if (!Array.isArray(bundle.pins) || !Array.isArray(bundle.captures)) throw new Error('Case bundle arrays are invalid.');
  if (bundle.pins.length > 2000 || bundle.captures.length > 2000) throw new Error('Case bundle contains too many entries.');
  if (Object.prototype.hasOwnProperty.call(bundle, 'analyst')) {
    if (!bundle.analyst || typeof bundle.analyst !== 'object' || Array.isArray(bundle.analyst)
      || ![1, 2, 3].includes(bundle.analyst.analystVersion)) throw new Error('Unsupported analyst workspace version.');
    if (Object.prototype.hasOwnProperty.call(bundle.analyst, 'actions')
      && (!Array.isArray(bundle.analyst.actions)
        || bundle.analyst.actions.length > (typeof ANALYST_MAX_ACTIONS === 'undefined' ? 1000 : ANALYST_MAX_ACTIONS))) {
      throw new Error('Analyst action log is invalid or contains too many entries.');
    }
    const arrayLimits = {
      clusters: 100, nextProbeTasks: 200, nextProbeDismissals: 200,
      clusterSuggestionDismissals: 200, pivotLeadReviews: 200,
    };
    for (const [key, limit] of Object.entries(arrayLimits)) {
      if (Object.prototype.hasOwnProperty.call(bundle.analyst, key)
          && (!Array.isArray(bundle.analyst[key]) || bundle.analyst[key].length > limit)) {
        throw new Error(`Analyst ${key} is invalid or exceeds its limit.`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(bundle.analyst, 'caseHandling')
        && bundle.analyst.caseHandling !== null
        && !ANALYST_HANDLING.includes(bundle.analyst.caseHandling)) {
      throw new Error('Analyst case handling is invalid.');
    }
  }
  const validIso = value => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
    && Number.isFinite(new Date(value).getTime());
  const redaction = bundle.analyst?.redaction;
  if (redaction !== undefined
      && (!redaction || typeof redaction !== 'object' || Array.isArray(redaction)
        || !Number.isInteger(redaction.excludedLocalOnlyCount)
        || redaction.excludedLocalOnlyCount < 0
        || redaction.excludedLocalOnlyCount > 2000
        || !validIso(redaction.redactedAt))) {
    throw new Error('Case bundle redaction marker is invalid.');
  }
  if (typeof bundle.generatedAt === 'string' && !validIso(bundle.generatedAt)) throw new Error('Case bundle timestamp is invalid.');
  for (const pin of bundle.pins) {
    if (pin.pinnedAt != null && (typeof pin.pinnedAt !== 'number' || !Number.isFinite(pin.pinnedAt))) throw new Error('Pin timestamp is invalid.');
  }
  for (const capture of bundle.captures) {
    if (capture.capturedAt != null
      && !((typeof capture.capturedAt === 'number' && Number.isFinite(capture.capturedAt))
        || validIso(capture.capturedAt))) throw new Error('Capture timestamp is invalid.');
    if (capture.metadata && typeof capture.metadata === 'object' && typeof capture.metadata.capturedAt === 'string'
      && !validIso(capture.metadata.capturedAt)) throw new Error('Capture metadata timestamp is invalid.');
  }
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  const stack = [{ value: bundle, depth: 0 }];
  const visited = new WeakSet();
  while (stack.length) {
    const { value } = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (visited.has(value)) continue;
    visited.add(value);
    for (const key of Object.keys(value)) {
      if (forbidden.has(key)) throw new Error('Case bundle contains a forbidden key.');
      if (value[key] && typeof value[key] === 'object') stack.push({ value: value[key] });
    }
  }
  return true;
}

function parseCaseBundle(text) {
  if (typeof text !== 'string') throw new Error('Case bundle must be text.');
  if (new Blob([text]).size > CASE_BUNDLE_MAX_BYTES) throw new Error('Case bundle exceeds 10 MiB.');
  let bundle;
  try { bundle = JSON.parse(text); } catch (_) { throw new Error('Case bundle is not valid JSON.'); }
  validateCaseBundle(bundle);
  const notesText = typeof bundle.notesText === 'string' ? stripControls(bundle.notesText, 100000) : '';
  const pinIds = new Map();
  const out = {
    bundleVersion: 1,
    schemaVersion: 1,
    evidenceSchemaVersion: bundle.evidenceSchemaVersion,
    caseId: typeof bundle.caseId === 'string' ? stripControls(bundle.caseId, 200) : null,
    title: typeof bundle.title === 'string' ? stripControls(bundle.title, 200) : '',
    notesText,
    redaction: bundle.analyst?.redaction ? {
      excludedLocalOnlyCount: bundle.analyst.redaction.excludedLocalOnlyCount,
      redactedAt: stripControls(bundle.analyst.redaction.redactedAt, 100),
    } : null,
    generatedAt: typeof bundle.generatedAt === 'string' ? stripControls(bundle.generatedAt, 100) : new Date().toISOString(),
    pins: bundle.pins.map(pin => {
        const exported = exportResult(pin) || {};
        exported.localId = localId('pin');
        const oldId = typeof pin.localId === 'string' ? stripControls(pin.localId, 200) : '';
        if (oldId && !pinIds.has(oldId)) {
          pinIds.set(oldId, exported.localId);
        }
        exported.pinnedAt = typeof pin.pinnedAt === 'number' ? pin.pinnedAt : Date.now();
        return exported;
      }),
    captures: bundle.captures.map(capture => ({
      url: typeof capture.url === 'string' && safeCaseUrl(capture.url) !== '#'
        ? stripControls(capture.url, 2000) : null,
      captureId: typeof capture.captureId === 'string' ? stripControls(capture.captureId, 200) : localId('capture'),
      capturedAt: typeof capture.capturedAt === 'number' ? capture.capturedAt
        : (isIsoTimestamp(capture.capturedAt) ? Date.parse(capture.capturedAt) : null),
      mimeType: typeof capture.mimeType === 'string' ? safeImageMime(capture.mimeType) : null,
      metadata: exportMetadata(capture.metadata),
      screenshotOmitted: true,
    })),
    notes: 'Screenshots are omitted from case bundles.',
  };
  if (typeof sanitiseAnalystState === 'function') {
    out.analyst = sanitiseAnalystState(bundle.analyst);
    for (const review of out.analyst.pivotLeadReviews) {
      review.sourcePinIds = review.sourcePinIds.map(id => pinIds.get(id)).filter(Boolean);
    }
    for (const action of out.analyst.actions) {
      action.targetPinId = pinIds.get(action.targetPinId) || null;
      for (const review of [action.beforeReview, action.afterReview]) {
        if (review) review.sourcePinIds = review.sourcePinIds.map(id => pinIds.get(id)).filter(Boolean);
      }
      if (action.type === 'ach_cleared' && action.before && typeof action.before === 'object') {
        const clearedBefore = action.before;
        const ratings = {};
        for (const [oldId, cells] of Object.entries(clearedBefore.ratings || {})) {
          const newId = pinIds.get(oldId);
          if (newId) ratings[newId] = cells;
        }
        clearedBefore.ratings = ratings;
        const diagnosticity = {};
        for (const [oldId, value] of Object.entries(clearedBefore.diagnosticity || {})) {
          const newId = pinIds.get(oldId);
          if (newId) diagnosticity[newId] = value;
        }
        clearedBefore.diagnosticity = diagnosticity;
        clearedBefore.assumptions = (clearedBefore.assumptions || []).map(item => ({
          ...item,
          basisPinIds: (item.basisPinIds || []).map(id => pinIds.get(id)).filter(Boolean),
        }));
        clearedBefore.sensitivity = (clearedBefore.sensitivity || []).map(item => ({
          ...item,
          targetPinId: item.targetPinId ? (pinIds.get(item.targetPinId) || null) : null,
        }));
      }
      if (action.before && typeof action.before === 'object') {
        if (action.type === 'ach_assumption_added' || action.type === 'ach_assumption_updated'
            || action.type === 'ach_assumption_removed') {
          action.before = action.before.basisPinIds
            ? { ...action.before, basisPinIds: action.before.basisPinIds.map(id => pinIds.get(id)).filter(Boolean) }
            : action.before;
        }
        if (action.type === 'ach_sensitivity_added' || action.type === 'ach_sensitivity_updated'
            || action.type === 'ach_sensitivity_removed') {
          action.before = { ...action.before,
            targetPinId: action.before.targetPinId ? (pinIds.get(action.before.targetPinId) || null) : null };
        }
      }
      if (action.after && typeof action.after === 'object') {
        if (action.after.basisPinIds) action.after.basisPinIds =
          action.after.basisPinIds.map(id => pinIds.get(id)).filter(Boolean);
        if (Object.prototype.hasOwnProperty.call(action.after, 'targetPinId')) {
          action.after.targetPinId = action.after.targetPinId ? (pinIds.get(action.after.targetPinId) || null) : null;
        }
      }
    }
    const ach = out.analyst.ach;
    const remappedRatings = {};
    for (const [oldId, cells] of Object.entries(ach.ratings)) {
      const newId = pinIds.get(oldId);
      if (newId) remappedRatings[newId] = cells;
    }
    ach.ratings = remappedRatings;
    const remappedDiagnosticity = {};
    for (const [oldId, value] of Object.entries(ach.diagnosticity)) {
      const newId = pinIds.get(oldId);
      if (newId) remappedDiagnosticity[newId] = value;
    }
    ach.diagnosticity = remappedDiagnosticity;
    ach.assumptions = ach.assumptions.map(item => ({
      ...item,
      basisPinIds: item.basisPinIds.map(id => pinIds.get(id)).filter(Boolean),
    }));
    ach.sensitivity = ach.sensitivity.map(item => ({
      ...item,
      targetPinId: item.targetPinId ? (pinIds.get(item.targetPinId) || null) : null,
    }));
  }
  return out;
}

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

function mergeDatedRecordLists(existing, incoming, keyName) {
  const records = new Map((existing || []).map(item => [item[keyName], item]));
  const timestamp = item => Math.max(Date.parse(item.dismissedAt || '') || 0,
    Date.parse(item.restoredAt || '') || 0);
  for (const item of incoming || []) {
    const old = records.get(item[keyName]);
    if (!old || timestamp(item) > timestamp(old)) records.set(item[keyName], item);
  }
  return [...records.values()];
}

function mergeHandlingPairs(existing, incoming) {
  const a = sanitiseHandlingPair(existing);
  const b = sanitiseHandlingPair(incoming);
  const rankA = handlingRank(a?.code);
  const rankB = handlingRank(b?.code);
  const code = rankA >= rankB ? a?.code || null : b?.code || null;
  let note = '';
  if (code === 'share_with_conditions') {
    if (a?.code === code && b?.code === code && a.note && b.note && a.note !== b.note) {
      note = `${a.note} | ${b.note}`;
    } else note = rankA >= rankB ? a?.note || '' : b?.note || '';
  }
  return { code, note: note.slice(0, 500),
    raised: rankB > rankA, noteTruncated: note.length > 500 };
}

function prepareSlice3Import(existingValue, importedValue) {
  const existing = sanitiseAnalystState(existingValue);
  const incoming = sanitiseAnalystState(importedValue);
  const reviews = new Map(existing.pivotLeadReviews.map(item => [item.key, item]));
  for (const review of incoming.pivotLeadReviews) {
    const old = reviews.get(review.key);
    if (!old || Date.parse(review.reviewedAt) > Date.parse(old.reviewedAt)) reviews.set(review.key, review);
  }
  const clusters = existing.clusters.slice();
  const clusterIdMap = new Map();
  for (const cluster of incoming.clusters) {
    const collision = clusters.find(item => item.id === cluster.id);
    if (!collision) {
      clusters.push(cluster);
      clusterIdMap.set(cluster.id, cluster.id);
    } else if (collision.label === cluster.label) {
      clusterIdMap.set(cluster.id, collision.id);
    } else {
      const newId = localId('cluster');
      clusterIdMap.set(cluster.id, newId);
      clusters.push({ ...cluster, id: newId });
    }
  }
  const tasks = new Map(existing.nextProbeTasks.map(item => [item.id, item]));
  for (const task of incoming.nextProbeTasks) {
    const old = tasks.get(task.id);
    if (!old || Date.parse(task.updatedAt || task.createdAt) > Date.parse(old.updatedAt || old.createdAt)) {
      tasks.set(task.id, task);
    }
  }
  const caseHandling = mergeHandlingPairs(
    existing.caseHandling ? { code: existing.caseHandling, note: existing.caseHandlingNote } : null,
    incoming.caseHandling ? { code: incoming.caseHandling, note: incoming.caseHandlingNote } : null);
  const merged = {
    clusters,
    pivotLeadReviews: [...reviews.values()],
    nextProbeTasks: [...tasks.values()],
    nextProbeDismissals: mergeDatedRecordLists(existing.nextProbeDismissals,
      incoming.nextProbeDismissals, 'key'),
    clusterSuggestionDismissals: mergeDatedRecordLists(existing.clusterSuggestionDismissals,
      incoming.clusterSuggestionDismissals, 'key'),
    caseHandling: caseHandling.code,
    caseHandlingNote: caseHandling.note,
    handlingRaised: caseHandling.raised,
    handlingNoteTruncated: caseHandling.noteTruncated,
    clusterIdMap,
  };
  if (merged.clusters.length > ANALYST_CLUSTER_LIMIT || merged.nextProbeTasks.length > NEXT_PROBE_TASK_LIMIT
      || merged.nextProbeDismissals.length > NEXT_PROBE_DISMISSAL_LIMIT
      || merged.pivotLeadReviews.length > PIVOT_LEAD_REVIEW_LIMIT
      || merged.clusterSuggestionDismissals.length > CLUSTER_SUGGESTION_DISMISSAL_LIMIT) {
    throw new Error('Import would exceed an analyst workspace list limit.');
  }
  return merged;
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
      pinMerges.push({ existing, handling, cluster });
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
    showCaseWarning('Not saved in this browser — export your case bundle.');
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
      showCaseWarning('Not saved in this browser — export your case bundle.');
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
  if (title)   lines.push(`# ${markdownText(stripControls(title, 200))}`, '');
  if (content) {
    lines.push(...stripControls(content, 100000).split('\n').map(line => markdownText(line)));
    lines.push('');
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
      if (typeof ANALYST_DISPOSITIONS !== 'undefined' && ANALYST_DISPOSITIONS.includes(p.analystDisposition)
        && p.analystDisposition !== 'unreviewed') {
        lines.push(`  - Disposition: ${markdownText(p.analystDisposition)}`);
      }
      const grade = typeof sanitiseAnalystGrade === 'function' ? sanitiseAnalystGrade(p.analystGrade) : null;
      if (grade) {
        for (const [axis, label] of [
          ['sourceReliability', 'Source reliability'], ['observationCredibility', 'Observation credibility'],
          ['samePersonProbability', 'Same-person probability'], ['analyticalConfidence', 'Analytical confidence'],
        ]) {
          if (grade[axis]) lines.push(`  - ${label}: ${markdownText(grade[axis])}`);
        }
      }
      const profile = p.status === 'found' && p.profile ? normaliseProfile(p.profile) : null;
      const enrichment = profile && p.status === 'found' ? normaliseEnrichment(p.enrichment, profile) : null;
      if (profile) {
        for (const [key, label] of [
          ['name', 'Name'], ['bio', 'Bio'], ['location', 'Location'], ['joined', 'Joined'],
          ['followers', 'Followers'], ['following', 'Following'], ['posts', 'Posts'],
          ['accountId', 'Account ID'], ['lastActive', 'Last active'], ['lastPosted', 'Last posted'],
          ['trustLevel', 'Trust level'], ['badgeCount', 'Badge count'], ['groups', 'Groups'],
          ['pronouns', 'Pronouns'], ['timezone', 'Timezone'], ['title', 'Title'],
          ['profileViews', 'Profile views'], ['timeRead', 'Time read'], ['contactEmail', 'Contact email'],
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
            lines.push(`  - Provenance ${label}: ${state} via ${schema} from ${source}${observedText}; clue only, not identity proof`);
          }
          if (profile.linkedAccounts.length && enrichment.fields.links) {
            const linksProvenance = enrichment.fields.links.provenance;
            const source = markdownText(provenanceSourceLabel(linksProvenance.source));
            const observed = formatObservedAt(linksProvenance.observedAt || linksProvenance.fetchedAt);
            const observedText = observed ? `, observed ${markdownText(observed)}` : '';
            lines.push(`  - Provenance linked accounts: inferred · derived from profile link from ${source}${observedText}; clue only, not identity proof`);
          }
        }
      }
      if (typeof p.confidence === 'number') lines.push(`  - Confidence: ${markdownText(Math.round(p.confidence * 100))}%`);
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
  if (typeof computePivotLeads === 'function') {
    const pivots = computePivotLeads(exportPins, {
      currentUsername: typeof lastScannedTarget !== 'undefined' ? lastScannedTarget : '',
      reviews: analyst.pivotLeadReviews,
    });
    lines.push('## Pivot leads', '',
      'Vetted means worth probing, not verified identity, existence, or same-person status. Rarity is a spelling-pattern heuristic, not measured frequency.', '');
    for (const lead of pivots.leads) {
      const rarity = lead.rarity ? `; ${lead.rarity.category}: ${lead.rarity.reasons.join(', ')}` : '';
      lines.push(`- ${markdownText(lead.kind)} ${markdownText(lead.handle ? `@${lead.handle}` : lead.domain)}; ${markdownText(lead.vettingState)}${markdownText(rarity)}; sources: ${lead.sources.map(source => markdownText(source.pinLabel)).join(', ')}`);
    }
    if (!pivots.leads.length) lines.push('No current pivot leads.');
    lines.push('');
  }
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
    if (!response.ok || !payload.ok) throw new Error(payload.error || 'Dork lookup failed');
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
      dorkStatus.textContent = (err && err.name === 'TimeoutError') ? 'Dork lookup timed out.' : 'Dork lookup failed.';
      dorkResultsList.innerHTML = '<div class="wmn-empty">Search failed. Try again when ready.</div>';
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

  // ── Pin a URL from dork results ─────────────────────────────────────
  function addPinFromUrl(url, source) {
    const t = (url || '').trim();
    if (!t) return false;
    try { new URL(t); } catch (_) { return false; }
    if (pinnedItems.some(p => p.url === t)) return false;
    const label = t.replace(/^https?:\/\//, '').replace(/\/$/, '').substring(0, 55);
    const pin = { name: label, url: t, status: 'found', category: source || 'manual',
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

  // Split active catalogue entries into automatic checks and manual-only links.
  const manualCount = activeSites.filter(s => s.undetectable).length;
  const automaticCount = activeSites.length - manualCount;
  document.querySelectorAll('#heroCount, #siteCount, .step-count').forEach(el => {
    el.textContent = automaticCount;
  });
  document.querySelectorAll('.manual-count').forEach(el => {
    el.textContent = manualCount;
  });

  // Update search hint
  const hint = $('searchHint');
  if (hint) hint.innerHTML = `${automaticCount} automatic · ${manualCount} manual`;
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

function normaliseProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const count = v => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const day = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const profile = {
    picture  : httpsUrl(raw.picture),
    name     : text(raw.name, 80),
    bio      : text(raw.bio, 280),
    location : text(raw.location, 80),
    links    : Array.isArray(raw.links) ? [...new Set(raw.links.map(httpsUrl).filter(Boolean))].slice(0, 12) : [],
    joined   : day(raw.joined),
    followers: count(raw.followers),
    following: count(raw.following),
    posts    : count(raw.posts),
    verified : raw.verified === true,
    accountId: typeof raw.accountId === 'string' && /^[A-Za-z0-9_:.-]{1,64}$/.test(raw.accountId) ? raw.accountId : null,
    lastActive: day(raw.lastActive),
    contactEmail: typeof raw.contactEmail === 'string' && /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}$/.test(raw.contactEmail) ? raw.contactEmail : null,
    lastPosted: day(raw.lastPosted) && validEnrichmentDate(`${raw.lastPosted}T00:00:00Z`) ? raw.lastPosted : null,
    trustLevel: Number.isSafeInteger(raw.trustLevel) && raw.trustLevel >= 0 && raw.trustLevel <= 10 ? raw.trustLevel : null,
    badgeCount: Number.isSafeInteger(raw.badgeCount) && raw.badgeCount >= 0 ? raw.badgeCount : null,
    groups: Array.isArray(raw.groups) && raw.groups.every(v => typeof v === 'string')
      ? [...new Set(raw.groups.map(v => stripControls(v).trim().slice(0, 40)).filter(Boolean))].slice(0, 10) : null,
    pronouns: text(typeof raw.pronouns === 'string' ? stripControls(raw.pronouns) : null, 40),
    timezone: text(typeof raw.timezone === 'string' ? stripControls(raw.timezone) : null, 64),
    title: text(typeof raw.title === 'string' ? stripControls(raw.title) : null, 80),
    profileViews: Number.isSafeInteger(raw.profileViews) && raw.profileViews >= 0 ? raw.profileViews : null,
    timeRead: Number.isSafeInteger(raw.timeRead) && raw.timeRead >= 0 ? raw.timeRead : null,
    isAdmin: typeof raw.isAdmin === 'boolean' ? raw.isAdmin : null,
    isModerator: typeof raw.isModerator === 'boolean' ? raw.isModerator : null,
  };
  if (profile.groups && !profile.groups.length) profile.groups = null;
  profile.linkedAccounts = linkedAccountsFor(profile.links);
  const hasAny = profile.picture || profile.name || profile.bio || profile.location || profile.links.length || profile.joined ||
    profile.followers !== null || profile.following !== null || profile.posts !== null || profile.verified || profile.accountId ||
    profile.lastActive || profile.contactEmail || profile.lastPosted || profile.trustLevel !== null ||
    profile.badgeCount !== null || profile.groups || profile.pronouns || profile.timezone || profile.title ||
    profile.profileViews !== null || profile.timeRead !== null || profile.isAdmin !== null || profile.isModerator !== null;
  return hasAny ? profile : null;
}

const ENRICHMENT_FIELDS = new Set([
  'picture', 'name', 'bio', 'location', 'links', 'joined', 'followers', 'following',
  'posts', 'verified', 'accountId', 'lastActive', 'contactEmail',
  'lastPosted', 'trustLevel', 'badgeCount', 'groups', 'pronouns', 'timezone',
  'title', 'profileViews', 'timeRead', 'isAdmin', 'isModerator',
]);
const ENRICHMENT_SCHEMAS = new Set([
  'open_graph', 'twitter_card', 'meta', 'html_title', 'json_ld', 'microdata',
  'embedded_json', 'json_api', 'account_json', 'page_dom', 'link_rel',
]);
// Captured-page fields are only ever captured (observed in the body) or
// extracted (parsed from page metadata). 'inferred' is reserved for
// client-derived clues such as linked accounts and is never accepted from
// an enrichment envelope, so an imported bundle cannot relabel a field.
const ENRICHMENT_SCHEMA_STATES = {
  open_graph: 'extracted', twitter_card: 'extracted', meta: 'extracted',
  html_title: 'extracted', json_ld: 'extracted', link_rel: 'extracted',
  microdata: 'observed', embedded_json: 'observed', json_api: 'observed',
  account_json: 'observed', page_dom: 'observed',
};

function enrichmentStateLabel(state) {
  return state === 'observed' ? 'captured' : state;
}

function provenanceSourceLabel(source) {
  if (!source) return '';
  const name = typeof source.name === 'string' ? source.name.trim() : '';
  const host = typeof source.host === 'string' ? source.host : '';
  return name && host && name.toLowerCase() !== host ? `${name} (${host})` : (name || host);
}

function formatObservedAt(value) {
  const iso = validEnrichmentDate(value);
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '';
}

function normalizedFieldValue(field, value) {
  if (!ENRICHMENT_FIELDS.has(field)) return null;
  const profile = normaliseProfile({ [field]: value });
  return profile ? profile[field] : null;
}

function validEnrichmentDate(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, , zone] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const h = Number(hour), min = Number(minute), sec = Number(second);
  const calendar = new Date(Date.UTC(y, m - 1, d));
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== m - 1 ||
      calendar.getUTCDate() !== d || h > 23 || min > 59 || sec > 59) return null;
  if (zone !== 'Z') {
    const [, offsetHour, offsetMinute] = zone.match(/^[+-](\d{2}):(\d{2})$/) || [];
    if (offsetHour === undefined || Number(offsetHour) > 14 || Number(offsetMinute) > 59 ||
        (Number(offsetHour) === 14 && Number(offsetMinute) !== 0)) return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function safeProvenanceHost(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 253) return null;
  const candidate = value.trim().toLowerCase();
  try {
    const parsed = new URL(`https://${candidate}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' ||
        parsed.search || parsed.hash || parsed.host !== candidate ||
        isPrivateProfileHost(parsed.hostname)) return null;
    return parsed.hostname;
  } catch (_) { return null; }
}

function normaliseEnrichment(raw, profile) {
  if (!profile || !raw || typeof raw !== 'object' || Array.isArray(raw) ||
      raw.schemaVersion !== 1 || raw.kind !== 'profile_enrichment' ||
      raw.verdictContribution !== 'none' ||
      !validEnrichmentDate(raw.observedAt || raw.fetchedAt) ||
      !raw.source || typeof raw.source !== 'object' || Array.isArray(raw.source) ||
      !raw.fields || typeof raw.fields !== 'object' || Array.isArray(raw.fields)) return null;

  const source = raw.source;
  const sourceId = typeof source.sourceId === 'string' ? source.sourceId.slice(0, 128) : null;
  const sourceName = typeof source.name === 'string' ? source.name.slice(0, 120) : null;
  const sourceHost = safeProvenanceHost(source.host);
  const fields = {};
  for (const [field, entry] of Object.entries(raw.fields)) {
    if (!ENRICHMENT_FIELDS.has(field) || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
        !entry.provenance || typeof entry.provenance !== 'object' || Array.isArray(entry.provenance)) continue;
    const provenance = entry.provenance;
    if (!ENRICHMENT_SCHEMAS.has(provenance.schema) ||
        ENRICHMENT_SCHEMA_STATES[provenance.schema] !== provenance.epistemicState) continue;
    const provenanceSource = provenance.source;
    if (!provenanceSource || typeof provenanceSource !== 'object' || Array.isArray(provenanceSource)) continue;
    const host = safeProvenanceHost(provenanceSource.host);
    const observedAt = validEnrichmentDate(provenance.observedAt || provenance.fetchedAt);
    // Provenance without a source host or an observation time is not
    // provenance: drop the field so the UI reports it as unavailable
    // rather than presenting an undated clue as captured evidence.
    if (!host || !observedAt) continue;

    const value = normalizedFieldValue(field, entry.value);
    if (value === null || value === undefined || value === '' ||
        JSON.stringify(value) !== JSON.stringify(profile[field])) continue;
    fields[field] = {
      value,
      provenance: {
        epistemicState: provenance.epistemicState,
        schema: provenance.schema,
        source: {
          sourceId: typeof provenanceSource.sourceId === 'string' ? provenanceSource.sourceId.slice(0, 128) : null,
          name: typeof provenanceSource.name === 'string' ? provenanceSource.name.slice(0, 120) : null,
          host,
        },
        observedAt,
        fetchedAt: observedAt,
        ...(['account_json', 'discourse:/u/{}.json'].includes(provenance.endpoint) ? { endpoint: provenance.endpoint } : {}),
      },
    };
  }
  const profileUrl = httpsUrl(source.profileUrl);
  const fetchedUrl = httpsUrl(source.fetchedUrl);
  return {
    schemaVersion: 1,
    kind: 'profile_enrichment',
    verdictContribution: 'none',
    observedAt: validEnrichmentDate(raw.observedAt || raw.fetchedAt),
    fetchedAt: validEnrichmentDate(raw.observedAt || raw.fetchedAt),
    source: { sourceId, name: sourceName, host: sourceHost, profileUrl, fetchedUrl },
    fields,
  };
}

// Profile links that point at another catalog source become pivots: the
// linked username on that platform, derived from the source's URL template.
let linkMatchers = [];
function buildLinkMatchers(sites) {
  linkMatchers = (Array.isArray(sites) ? sites : []).filter(site => site && !site.defunct && typeof site.url === 'string' && site.url.includes('{}'))
    .map(site => {
      try {
        const template = site.url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
        if (template.indexOf('{}') < 3 && !/^\{\}\./.test(template)) return null;
        const pattern = template.split('{}').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([A-Za-z0-9._-]{1,50})');
        return { name: site.name, regex: new RegExp(`^${pattern}/?$`, 'i') };
      } catch (_) { return null; }
    }).filter(Boolean);
}
function linkedAccountsFor(links) {
  const found = [];
  for (const link of links || []) {
    const bare = link.replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    const hit = linkMatchers.find(matcher => matcher.regex.test(bare));
    if (hit) found.push({ site: hit.name, username: bare.match(hit.regex)[1], url: link });
  }
  return found.slice(0, 12);
}

function compactCount(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(n);
}

function profileProvenanceHtml(profile, enrichment, isCurrentCapture = false) {
  const fieldLabels = [
    ['picture', 'Picture'], ['name', 'Name'], ['bio', 'Bio'], ['location', 'Location'],
    ['joined', 'Joined'], ['followers', 'Followers'], ['following', 'Following'],
    ['posts', 'Posts'], ['verified', 'Verified'], ['accountId', 'Account ID'],
    ['lastActive', 'Last active'], ['lastPosted', 'Last posted'], ['trustLevel', 'Trust level'],
    ['badgeCount', 'Badge count'], ['groups', 'Groups'], ['pronouns', 'Pronouns'], ['timezone', 'Timezone'],
    ['title', 'Title'], ['profileViews', 'Profile views'], ['timeRead', 'Time read'],
    ['isAdmin', 'Admin'], ['isModerator', 'Moderator'],
    ['contactEmail', 'Public email'], ['links', 'Links'],
  ];
  const lines = [];
  let missingProvenance = false;
  for (const [field, label] of fieldLabels) {
    const value = profile[field];
    const displayed = field === 'picture' ? Boolean(value)
      : field === 'links' ? Array.isArray(value) && value.length > 0
        : field === 'verified' ? value === true
          : value !== null && value !== undefined && value !== '';
    const entry = enrichment?.fields?.[field];
    if (!displayed) continue;
    if (!entry || JSON.stringify(entry.value) !== JSON.stringify(value)) {
      missingProvenance = true;
      continue;
    }
    const { epistemicState, schema, source, observedAt, fetchedAt } = entry.provenance;
    const parts = [enrichmentStateLabel(epistemicState), schema, provenanceSourceLabel(source)];
    const observed = formatObservedAt(observedAt || fetchedAt);
    if (observed) parts.push(`observed ${observed}`);
    lines.push(`<li>${escHtml(label)} — ${parts.filter(Boolean).map(escHtml).join(' · ')}</li>`);
  }
  if (profile.linkedAccounts.length && enrichment?.fields?.links) {
    const linksProvenance = enrichment.fields.links.provenance;
    const parts = ['inferred', 'derived from profile link',
      provenanceSourceLabel(linksProvenance.source)];
    const observed = formatObservedAt(linksProvenance.observedAt || linksProvenance.fetchedAt);
    if (observed) parts.push(`observed ${observed}`);
    lines.push(`<li>Linked accounts — ${parts.filter(Boolean).map(escHtml).join(' · ')}</li>`);
  }
  if (profile.linkedAccounts.length && !enrichment?.fields?.links) missingProvenance = true;
  if (missingProvenance) {
    lines.push(isCurrentCapture
      ? '<li>Provenance unavailable — one or more displayed fields lack matching captured-field provenance; treat as an unverified clue.</li>'
      : '<li>Provenance unavailable — pinned before provenance tracking; treat as an unverified clue.</li>');
  }
  return lines.length
    ? `<details class="profile-provenance"><summary>Field provenance · clues only, not identity proof</summary><ul>${lines.join('')}</ul></details>`
    : '';
}

function profileBlockHtml(profile, enrichment = null, isCurrentCapture = false) {
  const facts = [];
  if (profile.verified) facts.push('<span class="profile-verified" title="The platform marks this account as verified">Verified</span>');
  if (profile.location) facts.push(`<span>${escHtml(profile.location)}</span>`);
  if (profile.joined) facts.push(`<span>Joined ${escHtml(profile.joined.slice(0, 7))}</span>`);
  if (profile.lastActive) facts.push(`<span>Active ${escHtml(profile.lastActive)}</span>`);
  if (profile.followers !== null) facts.push(`<span>${escHtml(compactCount(profile.followers))} followers</span>`);
  if (profile.following !== null) facts.push(`<span>${escHtml(compactCount(profile.following))} following</span>`);
  if (profile.posts !== null) facts.push(`<span>${escHtml(compactCount(profile.posts))} posts</span>`);
  if (profile.lastPosted) facts.push(`<span>Last posted ${escHtml(profile.lastPosted)}</span>`);
  if (profile.trustLevel != null) facts.push(`<span>Trust level ${escHtml(profile.trustLevel)}</span>`);
  if (profile.badgeCount != null) facts.push(`<span>${escHtml(compactCount(profile.badgeCount))} badges</span>`);
  if (profile.groups?.length) facts.push(`<span>Groups: ${escHtml(profile.groups.join(', '))}</span>`);
  if (profile.pronouns) facts.push(`<span>Pronouns: ${escHtml(profile.pronouns)}</span>`);
  if (profile.timezone) facts.push(`<span>Time zone: ${escHtml(profile.timezone)}</span>`);
  if (profile.title) facts.push(`<span>Title: ${escHtml(profile.title)}</span>`);
  if (profile.profileViews != null) facts.push(`<span>${escHtml(compactCount(profile.profileViews))} profile views</span>`);
  if (profile.timeRead != null) facts.push(`<span>${escHtml(compactCount(profile.timeRead))} seconds read</span>`);
  if (profile.isAdmin != null) facts.push(`<span>Administrator: ${profile.isAdmin ? 'yes' : 'no'}</span>`);
  if (profile.isModerator != null) facts.push(`<span>Moderator: ${profile.isModerator ? 'yes' : 'no'}</span>`);
  if (profile.contactEmail) facts.push(`<span title="Shown publicly on the profile">${escHtml(profile.contactEmail)}</span>`);
  const linkedAccounts = Array.isArray(profile.linkedAccounts) ? profile.linkedAccounts : [];
  const links = Array.isArray(profile.links) ? profile.links : [];
  const linked = new Set(linkedAccounts.map(account => safeUrl(account.url)).filter(url => url !== '#'));
  linkedAccounts.forEach(account => {
    const safe = safeUrl(account.url);
    if (safe === '#') return;
    facts.push(`<a href="${escHtml(safe)}" target="_blank" rel="noopener noreferrer nofollow" title="Linked from this profile">${escHtml(account.site)} @${escHtml(account.username)}</a>`);
  });
  links.map(link => safeUrl(link)).filter(link => link !== '#' && !linked.has(link)).slice(0, 2).forEach(link => {
    let host = link;
    try { host = new URL(link).hostname.replace(/^www\./, ''); } catch (_) {}
    facts.push(`<a href="${escHtml(link)}" target="_blank" rel="noopener noreferrer nofollow">${escHtml(host)}</a>`);
  });
  return `
    <div class="profile-meta${profile.picture ? ' has-avatar' : ''}" title="Read from the public profile page during this scan. Stored on this device only if pinned, for 90 days. A match is a lead, not proof of identity.">
      <div class="profile-text">
        ${profile.name ? `<div class="profile-name">${escHtml(profile.name)}</div>` : ''}
        ${profile.bio ? `<div class="profile-bio">${escHtml(profile.bio)}</div>` : ''}
        ${facts.length ? `<div class="profile-facts">${facts.join('')}</div>` : ''}
        ${profileProvenanceHtml(profile, enrichment, isCurrentCapture)}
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
  }, { once: true });
  img.src = picture;
  block.prepend(img);
}

/* ── Card creation ───────────────────────────────────────────────────── */
function makeCard(r, animDelay = 0) {
  const card = document.createElement('div');
  card.className = `result-card ${r.status}`;
  card.dataset.site     = r.name;
  card.dataset.category = r.category;
  card.dataset.status   = r.status;
  card.style.animationDelay = `${animDelay}ms`;

  const urlAttr    = safeUrl(r.url || '');
  const urlDisplay = escHtml(r.url || '');
  const scBadge    = r.statusCode ? `<span class="sc-badge" title="HTTP status code">${r.statusCode}</span>` : '';
  const browserBadge = r.resolvedBy === 'browser'
    ? '<span class="sc-badge" title="Resolved by browser rendering" aria-label="Resolved by browser rendering">WEB</span>'
    : '';
  const verificationBadge = r.verificationLabel === 'not verified'
    ? '<span class="sc-badge" title="Found-only engine signal; this is not independently verified" aria-label="Not verified">not verified</span>'
    : '';

  const badgeHtml = (r.status === 'found' || r.status === 'deleted')
    ? `<a href="${escHtml(urlAttr)}" target="_blank" rel="noopener noreferrer" class="site-url">${urlDisplay}</a>`
    : r.status === 'auth_required'
    ? `<span class="site-url auth-req-note">🔒 open manually to check</span>`
    : `<span class="site-url">${urlDisplay}</span>`;

  const profile = r.status === 'found' ? normaliseProfile(r.profile) : null;
  const enrichment = profile ? normaliseEnrichment(r.enrichment, profile) : null;
  const displayNameHtml = !profile && r.displayName
    ? `<div class="display-name">${escHtml(r.displayName)}</div>`
    : '';
  const profileHtml = profile
    ? profileBlockHtml(profile, enrichment, Object.prototype.hasOwnProperty.call(r, 'enrichment')) : '';

  const reasons = humanizeReasons(Array.isArray(r.reasonCodes) ? r.reasonCodes.slice(0, 2) : []);
  if (r.formatReason) reasons.push(r.formatReason);
  const reasonHtml = reasons.length
    ? `<div class="reason-codes" title="Classification signals">${escHtml(reasons.join(' · '))}</div>`
    : '';

  // auth_required: show a direct link so user can check manually
  const manualLink = r.status === 'auth_required'
    ? `<a href="${escHtml(urlAttr)}" target="_blank" rel="noopener noreferrer" class="site-url" style="margin-top:2px;font-size:0.72rem;">↗ open ${escHtml(r.name)}</a>`
    : '';

  const isPinned = pinnedItems.some(p => p.name === r.name);
  card.innerHTML = `
    <div class="card-top">
      ${cardHeadingHtml(r)}
      <div class="card-top-right">${verificationBadge}${browserBadge}${scBadge}${categoryBadgeHtml(r.category)}<button class="pin-btn${isPinned ? ' pinned' : ''}" data-pin-name="${escHtml(r.name)}" title="Pin to case notepad">📌</button><button class="report-btn" data-report-site="${escHtml(r.name)}" title="Report incorrect result">⚑</button></div>
    </div>
    ${displayNameHtml}
    ${profileHtml}
    ${reasonHtml}
    ${badgeHtml}
    ${manualLink}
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
    ? 'Open pivot ↗'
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
  const idx = results.findIndex(r => r.name === card.dataset.site);
  if (idx !== -1) results[idx].status = verdict;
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
  return ['found', 'blocked', 'not_found', 'error', 'skipped', 'unknown', 'auth_required'].includes(status)
    ? status : 'other';
}

function statusFilterMatch(cardStatus) {
  if (activeStatusFilter) {
    return statusBucket(cardStatus) === activeStatusFilter;
  }
  return !foundOnly || cardStatus === 'found';
}

function applyFilters() {
  const cards = resultsGrid.querySelectorAll('.result-card');
  cards.forEach(card => {
    if (card.classList.contains('name-card')) return; // name cards always visible
    const catMatch = activeFilter === 'all' || card.dataset.category === activeFilter;
    const stMatch  = statusFilterMatch(card.dataset.status);
    card.classList.toggle('hidden', !(catMatch && stMatch));
  });
}

/* ── Stats ───────────────────────────────────────────────────────────── */
function updateStats(done, total) {
  // Deleted, link, manual and future statuses remain distinct from unknown in "other statuses".
  const counts = { found: 0, blocked: 0, not_found: 0, error: 0, skipped: 0, unknown: 0, auth_required: 0, other: 0 };
  for (const result of results) counts[statusBucket(result.status)]++;

  if (done  !== undefined) statChecked.textContent = done;
  if (total !== undefined) statTotal.textContent   = total;
  statFound.textContent    = counts.found;
  statBlocked.textContent  = counts.blocked;
  statNotFound.textContent = counts.not_found;
  statSkipped.textContent  = counts.skipped;
  statError.textContent    = counts.error;
  statUnknown.textContent  = counts.unknown;
  statAuthRequired.textContent = counts.auth_required;
  statOther.textContent    = counts.other;
  if (done !== undefined && total !== undefined) {
    progressBarFill.style.width = total ? `${(done / total) * 100}%` : '0%';
  }
}

/* ── Main scan ───────────────────────────────────────────────────────── */
function resetScanState() {
  results = [];
  manualResults = [];
  scanTotal = 0;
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
function startScan(username, cfToken) {
  if (scanActive) return;
  scanActive = true;
  document.body.classList.add('scan-running');
  setResearchOpen(true);

  resetScanState();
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
  resultsSec.scrollIntoView({ behavior: 'smooth', block: 'start' });

  updateStats(0, 0);
  progressStatus.innerHTML = `Scanning <strong>${escHtml(username)}</strong>…`;

  if (evtSource) { evtSource.close(); evtSource = null; }
  const tokenParam = cfToken ? `&cf-token=${encodeURIComponent(cfToken)}` : '';
  const engineParam = includeEngineSourcesToggle.checked ? '&include-engines=1' : '';
  evtSource = new EventSource(`/api/check?username=${encodeURIComponent(username)}${tokenParam}${engineParam}`);

  evtSource.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (Number.isFinite(Number(msg.total)) && Number(msg.total) > 0) scanTotal = Number(msg.total);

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
      const category = msg.category || 'misc';
      const profile = msg.status === 'found' ? normaliseProfile(msg.profile) : null;
      const result = {
        name        : msg.name,
        category,
        url         : msg.url || '',
        sourceId    : msg.sourceId || null,
        auth        : !!msg.auth,
        status      : msg.status || 'unknown',
        statusCode  : msg.statusCode || null,
        reasonCodes : Array.isArray(msg.reasonCodes) ? msg.reasonCodes : [],
        formatReason: msg.formatReason || null,
        detectionMethod: msg.detectionMethod || null,
        confidence  : typeof msg.confidence === 'number' ? msg.confidence : null,
        evidence    : msg.evidence || null,
        provenance  : msg.provenance || null,
        displayName : msg.displayName || null,
        profile,
        enrichment  : profile ? normaliseEnrichment(msg.enrichment, profile) : null,
        resolvedBy  : msg.resolvedBy || null,
        engineMode  : msg.engineMode || null,
        verificationLabel: msg.verificationLabel || null,
      };
      results.push(result);
      const card = makeCard(result, 0);
      card.dataset.resultIndex = String(results.length - 1);
      resultsGrid.appendChild(card);
      updateStats(msg.done, msg.total);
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
    finishScan(username, results.length, scanTotal || results.length, { partial: true });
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
    pivotEmailBtn.textContent = 'Run email pivot';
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
    pivotPhoneBtn.textContent = 'Run phone pivot';
  }
}
function startDomainScan(_domain) {
  scanActive = false;
  if (domainScanBtn) { domainScanBtn.disabled = false; domainScanBtn.textContent = 'SCAN'; }
}

function finishScan(username, done, total, { partial = false } = {}) {
  if (evtSource) { evtSource.close(); evtSource = null; }
  progressBarFill.parentElement.classList.remove('scanning');
  progressBarFill.style.width = partial
    ? `${total ? Math.min(99, Math.max(0, done / total * 100)) : 0}%`
    : '100%';

  const found = results.filter(r => r.status === 'found').length;
  if (partial) {
    const received = total ? `${done} of ${total} sources` : `${done} sources`;
    progressStatus.textContent = `Scan interrupted — partial results for ${username} (${received} received).`;
    pushCaseEvent(`Username investigation interrupted: ${found} found; ${received} received`, 'partial');
  } else {
    progressStatus.innerHTML = `Scan complete — <strong>${escHtml(username)}</strong>`;
    pushCaseEvent(`Username investigation complete: ${found} found across ${total} sources`, 'done');
  }
  setScanAction(true);
  renderPivotSources();
  resetScanControls();

  /* The only client-side verification tier left is 'auth' (auth-gated
   * sites, checked with the user's own browser cookies) — everything
   * else was resolved server-side already. */
  const authCount = _cvQueue.length;
  if (authCount) {
    progressStatus.innerHTML += ` &mdash; <span id="cvStatus">verifying ${authCount} auth-gated source${authCount !== 1 ? 's' : ''}…</span>`;
  }

  const runCV = _cvQueue.length > 0 ? runClientVerifyQueue() : Promise.resolve();
  runCV.then(() => {
    const cvEl = document.getElementById('cvStatus');
    if (cvEl) cvEl.remove();
    populateManualPanel();
    updateStats();
  });
}

/* Add sites still 'unknown' after all verification to the manual check panel */
function populateManualPanel() {
  /* Only add cards still truly 'unknown' (unresolvable) — 'blocked' stays in the grid */
  const unknownCards = [...resultsGrid.querySelectorAll('.result-card.unknown')]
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
function csvCell(value) {
  let text = String(value ?? '');
  text = stripControls(text, 1000).replace(/^[\s\uFEFF]+/, '');
  // Profile fields come from third-party pages; neutralise spreadsheet formulas.
  if (/^[=+\-@]/.test(text) || /^[|%]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsvRows(subset) {
  const header = 'Name,Category,Status,Confidence,Reasons,URL,Profile name,Bio,Picture,Location,Joined,Followers,Links,Format rule,Method,Following,Posts,Verified,Account ID,Last active,Public email,Linked accounts,Evidence hash,Classifier version,Catalogue hash,Checked at,Enrichment fetched,Field provenance,Last posted,Trust level,Badge count,Groups,Pronouns,Timezone,Title,Profile views,Time read,Admin,Moderator';
  const rows = subset.map(r => {
    const profile = r.status === 'found' ? normaliseProfile(r.profile) : null;
    const p = profile || {};
    const e = r.evidence || {};
    const provenance = r.provenance || {};
    const enrichment = profile ? normaliseEnrichment(r.enrichment, profile) : null;
    const fetchedAt = enrichment && validEnrichmentDate(enrichment.observedAt || enrichment.fetchedAt);
    const fieldProvenance = enrichment
      ? Object.entries(enrichment.fields).map(([field, entry]) =>
        `${field}:${enrichmentStateLabel(entry.provenance.epistemicState)}:${entry.provenance.schema}@${entry.provenance.source.host}:${entry.provenance.observedAt || entry.provenance.fetchedAt || ''}`).join('|')
      : '';
    return [r.name, r.category, r.status,
     typeof r.confidence === 'number' ? Math.round(r.confidence * 100) : '',
     Array.isArray(r.reasonCodes) ? r.reasonCodes.join('|') : '',
     (safeCaseUrl(r.url) === '#' ? '' : safeCaseUrl(r.url)),
     p.name || '', p.bio || '', (safeCaseUrl(p.picture) === '#' ? '' : safeCaseUrl(p.picture)), p.location || '', p.joined || '',
     p.followers ?? '', Array.isArray(p.links) ? p.links.map(v => safeCaseUrl(v)).filter(v => v !== '#').join(' ') : '',
     r.formatReason || '', r.detectionMethod || '',
     p.following ?? '', p.posts ?? '', p.verified ? 'yes' : '', p.accountId || '', p.lastActive || '', p.contactEmail || '',
     Array.isArray(p.linkedAccounts) ? p.linkedAccounts.map(a => `${a.site}:${a.username}:${safeCaseUrl(a.url) === '#' ? '' : safeCaseUrl(a.url)}`).join(' ') : '',
     provenance.evidenceHash || e.evidenceHash || '', provenance.classifierVersion || e.classifierVersion || '',
     provenance.catalogueHash || e.catalogueHash || '', e.checkedAt || provenance.observedAt || '',
     fetchedAt || '', fieldProvenance, p.lastPosted || '', p.trustLevel ?? '', p.badgeCount ?? '',
     Array.isArray(p.groups) ? p.groups.join('|') : '', p.pronouns || '', p.timezone || '', p.title || '',
     p.profileViews ?? '', p.timeRead ?? '', p.isAdmin === true ? 'yes' : p.isAdmin === false ? 'no' : '',
     p.isModerator === true ? 'yes' : p.isModerator === false ? 'no' : '']
      .map(csvCell)
      .join(',');
  });
  return [header, ...rows].join('\r\n');
}

function exportCsv() {
  const csv = buildCsvRows(results);
  downloadText(csv, `probe_${safeFilenameSlug(usernameInput ? usernameInput.value : '', 'scan')}_all_${Date.now()}.csv`, 'text/csv');
}

function exportCsvFound() {
  const subset = results.filter(r => r.status === 'found' || r.status === 'deleted');
  const csv = buildCsvRows(subset);
  downloadText(csv, `probe_${safeFilenameSlug(usernameInput ? usernameInput.value : '', 'scan')}_found_${Date.now()}.csv`, 'text/csv');
}

function exportJson() {
  const payload = {
    schemaVersion: 1,
    evidenceSchemaVersion: 2,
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
      checked: results.length,
      found: results.filter(r => r.status === 'found').length,
      deleted: results.filter(r => r.status === 'deleted').length,
      notFound: results.filter(r => r.status === 'not_found').length,
      skipped: results.filter(r => r.status === 'skipped').length,
      unknown: results.filter(r => r.status === 'unknown').length,
    },
    results: results.map(exportResult).filter(Boolean),
  };
  downloadText(JSON.stringify(payload, null, 2), `probe_${safeFilenameSlug(payload.query, 'scan')}_all_${Date.now()}.json`, 'application/json');
}

function exportJsonFound() {
  const found = results.filter(r => r.status === 'found' || r.status === 'deleted');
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
    caseId: ensureCurrentCaseId(),
    query,
    mode: currentMode,
    generatedAt: new Date().toISOString(),
    totals: { found: found.filter(r => r.status === 'found').length, deleted: found.filter(r => r.status === 'deleted').length },
    results: found.map(exportResult).filter(Boolean),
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
    const val = usernameInput.value.trim();
    const err = validateUsername(val);
    if (err) {
      searchError.textContent = err;
      searchError.style.display = 'block';
      usernameInput.focus();
      return;
    }
    searchError.style.display = 'none';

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

    startScan(val, token);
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
    if (scanActive) {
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
      const name = pinBtn.dataset.pinName;
      const r = results.find(res => res.name === name);
      if (r) togglePin(r, pinBtn);
      return;
    }
    const card = e.target.closest('.result-card');
    if (!card) return;
    const idx = Number(card.dataset.resultIndex);
    if (Number.isInteger(idx)) {
      renderEvidenceForResult(idx);
    }
  });

  researchToggle.addEventListener('click', () => setResearchOpen(researchToggle.getAttribute('aria-expanded') !== 'true'));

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
    .catch(() => {
      // Fallback counts — update if the automatic/manual site totals change.
      document.querySelectorAll('#heroCount, #siteCount, .step-count').forEach(el => {
        el.textContent = '374';
      });
      document.querySelectorAll('.manual-count').forEach(el => {
        el.textContent = '50';
      });
    });

  initEvents();
  initFadeIn();
  initContactForm();
  $('npResolveLinks')?.addEventListener('click', resolvePivotLinks);
  $('npCompareAvatars')?.addEventListener('click', compareAvatars);
  renderPivotSources();

  // Fetch the sitekey ahead of time so it's ready the moment the widget
  // needs to be rendered (on Scan click) — the widget itself is mounted
  // lazily, not here, so it isn't shown before the user does anything.
});
