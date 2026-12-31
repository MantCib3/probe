'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { isPrivateHost } = require('../net-guard');
const { resolvePaidIdentity } = require('../deployment-identity');

const CONSENT_VERSION = 'sandbox-usd-equal-share-v1';
const CONSENT_TEXT = 'Save a payment method for USD daily postpaid collection or earlier at the credit threshold. Pay your share of measured supplier usage before promotional credits, allocated equally across comparable requests, plus the separately disclosed PROBE margin, including inconclusive results. Supplier credits may reduce PROBE payment without reducing your usage charge. PROBE tests, errors and duplicate attempts are absorbed, not redistributed. Fractional amounts carry forward without rounding each request up. Your card issuer may charge currency conversion fees. Revocation stops new spending, not already incurred debt. Stripe may retain identity/payment records; PROBE stores pseudonymous references, consent and a ledger.';
const MAX_MICROS = 1_000_000_000_000;
// Prepaid credit packs (Part A). Separate versioned consent; the
// operator approves the wording before enabling. Consent v4 pins the
// pack at USD 5 for 100 credits with a USD 12 held-balance cap, so
// the private rate config must agree exactly (100 credits, capMode
// 'balance') or prepaid stays off; new-guest velocity also comes
// from the private rate config with no default. Changing either pin
// requires a new consent version first.
const PREPAID_CONSENT_VERSION = 'prepaid-credits-v4';
const PREPAID_CONSENT_TEXT = 'Paid actions are disabled unless the operator enables them. Future production access is an invite-only beta; staging uses Stripe test mode without real charges or production credit entitlement. A USD 5 pack provides 100 credits after verified payment. Regular capture costs 1 credit; hard capture and screenshots cost 2. The held balance including reservations is capped at USD 12. If payment cannot be credited, an automatic refund is attempted; a failed refund requires operator attention. Credits reserved for a failure before recorded delivery are refunded; contact support if a refund fails. A recorded delivery is charged and an interrupted response may need reconciliation. Switches can pause admission, checkout or captures without automatic refunds. Save your recovery code; optional recovery email can also restore access. Losing the session and both recovery methods may lose access to the balance. Refunds or disputes remove matching credits. See Terms and Privacy for limits, recovery, storage and support.';
// Terms revision shown with the pack consent, pinned to the <main>
// content of terms.html. Changing that content requires a new
// revision and digest here.
const PREPAID_TERMS_REVISION = '2026-12-30';
const PREPAID_TERMS_SHA256 = '8b82cd6ce4399911210400d90122308cec89bdfe8cbb112cc01271308dfcb2c5';
const PREPAID_PACK_PRICE_CENTS = 500;
const PREPAID_CAP_CENTS = 1200;
const PREPAID_CREDITS_PER_PACK = 100;
const PREPAID_CAP_MODE = 'balance';
const MAX_REDIRECT_HOPS = 5;
const MAX_PROVIDER_REQUESTS = MAX_REDIRECT_HOPS + 1;
const PILOT_SUPPLIER_MICROS = 5000;
const PILOT_MARGIN_MICROS = 25000;
const PILOT_SOURCE_IDS = Object.freeze([
  'anime-planet', 'avid-community', 'beacons', 'bookcrossing', 'depop',
  'fiverr', 'playstation-network', 'quora', 'udemy', 'upwork', 'vsco',
  'znanija', 'peoople-creator',
]);
const APPROVED_SOURCE_IDS = Object.freeze([...PILOT_SOURCE_IDS, 'etsy', 'poshmark', '7cup', 'cloudflare', 'codepen', 'kickstarter', 'newgrounds', 'diigo', 'redbubble']);
const APPROVED_SOURCE_ID_SET = new Set(APPROVED_SOURCE_IDS);
function isApprovedTargetHost(site, hostname, hosts) {
  if (hosts.includes(hostname)) return true;
  return site?.sourceId === 'newgrounds' && hosts.includes('newgrounds.com') &&
    /^[a-z0-9_-]+\.newgrounds\.com$/.test(hostname);
}
function paidTargetTemplate(site) {
  if (!site || site.request || site.credential) return null;
  if (site.sourceId === 'newgrounds' && site.name === 'Newgrounds' &&
      site.url === 'https://{}.newgrounds.com/' && site.usernameRule?.pattern === '^[a-z0-9_-]+$' &&
      site.requestAdapter?.method === 'GET' &&
      Object.keys(site.requestAdapter).sort().join(',') === 'headers,method' &&
      Object.keys(site.requestAdapter.headers || {}).length === 1 &&
      site.requestAdapter.headers['User-Agent'] === 'PROBE/1.0 (+https://usernameprobe.com)' &&
      !site.apiUrl && !site.checkUrl) {
    return site.url;
  }
  if (site.requestAdapter) return null;
  if (site.sourceId === 'etsy' && site.name === 'Etsy' &&
      site.url === 'https://www.etsy.com/people/{}' && site.checkUrl === site.url && !site.apiUrl) {
    return site.url;
  }
  if (site.sourceId === 'cloudflare' && site.name === 'Cloudflare' &&
      site.url === 'https://community.cloudflare.com/u/{}' &&
      site.apiUrl === 'https://community.cloudflare.com/u/{}/card.json' && !site.checkUrl) {
    return site.apiUrl;
  }
  if (site.sourceId === 'diigo' && site.name === 'diigo' &&
      site.url === 'https://www.diigo.com/profile/{}' &&
      site.apiUrl === 'https://www.diigo.com/interact_api/load_profile_info?name={}' && !site.checkUrl) {
    return site.apiUrl;
  }
  if (site.sourceId === 'redbubble' && site.name === 'Redbubble' &&
      site.url === 'https://www.redbubble.com/people/{}/shop' &&
      site.apiUrl === site.url && site.checkUrl === site.url) {
    return site.apiUrl;
  }
  if (site.apiUrl || site.checkUrl) return null;
  return typeof site.url === 'string' ? site.url : null;
}
function integer(value, min = 1, max = MAX_MICROS) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid integer billing configuration.');
  return value;
}
function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
// Server-derived digest of what a pack buyer consented to.
function prepaidConsentHash({ consentVersion, consentText }) {
  return fingerprint({ consentVersion, consentText,
    termsRevision: PREPAID_TERMS_REVISION, termsSha256: PREPAID_TERMS_SHA256 });
}
// Capture recycling defaults (Brief F). The operator may tune these in
// the private rate card; the defaults bound refunded-but-billed Zyte
// spend even if the card omits them. Global cap: 500 billed requests
// per rolling day (worst-case screenshot cost about USD 0.0174 each,
// so under about USD 9/day before the cap stops further Zyte work).
const PREPAID_CAPTURE_DEFAULTS = Object.freeze({
  failureBudgetPerDay: 10,
  failureCooldownMinutes: 60,
  duplicateFailureCooldownSeconds: 60,
  zyteDailyCapPerGuest: 50,
  zyteDailyCapGlobal: 500,
});
// Validate the prepaid capture rate card / allowlist. Prepaid capture
// must never enable with an empty rate list: without rates a hard
// capture silently falls back to regular and a catalogue screenshot
// is unsupported, while consent still promises both. The card may
// carry a dedicated `captureSources` allowlist; otherwise the
// measured `sources` list is reused. Each entry is bound to an
// approved catalogue source, its paid target template and hosts.
function validateCaptureRates(card, sites) {
  const entries = card.captureSources !== undefined ? card.captureSources : card.sources;
  if (!Array.isArray(entries) || !entries.length || entries.length > APPROVED_SOURCE_IDS.length) {
    throw new Error('Prepaid capture rate card required.');
  }
  const rates = entries.map(rate => {
    const site = (sites || []).find(s => s.sourceId === rate?.sourceId);
    if (!rate || Object.keys(rate).some(key =>
      !['sourceId', 'mode', 'hosts', 'supplierMicros', 'marginMicros', 'ipType', 'maxRequests'].includes(key)) ||
        !APPROVED_SOURCE_ID_SET.has(rate.sourceId) || !site || site.defunct || rate.mode !== 'http' ||
        !Array.isArray(rate.hosts) || !rate.hosts.length ||
        rate.hosts.some(host => typeof host !== 'string' || isPrivateHost(host) ||
          new URL(`https://${host}`).hostname !== host || host.includes(':') ||
          host.includes('*') || net.isIP(host))) {
      throw new Error('Unapproved capture source configuration.');
    }
    const targetTemplate = paidTargetTemplate(site);
    if (!targetTemplate || !targetTemplate.includes('{}')) {
      throw new Error('Custom adapters require separate approval.');
    }
    const target = new URL(targetTemplate.replaceAll('{}', 'probe'));
    if (target.protocol !== 'https:' || !isApprovedTargetHost(site, target.hostname, rate.hosts)) {
      throw new Error('Invalid capture catalog host.');
    }
    if (rate.ipType !== undefined && !['datacenter', 'residential'].includes(rate.ipType)) {
      throw new Error('Invalid supplier IP type.');
    }
    // A hard capture is priced at 2 credits for at most 2 billable
    // provider requests; a rate may authorise fewer, never more here.
    const maxRequests = rate.maxRequests === undefined ? 2
      : integer(rate.maxRequests, 1, MAX_PROVIDER_REQUESTS);
    return { sourceId: site.sourceId, source: site.name, mode: rate.mode, hosts: rate.hosts,
      maxRequests: Math.min(maxRequests, 2),
      ...(rate.supplierMicros === undefined ? {} : { supplierMicros: integer(rate.supplierMicros) }),
      ...(rate.marginMicros === undefined ? {} : { marginMicros: integer(rate.marginMicros, 0) }),
      ...(rate.ipType === undefined ? {} : { ipType: rate.ipType }) };
  });
  if (new Set(rates.map(r => r.sourceId)).size !== rates.length) {
    throw new Error('Capture rate card must not repeat a source.');
  }
  return rates;
}
function loadPrepaidConfig(env, _identityHint, sites = []) {
  const identity = resolvePaidIdentity(env);
  const production = identity?.sandbox === false;
  const switches = {
    admissionEnabled: env.PAID_ADMISSION_ENABLED === '1',
    checkoutEnabled: env.PAID_CHECKOUT_ENABLED === '1',
    captureEnabled: env.PAID_CAPTURE_ENABLED === '1',
    zyteEnabled: env.PAID_ZYTE_ENABLED === '1',
  };
  const beta = { allowlistRequired: false, inviteHashes: [],
    betaMaxPacksPerGuest: null, betaMaxPacksTotal: null };
  const missingIdentity = !identity && env.PAID_PREPAID_ENABLED === '1'
    ? ['deployment identity'] : [];
  const off = { enabled: false, consentVersion: PREPAID_CONSENT_VERSION,
    consentText: PREPAID_CONSENT_TEXT, packPriceCents: PREPAID_PACK_PRICE_CENTS,
    capCents: PREPAID_CAP_CENTS, currency: 'usd', rates: [],
    capture: { ...PREPAID_CAPTURE_DEFAULTS }, ...switches, ...beta,
    identity, failedPrerequisites: missingIdentity };
  if (!identity) {
    if (missingIdentity.length) {
      console.error('[billing:config] prepaid disabled; failed prerequisites: deployment identity.');
    }
    return off;
  }
  if (env.PAID_PREPAID_ENABLED !== '1') return off;
  const failed = [];
  const require = (ok, name) => { if (!ok) failed.push(name); return ok; };
  // PAID-ENABLE-GATE: fail closed and report missing prerequisites by
  // name only. Operator-only checklist items remain in BILLING_SETUP.md.
  require(new RegExp(`^sk_${identity.stripeMode}_[A-Za-z0-9]+$`).test(env.STRIPE_SECRET_KEY || ''),
    `STRIPE_SECRET_KEY (sk_${identity.stripeMode}_ only)`);
  require(/^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET || ''), 'STRIPE_WEBHOOK_SECRET');
  require(Boolean((env.DATABASE_URL || '').trim()), 'DATABASE_URL');
  require(Boolean((env.ZYTE_API_KEY || '').trim()), 'ZYTE_API_KEY');
  require(Boolean((env.RESEND_API_KEY || '').trim()), 'RESEND_API_KEY');
  require(Boolean((env.RESEND_FROM || '').trim()), 'RESEND_FROM');
  require(Boolean((env.RESEND_TO || '').trim()), 'RESEND_TO');
  require(env.PAID_PREPAID_MIGRATIONS_VERIFIED === '1', 'PAID_PREPAID_MIGRATIONS_VERIFIED');
  let origin = null;
  try { origin = new URL(env.PAID_ORIGIN); } catch (_) { origin = null; }
  if (!require(Boolean(origin) && origin.protocol === 'https:' &&
      origin.origin === env.PAID_ORIGIN && env.PAID_ORIGIN === identity.origin &&
      !isPrivateHost(origin.hostname), 'PAID_ORIGIN (must match deployment identity)')) {
    origin = null;
  }
  require(Boolean((env.TURNSTILE_SECRET || '').trim()), 'TURNSTILE_SECRET');
  require(Boolean(origin) &&
    (env.TURNSTILE_HOSTNAMES || '').split(',').map(v => v.trim()).includes(origin.hostname),
  'TURNSTILE_HOSTNAMES (must include the PAID_ORIGIN hostname)');
  const allowlistValue = env.PAID_BETA_ALLOWLIST_REQUIRED;
  let allowlistRequired = allowlistValue === '1';
  require(production
    ? allowlistValue === '1'
    : allowlistValue === undefined || allowlistValue === '0' || allowlistValue === '1',
  'PAID_BETA_ALLOWLIST_REQUIRED');
  const rawInviteHashes = env.PAID_BETA_INVITE_HASHES;
  let inviteHashes = [];
  if (rawInviteHashes !== undefined && rawInviteHashes !== '') {
    inviteHashes = rawInviteHashes.split(',');
    require(inviteHashes.every(value => /^[a-f0-9]{64}$/.test(value)) &&
      inviteHashes.length <= 200 && new Set(inviteHashes).size === inviteHashes.length,
    'PAID_BETA_INVITE_HASHES (unique lowercase SHA-256 hashes, maximum 200)');
  }
  require(!allowlistRequired || inviteHashes.length > 0,
    'PAID_BETA_INVITE_HASHES (required when allowlist is enabled)');
  const readBetaLimit = (name, min, max) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return null;
    if (!/^[1-9][0-9]*$/.test(raw)) {
      require(false, name);
      return null;
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      require(false, name);
      return null;
    }
    return value;
  };
  const betaMaxPacksPerGuest = readBetaLimit('PAID_BETA_MAX_PACKS_PER_GUEST', 1, 5);
  const betaMaxPacksTotal = readBetaLimit('PAID_BETA_MAX_PACKS_TOTAL', 1, 200);
  if (production) {
    require(betaMaxPacksPerGuest !== null, 'PAID_BETA_MAX_PACKS_PER_GUEST (required in production, 1..5)');
    require(betaMaxPacksTotal !== null, 'PAID_BETA_MAX_PACKS_TOTAL (required in production, 1..200)');
  }
  Object.assign(beta, { allowlistRequired, inviteHashes, betaMaxPacksPerGuest, betaMaxPacksTotal });
  let card = null;
  if (require(Boolean((env.PAID_RATE_CONFIG_PATH || '').trim()), 'PAID_RATE_CONFIG_PATH')) {
    const root = path.resolve(__dirname, '..', '..');
    const ratePath = path.resolve(env.PAID_RATE_CONFIG_PATH);
    if (require(!ratePath.startsWith(root + path.sep) ||
        ratePath.startsWith(path.join(root, 'billing-private') + path.sep),
    'PAID_RATE_CONFIG_PATH (in-repository rates must be under billing-private)')) {
      try { card = JSON.parse(fs.readFileSync(ratePath, 'utf8')); }
      catch (_) { card = null; }
      require(Boolean(card) && typeof card === 'object' && !Array.isArray(card),
        'PAID_RATE_CONFIG_PATH (readable JSON rate card)');
    }
  }
  let newGuestMaxPacks24h = null;
  let rates = [];
  const capture = { ...PREPAID_CAPTURE_DEFAULTS };
  if (card) {
    require(card.prepaidCreditsPerPack === PREPAID_CREDITS_PER_PACK,
      `prepaidCreditsPerPack=${PREPAID_CREDITS_PER_PACK}`);
    require(card.prepaidCapMode === PREPAID_CAP_MODE, `prepaidCapMode=${PREPAID_CAP_MODE}`);
    try { newGuestMaxPacks24h = integer(card.prepaidNewGuestMaxPacks24h, 1, 100); }
    catch (_) { newGuestMaxPacks24h = null; }
    require(newGuestMaxPacks24h !== null && newGuestMaxPacks24h <= 5,
      'prepaidNewGuestMaxPacks24h (must be 1..5)');
    try { rates = validateCaptureRates(card, sites); }
    catch (_) { require(false, 'prepaid capture rate card'); }
    const captureConfig = [
      ['prepaidFailureBudgetPerDay', 'failureBudgetPerDay', 1, 1000],
      ['prepaidFailureCooldownMinutes', 'failureCooldownMinutes', 1, 10080],
      ['prepaidDuplicateFailureCooldownSeconds', 'duplicateFailureCooldownSeconds', 1, 86400],
      ['prepaidZyteDailyCapPerGuest', 'zyteDailyCapPerGuest', 1, 100000],
      ['prepaidZyteDailyCapGlobal', 'zyteDailyCapGlobal', 1, 1000000],
    ];
    for (const [key, option, min, max] of captureConfig) {
      try {
        capture[option] = card[key] === undefined
          ? PREPAID_CAPTURE_DEFAULTS[option] : integer(card[key], min, max);
      } catch (_) { require(false, key); }
    }
    require(capture.zyteDailyCapPerGuest <= capture.zyteDailyCapGlobal,
      'per-guest Zyte cap must not exceed global cap');
  }
  if (failed.length) {
    console.error(`[billing:config] prepaid disabled; failed prerequisites: ${failed.join(', ')}.`);
    return { ...off, failedPrerequisites: failed };
  }
  return { ...off, enabled: true, origin: origin.origin,
    creditsPerPack: PREPAID_CREDITS_PER_PACK, capMode: PREPAID_CAP_MODE,
    newGuestMaxPacks24h, rates, capture, ...beta, ...switches, identity, failedPrerequisites: [] };
}
function loadConfig(env = process.env, sites = []) {
  const identity = resolvePaidIdentity(env);
  const staging = identity?.sandbox === true;
  const disabled = { staging, identity, enabled: false,
    reason: staging
      ? 'Staging postpaid checks disabled; measured rates and operator enablement required.'
      : 'Postpaid billing is staging-only.',
    consentVersion: CONSENT_VERSION, consentText: CONSENT_TEXT, currency: 'usd', rates: [] };
  disabled.prepaid = loadPrepaidConfig(env, identity, sites);
  if (!disabled.staging || env.PAID_INFRA_ENABLED !== '1') return disabled;
  if (env.PAID_MONEY_PATH_VERIFIED !== '1' || env.PAID_USD_MONEY_PATH_VERIFIED !== '1') {
    return { ...disabled, reason: 'Sandbox money path locked pending real PostgreSQL and authorized sandbox acceptance verification.' };
  }
  try {
    if (!/^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY || '') ||
        !/^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET || '') ||
        !env.DATABASE_URL || !env.ZYTE_API_KEY) throw new Error('Missing sandbox credentials.');
    const origin = new URL(env.PAID_ORIGIN);
    if (origin.protocol !== 'https:' || origin.origin !== env.PAID_ORIGIN ||
        origin.origin !== identity.origin || isPrivateHost(origin.hostname)) {
      throw new Error('Invalid paid origin.');
    }
    if (!(env.TURNSTILE_SECRET || '').trim() ||
        !(env.TURNSTILE_HOSTNAMES || '').split(',').map(s => s.trim()).includes(origin.hostname)) {
      throw new Error('Verified paid-session bot control required.');
    }
    const root = path.resolve(__dirname, '..', '..');
    const ratePath = path.resolve(env.PAID_RATE_CONFIG_PATH);
    if (ratePath.startsWith(root + path.sep) && !ratePath.startsWith(path.join(root, 'billing-private') + path.sep)) {
      throw new Error('In-repository rates must be private.');
    }
    const card = JSON.parse(fs.readFileSync(ratePath, 'utf8'));
    if (card.currency !== 'usd' || card.billability !== 'authoritative-reconciliation' ||
        card.allocationPolicy !== 'domain-window-equal-share-usd-v1' || card.costBasis !== 'pre-credit' ||
        card.measured !== true || typeof card.measurementReference !== 'string' ||
        !card.measurementReference.trim() || !Array.isArray(card.sources) ||
        card.sources.length < PILOT_SOURCE_IDS.length || card.sources.length > APPROVED_SOURCE_IDS.length) {
      throw new Error('Measured rates and reconciliation policy required.');
    }
    const creditMicros = integer(card.creditMicros);
    const thresholdMicros = integer(card.thresholdMicros, 500000, creditMicros);
    const minimumCents = integer(card.minimumCents, 50, Math.floor(thresholdMicros / 10000));
    const rates = card.sources.map(rate => {
      const site = sites.find(s => s.sourceId === rate.sourceId);
      if (!rate || Object.keys(rate).some(key =>
        !['sourceId', 'mode', 'hosts', 'supplierMicros', 'marginMicros', 'ipType'].includes(key)) ||
          !APPROVED_SOURCE_ID_SET.has(rate.sourceId) || !site || site.defunct || rate.mode !== 'http' ||
          !Array.isArray(rate.hosts) || !rate.hosts.length ||
          rate.hosts.some(host => typeof host !== 'string' || isPrivateHost(host) ||
            new URL(`https://${host}`).hostname !== host || host.includes(':') ||
            host.includes('*') || net.isIP(host))) {
        throw new Error('Unapproved source configuration.');
      }
      const targetTemplate = paidTargetTemplate(site);
      if (!targetTemplate) throw new Error('Custom adapters require separate approval.');
      const supplierMicros = integer(rate.supplierMicros);
      if (rate.ipType !== undefined && !['datacenter', 'residential'].includes(rate.ipType)) {
        throw new Error('Invalid supplier IP type.');
      }
      const marginMicros = integer(rate.marginMicros, 0);
      if (supplierMicros !== PILOT_SUPPLIER_MICROS || marginMicros !== PILOT_MARGIN_MICROS) {
        throw new Error('Pilot supplier ceiling and per-request margin must match the reviewed price.');
      }
      const maximumRequestMicros = integer(supplierMicros + marginMicros, 1, creditMicros);
      const maximumMicros = integer(maximumRequestMicros * MAX_PROVIDER_REQUESTS, 1, creditMicros);
      if (!targetTemplate.includes('{}')) throw new Error('Profile template required.');
      const target = new URL(targetTemplate.replaceAll('{}', 'probe'));
      if (target.protocol !== 'https:' || !isApprovedTargetHost(site, target.hostname, rate.hosts)) {
        throw new Error('Invalid catalog host.');
      }
      return { sourceId: site.sourceId, source: site.name, mode: rate.mode, hosts: rate.hosts,
        supplierMicros, marginMicros, maximumRequestMicros, maxRequests: MAX_PROVIDER_REQUESTS,
        maximumMicros,
        ...(rate.ipType === undefined ? {} : { ipType: rate.ipType }) };
    });
    if (new Set(rates.map(r => r.sourceId)).size !== rates.length ||
        PILOT_SOURCE_IDS.some(id => !rates.some(rate => rate.sourceId === id))) {
      throw new Error('Rate card must include all pilot sources and only approved sources.');
    }
    const terms = { consentVersion: CONSENT_VERSION, consentText: CONSENT_TEXT,
      currency: 'usd', allocationPolicy: card.allocationPolicy, costBasis: card.costBasis,
      creditMicros, thresholdMicros, minimumCents, rates,
      sourcePolicyHash: fingerprint(rates.map(rate => sites.find(site => site.sourceId === rate.sourceId))) };
    return { ...disabled, ...terms, enabled: true,
      reason: 'Staging Stripe test mode only; billability awaits authoritative reconciliation.',
      origin: origin.origin, termsHash: fingerprint(terms), measurementReference: card.measurementReference };
  } catch (_) {
    console.error('[billing:config] sandbox configuration rejected; execution disabled. Check private credentials, origin and measured rate configuration.');
    return { ...disabled, reason: 'Sandbox billing configuration invalid; fail-closed. Check private operator configuration.' };
  }
}
module.exports = { loadConfig, loadPrepaidConfig, integer, fingerprint, CONSENT_VERSION, CONSENT_TEXT,
  PREPAID_CONSENT_VERSION, PREPAID_CONSENT_TEXT, PREPAID_TERMS_REVISION, PREPAID_TERMS_SHA256,
  prepaidConsentHash, PREPAID_PACK_PRICE_CENTS, PREPAID_CAP_CENTS,
  PREPAID_CREDITS_PER_PACK, PREPAID_CAP_MODE, MAX_MICROS,
  MAX_REDIRECT_HOPS, MAX_PROVIDER_REQUESTS, PILOT_SOURCE_IDS, APPROVED_SOURCE_IDS,
  PILOT_SUPPLIER_MICROS, PILOT_MARGIN_MICROS, paidTargetTemplate, isApprovedTargetHost,
  PREPAID_CAPTURE_DEFAULTS, validateCaptureRates };
