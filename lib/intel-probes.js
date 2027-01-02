'use strict';

const dns = require('dns').promises;
const crypto = require('node:crypto');
const openpgp = require('openpgp');
const { fetchStatus, fetchStatusV } = require('./http-fetch');
const { hashBodySample, normalizeResult } = require('./classifier');
const { normalizePhone, isValidPhone, normalizeDomain, normalizeEmail, isValidDomain, isValidEmail } = require('./validation');
const { isPrivateHost } = require('./net-guard');
const { parsePublicPhone, lookupAllocation, allocationResultFields } = require('./public-phone');
const { googlePhoneData } = require('./google-phone-data');
const { readFixedSource, resolveRdapEndpoint, resolveIpRdapEndpoint } = require('./public-data-runtime');

function makeIntelResult({ category, name, status, url, summary, detail, reasonCodes = [], extra = {} }, context = {}) {
  return normalizeResult({
    name,
    category,
    status,
    url,
    summary,
    detail,
    mode: category,
    reasonCodes,
    evidence: {
      checkedAt: new Date().toISOString(),
      method: extra.method || (status === 'link' ? 'link' : `${category}_probe`),
      statusCode: extra.statusCode || 0,
      bodyHash: extra.bodyHash || null,
      reasons: reasonCodes,
    },
    ...extra,
  }, context);
}

function makeEmailResult({ name, status, url, summary, detail, reasonCodes = [], extra = {} }, context = {}) {
  return makeIntelResult({
    category: 'email',
    name,
    status,
    url,
    summary,
    detail,
    reasonCodes,
    extra,
  }, context);
}

async function analyzeEmailDomain(email) {
  const domain = normalizeEmail(email).split('@')[1] || '';
  let mx = [];
  let txt = [];
  let dmarc = [];

  try { mx = await dns.resolveMx(domain); } catch (_) {}
  try { txt = await dns.resolveTxt(domain); } catch (_) {}
  try { dmarc = await dns.resolveTxt(`_dmarc.${domain}`); } catch (_) {}

  const flatTxt = txt.flat().join(' ');
  const flatDmarc = dmarc.flat().join(' ');
  const hasMx = mx.length > 0;
  const hasSpf = /v=spf1/i.test(flatTxt);
  const hasDmarc = /v=dmarc1/i.test(flatDmarc);
  const mxPreview = hasMx ? mx.slice(0, 3).map(entry => entry.exchange).join(', ') : 'none detected';

  return makeEmailResult({
    name: 'Email Domain',
    status: hasMx ? 'found' : 'unknown',
    url: `https://${domain}`,
    summary: `MX ${hasMx ? 'present' : 'missing'} | SPF ${hasSpf ? 'present' : 'missing'} | DMARC ${hasDmarc ? 'present' : 'missing'}`,
    detail: `Mail exchangers: ${mxPreview}`,
    reasonCodes: [hasMx ? 'domain_mx_present' : 'domain_mx_missing'],
    extra: { method: 'dns' },
  });
}

async function probeHibpPublicPage(email) {
  const target = `https://haveibeenpwned.com/account/${encodeURIComponent(normalizeEmail(email))}`;
  const resp = await fetchStatus(target);
  const body = (resp.body || '').toLowerCase();

  if (body.includes('good news') && body.includes('no pwnage found')) {
    return makeEmailResult({
      name: 'Have I Been Pwned',
      status: 'not_found',
      url: target,
      summary: 'Public breach page indicates no known pwnage for this email.',
      detail: 'Treat as an indicator only. Breach status can change over time.',
      reasonCodes: ['hibp_page_no_pwnage'],
      extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'hibp_page' },
    });
  }

  if (body.includes('oh no') && body.includes('pwned')) {
    return makeEmailResult({
      name: 'Have I Been Pwned',
      status: 'found',
      url: target,
      summary: 'Public breach page indicates this email appears in known breaches.',
      detail: 'Open the source for breach names and exposure details.',
      reasonCodes: ['hibp_page_pwned'],
      extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'hibp_page' },
    });
  }

  return makeEmailResult({
    name: 'Have I Been Pwned',
    status: 'unknown',
    url: target,
    summary: 'Breach page could not be classified automatically.',
    detail: 'Open the page directly to validate current status.',
    reasonCodes: ['hibp_page_inconclusive'],
    extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'hibp_page' },
  });
}

async function probeWebSearch(name, target, markerRegex, foundReason, notFoundReason) {
  const resp = await fetchStatus(target);
  const body = String(resp.body || '');
  const matchCount = (body.match(markerRegex) || []).length;

  if (matchCount > 0) {
    return makeEmailResult({
      name,
      status: 'found',
      url: target,
      summary: `Indexed references found (${matchCount} signal${matchCount === 1 ? '' : 's'}).`,
      detail: 'Open source results to inspect context and attribution.',
      reasonCodes: [foundReason],
      extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'web_search', signalCount: matchCount },
    });
  }

  if (resp.statusCode === 200) {
    return makeEmailResult({
      name,
      status: 'not_found',
      url: target,
      summary: 'No strong indexed references were detected automatically.',
      detail: 'Manual review may still reveal edge-case hits.',
      reasonCodes: [notFoundReason],
      extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'web_search', signalCount: 0 },
    });
  }

  return makeEmailResult({
    name,
    status: 'unknown',
    url: target,
    summary: 'Search source response was inconclusive.',
    detail: 'Source may block automation or require interactive checks.',
    reasonCodes: ['email_source_inconclusive'],
    extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'web_search', signalCount: 0 },
  });
}

async function probeDuckDuckGoEmail(email) {
  const target = `https://duckduckgo.com/html/?q=${encodeURIComponent(`"${normalizeEmail(email)}"`)}`;
  return probeWebSearch('DuckDuckGo', target, /result__a|result-link/gi, 'duckduckgo_email_hits', 'duckduckgo_email_no_hits');
}

async function probeBingEmail(email) {
  const target = `https://www.bing.com/search?q=${encodeURIComponent(`"${normalizeEmail(email)}"`)}`;
  return probeWebSearch('Bing', target, /<li class="b_algo"|b_title/gi, 'bing_email_hits', 'bing_email_no_hits');
}

async function probeGitHubEmail(email) {
  const target = `https://github.com/search?q=${encodeURIComponent(`"${normalizeEmail(email)}"`)}&type=code`;
  return probeWebSearch('GitHub Search', target, /code-list-item|search-title|repo-list-item/gi, 'github_email_hits', 'github_email_no_hits');
}

function buildEmailPivots(email, context = {}) {
  const encoded = encodeURIComponent(normalizeEmail(email));

  return [
    makeEmailResult({
      name: 'IntelX Search Pivot',
      status: 'link',
      url: `https://intelx.io/?s=${encoded}`,
      summary: 'Open deep-index search for leaked and indexed references.',
      detail: 'Useful for deeper manual validation when automated checks are inconclusive.',
      reasonCodes: ['manual_intel_pivot'],
      extra: { method: 'link' },
    }, context),
  ];
}

function guessPhoneRegion(phone) {
  const p = normalizePhone(phone);
  if (p.startsWith('+1')) return 'North America (+1)';
  if (p.startsWith('+44')) return 'United Kingdom (+44)';
  if (p.startsWith('+61')) return 'Australia (+61)';
  if (p.startsWith('+91')) return 'India (+91)';
  if (p.startsWith('+81')) return 'Japan (+81)';
  if (p.startsWith('+49')) return 'Germany (+49)';
  if (p.startsWith('+33')) return 'France (+33)';
  if (p.startsWith('+34')) return 'Spain (+34)';
  return p.startsWith('+') ? 'International format detected' : 'Local format detected';
}

function analyzePhoneNumber(phone) {
  const normalized = normalizePhone(phone);
  const valid = isValidPhone(normalized);
  return makeIntelResult({
    category: 'phone',
    name: 'Phone Structure',
    status: valid ? 'found' : 'unknown',
    url: `https://www.google.com/search?q=${encodeURIComponent(`"${normalized}"`)}`,
    summary: valid
      ? `Format valid (${normalized.length - (normalized.startsWith('+') ? 1 : 0)} digits).`
      : 'Phone format could not be validated confidently.',
    detail: valid
      ? `Region hint: ${guessPhoneRegion(normalized)}`
      : 'Try international format with country code, e.g. +1 555 123 4567.',
    reasonCodes: [valid ? 'phone_format_valid' : 'phone_format_unknown'],
    extra: { method: 'phone_format' },
  });
}

async function probeDuckDuckGoPhone(phone) {
  const normalized = normalizePhone(phone);
  const target = `https://duckduckgo.com/html/?q=${encodeURIComponent(`"${normalized}"`)}`;
  const result = await probeWebSearch('DuckDuckGo Phone', target, /result__a|result-link/gi, 'phone_search_hits', 'phone_search_no_hits');
  return { ...result, category: 'phone', mode: 'phone' };
}

async function probeBingPhone(phone) {
  const normalized = normalizePhone(phone);
  const target = `https://www.bing.com/search?q=${encodeURIComponent(`"${normalized}"`)}`;
  const result = await probeWebSearch('Bing Phone', target, /<li class="b_algo"|b_title/gi, 'phone_search_hits', 'phone_search_no_hits');
  return { ...result, category: 'phone', mode: 'phone' };
}

function buildPhonePivots(phone, context = {}) {
  const normalized = normalizePhone(phone);
  const encoded = encodeURIComponent(normalized);
  const digitsOnly = normalized.replace(/^\+/, '');
  return [
    makeIntelResult({
      category: 'phone',
      name: 'Google Reverse Pivot',
      status: 'link',
      url: `https://www.google.com/search?q=${encodeURIComponent(`"${normalized}"`)}`,
      summary: 'Open web search pivot for reverse-phone traces.',
      detail: 'Useful for listings, forum posts, and cached directories.',
      reasonCodes: ['manual_search_pivot'],
      extra: { method: 'link' },
    }, context),
    makeIntelResult({
      category: 'phone',
      name: 'IntelX Phone Pivot',
      status: 'link',
      url: `https://intelx.io/?s=${encoded}`,
      summary: 'Open deep-index phone pivot for leaked/indexed mentions.',
      detail: 'Useful when direct indexing checks are inconclusive.',
      reasonCodes: ['manual_intel_pivot'],
      extra: { method: 'link' },
    }, context),
    makeIntelResult({
      category: 'phone',
      name: 'That\'sThem Pivot',
      status: 'link',
      url: `https://thatsthem.com/phone/${encodeURIComponent(digitsOnly)}`,
      summary: 'Open reverse-phone directory pivot.',
      detail: 'Best-effort public directory source; verify manually.',
      reasonCodes: ['manual_search_pivot'],
      extra: { method: 'link' },
    }, context),
  ];
}

async function probeDomainDns(domain) {
  const d = normalizeDomain(domain);
  let a = [];
  let aaaa = [];
  let mx = [];
  let ns = [];

  try { a = await dns.resolve4(d); } catch (_) {}
  try { aaaa = await dns.resolve6(d); } catch (_) {}
  try { mx = await dns.resolveMx(d); } catch (_) {}
  try { ns = await dns.resolveNs(d); } catch (_) {}

  const hasSignals = a.length > 0 || aaaa.length > 0 || mx.length > 0 || ns.length > 0;
  const summary = `A ${a.length} | AAAA ${aaaa.length} | MX ${mx.length} | NS ${ns.length}`;

  return makeIntelResult({
    category: 'domain',
    name: 'DNS Signals',
    status: hasSignals ? 'found' : 'unknown',
    url: `https://${d}`,
    summary,
    detail: hasSignals
      ? `NS sample: ${(ns.slice(0, 2).join(', ') || 'n/a')}`
      : 'No strong DNS signals detected via resolver checks.',
    reasonCodes: [hasSignals ? 'domain_dns_present' : 'domain_dns_missing'],
    extra: { method: 'dns' },
  });
}

async function probeDomainReachability(domain) {
  const d = normalizeDomain(domain);
  const httpsResp = await fetchStatus(`https://${d}`);
  const httpResp = await fetchStatus(`http://${d}`);

  if (httpsResp.statusCode >= 200 && httpsResp.statusCode < 500) {
    return makeIntelResult({
      category: 'domain',
      name: 'Web Reachability',
      status: 'found',
      url: `https://${d}`,
      summary: `HTTPS responded with status ${httpsResp.statusCode}.`,
      detail: 'Domain is reachable over HTTPS.',
      reasonCodes: ['domain_https_reachable'],
      extra: { statusCode: httpsResp.statusCode, bodyHash: hashBodySample(httpsResp.body), method: 'http' },
    });
  }

  if (httpResp.statusCode >= 200 && httpResp.statusCode < 500) {
    return makeIntelResult({
      category: 'domain',
      name: 'Web Reachability',
      status: 'unknown',
      url: `http://${d}`,
      summary: `HTTP responded with status ${httpResp.statusCode}; HTTPS did not respond clearly.`,
      detail: 'Domain appears reachable but TLS endpoint may be restricted or unavailable.',
      reasonCodes: ['domain_http_only'],
      extra: { statusCode: httpResp.statusCode, bodyHash: hashBodySample(httpResp.body), method: 'http' },
    });
  }

  return makeIntelResult({
    category: 'domain',
    name: 'Web Reachability',
    status: 'unknown',
    url: `https://${d}`,
    summary: 'Domain web endpoint did not respond clearly.',
    detail: 'Could be offline, parked, blocked, or challenge-protected.',
    reasonCodes: ['domain_unreachable'],
    extra: { statusCode: httpsResp.statusCode || httpResp.statusCode || 0, method: 'http' },
  });
}

async function probeDomainCrtSh(domain) {
  const d = normalizeDomain(domain);
  const target = `https://crt.sh/?q=${encodeURIComponent(d)}&output=json`;
  const resp = await fetchStatus(target);
  const body = String(resp.body || '');
  const count = (body.match(/"name_value"/g) || []).length;
  const found = resp.statusCode === 200 && count > 0;

  return makeIntelResult({
    category: 'domain',
    name: 'Certificate Transparency',
    status: found ? 'found' : (resp.statusCode === 200 ? 'not_found' : 'unknown'),
    url: `https://crt.sh/?q=${encodeURIComponent(d)}`,
    summary: found
      ? `Certificate records detected (${count} entries).`
      : resp.statusCode === 200
        ? 'No certificate records detected in this query response.'
        : 'Certificate lookup response was inconclusive.',
    detail: 'Use certificate history to pivot on subdomains and infrastructure.',
    reasonCodes: [found ? 'crtsh_hits' : 'crtsh_no_hits'],
    extra: { statusCode: resp.statusCode, bodyHash: hashBodySample(resp.body), method: 'crtsh' },
  });
}

function buildDomainPivots(domain, context = {}) {
  const d = normalizeDomain(domain);
  return [
    makeIntelResult({
      category: 'domain',
      name: 'Whois Lookup Pivot',
      status: 'link',
      url: `https://who.is/whois/${encodeURIComponent(d)}`,
      summary: 'Open WHOIS pivot for registration history and registrar data.',
      detail: 'Useful for ownership and registration timeline checks.',
      reasonCodes: ['manual_search_pivot'],
      extra: { method: 'link' },
    }, context),
    makeIntelResult({
      category: 'domain',
      name: 'DNSdumpster Pivot',
      status: 'link',
      url: `https://dnsdumpster.com/static/map/${encodeURIComponent(d)}.png`,
      summary: 'Open DNS infrastructure pivot.',
      detail: 'Best-effort infrastructure map artifact; may not exist for every domain.',
      reasonCodes: ['manual_search_pivot'],
      extra: { method: 'link' },
    }, context),
    makeIntelResult({
      category: 'domain',
      name: 'VirusTotal GUI Pivot',
      status: 'link',
      url: `https://www.virustotal.com/gui/domain/${encodeURIComponent(d)}`,
      summary: 'Open reputation and passive DNS pivot.',
      detail: 'Useful for reputation context and linked artifacts.',
      reasonCodes: ['manual_search_pivot'],
      extra: { method: 'link' },
    }, context),
  ];
}

// These public-data lookups never connect to the submitted domain or phone.
// HTTP requests go only to fixed services; redirects are never followed.
function publicDomain(value) {
  if (typeof value !== 'string') return null;
  const domain = value.trim().toLowerCase().replace(/\.$/, '');
  return isValidDomain(domain) && normalizeDomain(domain) === domain && !isPrivateHost(domain)
    ? domain : null;
}

function publicEmail(value) {
  if (!isValidEmail(value)) return null;
  const email = normalizeEmail(value);
  const parts = email.split('@');
  if (parts.length !== 2 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(parts[0]) || !publicDomain(parts[1])) return null;
  return email;
}

function publicResult(source, sourceUrl, status, data = {}, reason, truncated = false) {
  const keys = Object.keys(data).filter(key => key !== 'meaning');
  const arrays = keys.map(key => data[key]).filter(Array.isArray);
  const populated = keys.filter(key => data[key] !== null && data[key] !== undefined
    && (!Array.isArray(data[key]) || data[key].length > 0));
  return {
    source, sourceUrl, status, observedAt: new Date().toISOString(), data,
    coverage: {
      sources: {
        attempted: 1,
        completed: ['found', 'not_found'].includes(status) ? 1 : 0,
        failed: ['unknown', 'blocked'].includes(status) ? 1 : 0,
        notWired: status === 'not_wired' ? 1 : 0,
      },
      fields: { populated: populated.length, attempted: keys.length },
      ...(arrays.length ? {
        records: { shown: arrays.reduce((sum, values) => sum + values.length, 0),
          total: arrays.reduce((sum, values) => sum + values.length, 0), truncated },
      } : {}),
    },
    ...(reason ? { reason } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

function isolatePublicSource(run, source, sourceUrl) {
  return Promise.resolve().then(run).catch(() =>
    publicResult(source, sourceUrl, 'unknown', {},
      'This source failed unexpectedly. Its result is unknown; other sources are reported independently.'));
}

function attachDatasetProvenance(result, dataset, name) {
  result.provenance = {
    name,
    sourceUrl: dataset.sourceUrl,
    fetchedAt: dataset.fetchedAt,
    publicationDate: dataset.publicationDate,
    rowCount: dataset.rowCount,
    sha256: dataset.sha256,
    stale: dataset.stale === true,
  };
  return result;
}

async function dnsQuery(method, name) {
  let timer;
  try {
    return await Promise.race([
      dns[method](name).then(value => ({ value }), error => ({
        empty: ['ENODATA', 'ENOTFOUND', 'ENONAME'].includes(error?.code),
      })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ empty: false }), 5000); }),
    ]);
  } catch (_) {
    return { empty: false };
  } finally {
    clearTimeout(timer);
  }
}

function cappedStrings(values) {
  const strings = values.filter(value => typeof value === 'string').map(value => value.slice(0, 253));
  return { values: strings.slice(0, 10), truncated: strings.length > 10 || values.some(value => typeof value === 'string' && value.length > 253) };
}

async function publicDns(domain, email = false) {
  const specs = email
    ? [['mx', 'resolveMx', domain], ['txt', 'resolveTxt', domain], ['dmarc', 'resolveTxt', `_dmarc.${domain}`]]
    : [
      ['a', 'resolve4', domain], ['aaaa', 'resolve6', domain], ['cname', 'resolveCname', domain],
      ['mx', 'resolveMx', domain], ['ns', 'resolveNs', domain], ['soa', 'resolveSoa', domain],
      ['txt', 'resolveTxt', domain], ['caa', 'resolveCaa', domain], ['srv', 'resolveSrv', domain],
    ];
  const answers = await Promise.all(specs.map(([, method, name]) => dnsQuery(method, name)));
  const data = {};
  let truncated = false;
  let any = false;
  let failed = false;
  let completed = 0;
  specs.forEach(([key], i) => {
    const answer = answers[i];
    if (!answer.value && !answer.empty) { data[key] = null; failed = true; return; }
    completed++;
    const records = Array.isArray(answer.value) ? answer.value
      : answer.value === undefined || answer.value === null ? [] : [answer.value];
    if (key === 'txt' || key === 'dmarc') {
      const values = records.map(parts => Array.isArray(parts) ? parts.join('') : '').filter(Boolean);
      data[key] = values.slice(0, 20);
      truncated ||= values.length > 20;
      any ||= values.length > 0;
    } else if (['mx', 'soa', 'caa', 'srv', 'https'].includes(key)) {
      data[key] = records.slice(0, 20).map(record => {
        if (record && typeof record === 'object') return { ...record };
        return record;
      });
      truncated ||= records.length > 20;
      any ||= records.length > 0;
    } else {
      const list = cappedStrings(records);
      data[key] = list.values;
      truncated ||= list.truncated;
      any ||= list.values.length > 0;
    }
  });
  let dohAttempted = 0;
  let dohCompleted = 0;
  if (!email) {
    const dnssec = await Promise.all(['DS', 'DNSKEY', 'HTTPS'].map(type => publicDnsOverHttps(domain, type)));
    dohAttempted = dnssec.length;
    for (let index = 0; index < dnssec.length; index++) {
      const key = ['ds', 'dnskey', 'https'][index];
      const answer = dnssec[index];
      if (answer.status !== 'ok') { data[key] = null; failed = true; continue; }
      dohCompleted++;
      data[key] = answer.records.slice(0, 20);
      truncated ||= answer.records.length > 20;
      any ||= answer.records.length > 0;
    }
    data.dnssecResolver = 'Google Public DNS over HTTPS (dns.google)';
  }
  const result = publicResult(email ? 'Email Domain DNS' : 'DNS', null,
    failed ? 'unknown' : any ? 'found' : 'not_found', data,
    failed ? 'One or more DNS record lookups failed or timed out. Any available answers are partial; missing fields are unknown.'
      : 'The configured DNS resolver returned these public records. DNS data does not establish ownership, mailbox existence, or deliverability.', truncated);
  result.coverage.sources = {
    attempted: specs.length + dohAttempted,
    completed: completed + dohCompleted,
    failed: specs.length + dohAttempted - completed - dohCompleted,
    notWired: 0,
  };
  result.coverage.records = {
    shown: Object.values(data).reduce((sum, value) => sum + (Array.isArray(value) ? value.length : 0), 0),
    total: Object.values(data).reduce((sum, value) => sum + (Array.isArray(value) ? value.length : 0), 0),
    truncated,
  };
  return result;
}

async function publicDnsOverHttps(domain, type) {
  const params = new URLSearchParams({ name: domain, type, do: 'true' });
  const response = await publicJson(`https://dns.google/resolve?${params}`);
  if (response.status !== 'ok' || !response.data || response.data.Status !== 0 || !Array.isArray(response.data.Answer || [])) {
    return { status: 'unknown', records: [] };
  }
  return { status: 'ok', records: (response.data.Answer || []).map(answer => ({
    name: answer.name, type: answer.type, ttl: answer.TTL, data: answer.data,
  })) };
}

const ROLE_EMAILS = Object.freeze([
  'admin', 'billing', 'contact', 'help', 'info', 'jobs', 'legal', 'noreply',
  'office', 'postmaster', 'press', 'sales', 'security', 'support', 'webmaster',
]);
const DKIM_SELECTORS = Object.freeze([
  'default', 'google', 'selector1', 'selector2', 's1', 's2', 'protonmail', 'mail',
]);
const PGP_CACHE = new Map();
const PGP_LAST_LOOKUP = new Map();

function parseSpf(record) {
  const mechanisms = record.trim().split(/\s+/).slice(1);
  const qualifier = [...mechanisms].reverse().find(item => /^[+\-~?]all$/i.test(item))?.[0] || 'implicit';
  return {
    record,
    qualifier: ({ '+': 'pass', '-': 'fail', '~': 'soft-fail', '?': 'neutral', implicit: 'unspecified' })[qualifier],
    mechanisms,
    includes: mechanisms.filter(value => /^include:/i.test(value)).map(value => value.slice(8)),
  };
}

function parseDmarc(record) {
  const fields = Object.fromEntries(record.split(';').map(part => part.trim()).filter(Boolean)
    .map(part => {
      const separator = part.indexOf('=');
      return separator < 0 ? [part.toLowerCase(), ''] : [part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim()];
    }));
  return {
    record,
    policy: fields.p || null,
    subdomainPolicy: fields.sp || null,
    reportingAddresses: [...(fields.rua || '').split(','), ...(fields.ruf || '').split(',')].filter(Boolean),
  };
}

function mailProviderFrom(mx, spf) {
  const hosts = (mx || []).map(record => record.exchange || '').join(' ').toLowerCase();
  const clues = `${hosts} ${(spf?.includes || []).join(' ')}`.toLowerCase();
  const providers = [
    ['Google Workspace', /google|googlemail/],
    ['Microsoft 365', /outlook|protection\.outlook|microsoft/],
    ['Proton', /proton/],
    ['Fastmail', /fastmail/],
    ['Zoho', /zoho/],
    ['Migadu', /migadu/],
  ];
  return providers.find(([, pattern]) => pattern.test(clues))?.[0] || (mx?.length ? 'Self-hosted or unknown' : 'Unknown');
}

function publicEmailStructure(email) {
  const local = email.split('@')[0];
  const base = local.split('+')[0];
  const role = ROLE_EMAILS.includes(base);
  return publicResult('Email Address Structure', null, 'found', {
    syntaxValid: true,
    plusAddressed: local.includes('+'),
    roleAccount: role,
    roleList: { name: 'PROBE common role-account list', version: '2026-12', rowCount: ROLE_EMAILS.length },
  }, 'This describes the address format only; it does not establish mailbox existence, deliverability, or who uses it.');
}

function publicEmailLists() {
  const reason = 'The required MIT disposable, forwarding/alias, and free-mail datasets are not included or enabled here. Absence from any list would not prove legitimacy.';
  return ['Disposable Address List', 'Forwarding and Alias List', 'Free-Mail Provider List'].map(source =>
    publicResult(source, null, 'not_wired', {}, reason));
}

async function publicMailPosture(domain, baseDns) {
  const baseData = baseDns?.data || {};
  const mxResult = Array.isArray(baseData.mx) ? baseData.mx : (await dnsQuery('resolveMx', domain)).value || [];
  const rootTxt = Array.isArray(baseData.txt) ? baseData.txt
    : ((await dnsQuery('resolveTxt', domain)).value || []).map(parts => Array.isArray(parts) ? parts.join('') : '');
  const dmarcTxt = Array.isArray(baseData.dmarc) ? baseData.dmarc
    : ((await dnsQuery('resolveTxt', `_dmarc.${domain}`)).value || []).map(parts => Array.isArray(parts) ? parts.join('') : '');
  const spfRecord = rootTxt.find(value => /^v=spf1(?:\s|;|$)/i.test(value)) || null;
  const dmarcRecord = dmarcTxt.find(value => /^v=dmarc1(?:\s|;|$)/i.test(value)) || null;
  const spf = spfRecord ? parseSpf(spfRecord) : null;
  const dmarc = dmarcRecord ? parseDmarc(dmarcRecord) : null;
  const dkimLookups = await Promise.all(DKIM_SELECTORS.map(async selector => ({
    selector,
    answer: await dnsQuery('resolveTxt', `${selector}._domainkey.${domain}`),
  })));
  const bimi = await dnsQuery('resolveTxt', `default._bimi.${domain}`);
  const mtaSts = await dnsQuery('resolveTxt', `_mta-sts.${domain}`);
  const tlsReport = await dnsQuery('resolveTxt', `_smtp._tls.${domain}`);
  const dkimKeys = dkimLookups.flatMap(({ selector, answer }) => {
    const records = answer.value || [];
    return records.map(parts => Array.isArray(parts) ? parts.join('') : '')
      .filter(record => /(?:^|;)\s*v=DKIM1/i.test(record) || /(?:^|;)\s*p=[A-Za-z0-9+/]/i.test(record))
      .map(record => {
        const key = record.match(/(?:^|;)\s*p=([^;]*)/i)?.[1]?.trim() || '';
        return { selector, keyType: /(?:^|;)\s*k=ed25519/i.test(record) ? 'Ed25519' : 'RSA or unspecified', keyLengthBits: key ? key.length * 6 : null };
      });
  });
  const data = {
    mx: mxResult.slice(0, 20).map(record => ({ exchange: record.exchange || '', priority: record.priority ?? null })),
    nullMx: mxResult.length === 1 && mxResult[0].exchange === '',
    spf,
    dmarc,
    dkim: { selectorsAttempted: DKIM_SELECTORS.length, selectors: DKIM_SELECTORS, keys: dkimKeys },
    bimi: (bimi.value || []).map(parts => Array.isArray(parts) ? parts.join('') : ''),
    mtaSts: (mtaSts.value || []).map(parts => Array.isArray(parts) ? parts.join('') : ''),
    tlsReporting: (tlsReport.value || []).map(parts => Array.isArray(parts) ? parts.join('') : ''),
    provider: mailProviderFrom(mxResult, spf),
    providerFingerprint: { name: 'Pinned MX/SPF fingerprints', version: '2026-12', rowCount: 6 },
  };
  const attempts = DKIM_SELECTORS.length + 3 + (!Array.isArray(baseData.mx) ? 1 : 0)
    + (!Array.isArray(baseData.txt) ? 1 : 0) + (!Array.isArray(baseData.dmarc) ? 1 : 0);
  const failed = dkimLookups.filter(result => !result.answer.value && !result.answer.empty).length
    + [bimi, mtaSts, tlsReport].filter(answer => !answer.value && !answer.empty).length;
  const status = spf || dmarc || mxResult.length || dkimKeys.length || data.bimi.length || data.mtaSts.length || data.tlsReporting.length
    ? 'found' : 'unknown';
  const meaning = `${data.provider === 'Unknown' ? 'The mail provider could not be identified' : `Mail for this domain appears to use ${data.provider}`}. ${spf ? 'The domain publishes sender rules that allow or reject mail sources.' : 'No usable sender rules were returned.'} ${dmarc ? `The domain asks receiving mail systems to apply its anti-forgery policy (${dmarc.policy || 'no policy value returned'}).` : 'No anti-forgery policy was confirmed.'} This does not prove a specific mailbox exists.`;
  const result = publicResult('Mail Delivery and Security Settings', null, failed ? 'unknown' : status, data,
    'These DNS records describe domain-level mail settings, not delivery or mailbox existence.');
  result.meaning = meaning;
  result.coverage.sources = { attempted: attempts, completed: attempts - failed, failed, notWired: 0 };
  result.coverage.selectors = { attempted: DKIM_SELECTORS.length, found: dkimKeys.length };
  return result;
}

async function publicGithubCommitEmail(email) {
  const source = 'GitHub Commit Authors';
  const query = new URLSearchParams({ q: `author-email:${email}`, per_page: '10' });
  const response = await publicJson(`https://api.github.com/search/commits?${query}`);
  if (response.status === 'blocked') return publicResult(source, 'https://github.com/search', 'blocked', {},
    'GitHub denied or rate-limited the public commit-author search.');
  const search = response.data;
  if (!search || !Array.isArray(search.items) || !Number.isSafeInteger(search.total_count)) {
    return publicResult(source, 'https://github.com/search', 'unknown', {},
      'GitHub commit-author search failed or returned incomplete data.');
  }
  const matches = search.items.filter(item => item?.commit?.author?.email?.toLowerCase() === email)
    .slice(0, 10).map(item => ({
      repository: item.repository?.full_name || null,
      url: item.html_url || null,
      date: item.commit?.author?.date || null,
      forkMetadata: true,
    }));
  return publicResult(source, 'https://github.com/search', matches.length ? 'found' : 'unknown',
    { matches, shown: matches.length, total: search.total_count, truncated: search.total_count > matches.length },
    matches.length
      ? 'These public commits contain an exact author-email match; forks or mirrors may carry original author metadata and do not prove account ownership.'
      : 'No exact public commit-author match was returned. Search omissions or private commits are possible.',
    search.total_count > matches.length);
}

async function publicOpenPgp(email, optIn = false) {
  const source = 'OpenPGP Verified Email Keys';
  const sourceUrl = 'https://keys.openpgp.org/';
  if (!optIn) return publicResult(source, sourceUrl, 'not_wired', {},
    'Not queried: OpenPGP email search requires separate opt-in. No key-presence conclusion is made.');
  const identifierKey = crypto.createHash('sha256').update(email).digest('hex');
  const now = Date.now();
  const cached = PGP_CACHE.get(identifierKey);
  if (cached && cached.until > now) return cached.result;
  const lastLookup = PGP_LAST_LOOKUP.get(identifierKey) || 0;
  if (now - lastLookup < 60000) return publicResult(source, sourceUrl, 'blocked', {},
    'The public key service allows about one email lookup per minute; this query is paused by the local rate limit.');
  PGP_LAST_LOOKUP.set(identifierKey, now);
  while (PGP_LAST_LOOKUP.size > 200) PGP_LAST_LOOKUP.delete(PGP_LAST_LOOKUP.keys().next().value);
  let response;
  try {
    response = await fetchStatusV(`https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(email)}`, 7000, 0);
  } catch (_) {
    return publicResult(source, sourceUrl, 'unknown', {}, 'The public key service could not be reached.');
  }
  if (response.status === 404) {
    const result = publicResult(source, sourceUrl, 'not_found', {},
      'No verified key for this exact address was found in the opt-in public key directory.');
    PGP_CACHE.set(identifierKey, { until: now + 60000, result });
    return result;
  }
  if (response.status === 429 || response.status === 403) return publicResult(source, sourceUrl, 'blocked', {},
    'The public key directory denied or rate-limited this exact-email lookup.');
  if (response.status !== 200 || !response.complete || response.redirectError || response.redirectHopLimitReached) {
    return publicResult(source, sourceUrl, 'unknown', {}, 'The public key directory returned incomplete or unusable data.');
  }
  try {
    const keys = await openpgp.readKeys({ armoredKeys: response.body });
    const verified = keys.filter(key => key.getUserIDs().some(userId =>
      userId.match(/<([^<>]+)>/)?.[1]?.toLowerCase() === email));
    const result = verified.length
      ? publicResult(source, sourceUrl, 'found', {
        keys: verified.slice(0, 5).map(key => ({
          fingerprint: key.getFingerprint(),
          keyId: key.getKeyID().toHex(),
          createdAt: key.getCreationTime().toISOString(),
        })),
        shown: Math.min(verified.length, 5),
        total: verified.length,
      }, 'The public directory returned a verified key for this address. This does not establish who controls the key or mailbox.')
      : publicResult(source, sourceUrl, 'unknown', {},
        'Returned key data did not contain a verified exact-address identity that could be confirmed.');
    PGP_CACHE.set(identifierKey, { until: now + 60000, result });
    while (PGP_CACHE.size > 200) PGP_CACHE.delete(PGP_CACHE.keys().next().value);
    return result;
  } catch (_) {
    return publicResult(source, sourceUrl, 'unknown', {}, 'The public key response could not be safely parsed.');
  }
}

async function publicJson(url) {
  try {
    const response = await fetchStatusV(url, 7000, 0);
    if (response.status === 403 || response.status === 429) return { status: 'blocked' };
    if (response.status !== 200 || !response.complete || response.redirectError || response.redirectHopLimitReached) return { status: 'unknown' };
    return { status: 'ok', data: JSON.parse(response.body) };
  } catch (_) {
    return { status: 'unknown' };
  }
}

async function publicCertificates(domain) {
  const source = 'Certificate Transparency';
  const sourceUrl = 'https://crt.sh/';
  const responses = await Promise.all([domain, `%.${domain}`].map(query =>
    publicJson(`https://crt.sh/?q=${encodeURIComponent(query)}&output=json`)));
  const complete = responses.filter(response => response.status === 'ok'
    && Array.isArray(response.data) && response.data.every(row => row && typeof row.name_value === 'string'));
  const failed = responses.length - complete.length;
  if (!complete.length) return publicResult(source, sourceUrl,
    responses.some(response => response.status === 'blocked') ? 'blocked' : 'unknown', {},
    'Certificate log queries failed or were rate-limited; no absence conclusion is available.');
  const unique = new Map();
  for (const row of complete.flatMap(response => response.data)) {
    const serial = typeof row.serial_number === 'string' ? row.serial_number.toLowerCase() : '';
    const issuer = typeof row.issuer_name === 'string' ? row.issuer_name : '';
    const key = serial ? `${issuer}:${serial}` : String(row.id || `${row.name_value}:${row.entry_timestamp}`);
    if (!unique.has(key)) unique.set(key, row);
  }
  const records = [...unique.values()];
  const names = new Set(records.flatMap(row => row.name_value.split(/\s+/)
    .map(name => name.trim().toLowerCase().replace(/^\*\./, ''))
    .filter(name => name === domain || name.endsWith(`.${domain}`))));
  const issuers = new Map();
  for (const row of records) {
    const issuer = row.issuer_name || 'Issuer not reported';
    issuers.set(issuer, (issuers.get(issuer) || 0) + 1);
  }
  const dates = records.map(row => row.entry_timestamp || row.not_before)
    .filter(date => typeof date === 'string' && !Number.isNaN(Date.parse(date))).sort();
  const now = Date.now();
  const currentlyValid = records.filter(row => Date.parse(row.not_before) <= now && Date.parse(row.not_after) >= now).length;
  const expired = records.filter(row => Number.isFinite(Date.parse(row.not_after)) && Date.parse(row.not_after) < now).length;
  const shownNames = [...names].sort().slice(0, 50);
  const data = {
    certificates: { shown: Math.min(records.length, 100), total: records.length, truncated: records.length > 100 },
    hostnames: { values: shownNames, shown: shownNames.length, total: names.size, truncated: names.size > shownNames.length },
    issuers: [...issuers].map(([name, count]) => ({ name, count })).slice(0, 25),
    validity: { currentlyValid, expired },
    count: records.length,
    firstSeen: dates[0] || null,
    lastSeen: dates.at(-1) || null,
  };
  const result = publicResult(source, sourceUrl, records.length ? 'found' : failed ? 'unknown' : 'not_found',
    data, 'Certificate hostnames are historical candidates, not proof that a host is live or controlled by the domain owner.',
    data.certificates.truncated || data.hostnames.truncated);
  result.meaning = `Certificate logs returned ${records.length} unique certificate records and ${names.size} distinct hostname candidates. These names may no longer be live and do not establish ownership.`;
  result.coverage.sources = { attempted: 2, completed: complete.length, failed, notWired: 0 };
  result.coverage.records = { shown: data.certificates.shown, total: data.certificates.total, truncated: data.certificates.truncated };
  return result;
}

async function publicRdap(domain) {
  const source = 'RDAP';
  const bootstrap = readFixedSource('iana-rdap');
  const sourceUrl = bootstrap.sourceUrl || 'https://data.iana.org/rdap/dns.json';
  if (bootstrap.status !== 'ready') {
    return publicResult(source, sourceUrl, 'unknown', {
      tldCoverage: { wired: 0, attempted: 1, directoryTlds: 0 },
    }, 'The IANA RDAP directory is not cached yet. Registration status is unknown while its fixed-source background refresh runs.');
  }
  const endpoint = resolveRdapEndpoint(domain, bootstrap);
  const coverage = {
    wired: endpoint.status === 'ready' ? 1 : 0,
    attempted: 1,
    directoryTlds: bootstrap.rowCount,
    fetchedAt: bootstrap.fetchedAt,
    stale: bootstrap.stale === true,
  };
  if (endpoint.status !== 'ready') {
    return attachDatasetProvenance(
      publicResult(source, sourceUrl, 'unknown', { tldCoverage: coverage }, endpoint.reason),
      bootstrap, 'IANA RDAP bootstrap',
    );
  }
  const base = endpoint.endpoints.find(value => value.startsWith('https://'));
  if (!base) return attachDatasetProvenance(
    publicResult(source, sourceUrl, 'unknown', { tldCoverage: coverage }, 'The IANA bootstrap lists no usable secure RDAP service.'),
    bootstrap, 'IANA RDAP bootstrap',
  );
  const response = await publicJson(`${base.replace(/\/+$/, '')}/domain/${encodeURIComponent(domain)}`);
  if (response.status === 'blocked') return attachDatasetProvenance(
    publicResult(source, sourceUrl, 'blocked', {}, 'Registration service denied or rate-limited the lookup.'),
    bootstrap, 'IANA RDAP bootstrap',
  );
  const json = response.data;
  if (!json || json.objectClassName !== 'domain' || !Array.isArray(json.events)) {
    return attachDatasetProvenance(
      publicResult(source, sourceUrl, 'unknown', { tldCoverage: coverage },
        'Registration data unavailable or unsupported. A registry response such as 404 does not mean the domain is unregistered.'),
      bootstrap, 'IANA RDAP bootstrap',
    );
  }
  const events = json.events.filter(event => ['registration', 'expiration', 'last changed'].includes(event?.eventAction)
    && typeof event.eventDate === 'string' && !Number.isNaN(Date.parse(event.eventDate)))
    .slice(0, 10).map(event => ({ action: event.eventAction, date: event.eventDate.slice(0, 40) }));
  const statuses = cappedStrings(Array.isArray(json.status) ? json.status : []);
  const registrar = (json.entities || []).find(entity => Array.isArray(entity?.roles) && entity.roles.includes('registrar'));
  const registrarName = registrar?.vcardArray?.[1]?.find(field => Array.isArray(field) && field[0] === 'fn')?.[3] || null;
  const registrant = (json.entities || []).find(entity => Array.isArray(entity?.roles) && entity.roles.includes('registrant'));
  const registrantOrganization = registrant?.vcardArray?.[1]?.find(field => Array.isArray(field) && field[0] === 'org')?.[3] || null;
  const nameservers = cappedStrings((json.nameservers || []).map(server => server?.ldhName).filter(Boolean));
  const referral = (json.links || []).find(link => link?.rel === 'related' && typeof link.href === 'string')?.href || null;
  return attachDatasetProvenance(publicResult(source, sourceUrl, 'found', {
    registrar: registrarName,
    registrantOrganization,
    events,
    status: statuses.values,
    nameservers: nameservers.values,
    secureDNS: json.secureDNS?.delegationSigned ?? null,
    registrarReferral: referral,
    tldCoverage: coverage,
  }, 'Registration data does not establish who currently controls the domain.',
    statuses.truncated || json.events.length > 10), bootstrap, 'IANA RDAP bootstrap');
}

async function publicIpRdap(address, family) {
  const source = family === 4 ? 'iana-ipv4' : 'iana-ipv6';
  const bootstrap = readFixedSource(source);
  if (bootstrap.status !== 'ready') return { status: 'unknown', reason: 'The IANA IP RDAP bootstrap is not cached yet.' };
  const endpoint = resolveIpRdapEndpoint(address, bootstrap);
  if (endpoint.status !== 'ready') return { status: 'unknown', reason: endpoint.reason, provenance: bootstrap };
  const base = endpoint.endpoints.find(value => value.startsWith('https://'));
  if (!base) return { status: 'unknown', reason: 'The IANA IP bootstrap lists no usable secure RDAP service.', provenance: bootstrap };
  const response = await publicJson(`${base.replace(/\/+$/, '')}/ip/${encodeURIComponent(address)}`);
  const json = response.data;
  if (!json || !['ip network', 'ip'].includes(json.objectClassName)) {
    return {
      status: response.status === 'blocked' ? 'blocked' : 'unknown',
      reason: 'The IP registration service did not return usable public registration data.',
      provenance: bootstrap,
    };
  }
  const organization = (json.entities || []).flatMap(entity =>
    entity?.vcardArray?.[1] || []).find(field => Array.isArray(field) && field[0] === 'org')?.[3] || null;
  return {
    status: 'found',
    data: {
      address,
      networkName: json.name || null,
      handle: json.handle || null,
      startAddress: json.startAddress || null,
      endAddress: json.endAddress || null,
      organization,
      country: json.country || null,
    },
    provenance: bootstrap,
  };
}

async function publicIpContext(domainDns) {
  const discovered = [...(domainDns?.data?.a || []).map(address => ({ address, family: 4 })),
    ...(domainDns?.data?.aaaa || []).map(address => ({ address, family: 6 }))];
  const total = discovered.length;
  const addresses = discovered.filter(item => !isPrivateHost(item.address)).slice(0, 3);
  const results = await Promise.all(addresses.map(item => publicIpRdap(item.address, item.family)));
  const successes = results.filter(result => result.status === 'found');
  const failed = results.length - successes.length;
  const result = publicResult('IP Registration Context', 'https://data.iana.org/rdap/',
    results.length && !failed ? 'found' : 'unknown',
    {
      addresses: { shown: results.length, total, truncated: total > results.length },
      networks: successes.map(result => result.data),
    },
    failed ? 'Some public IP registration lookups are unavailable. Network registration context does not identify a website operator or visitor.'
      : 'IP registration records describe a network allocation, not who operates a domain or website.',
    total > results.length);
  result.coverage.sources = {
    attempted: results.length,
    completed: successes.length,
    failed,
    notWired: 0,
  };
  const datasets = [...new Map(results.filter(item => item.provenance).map(item =>
    [item.provenance.source, {
      name: item.provenance.source,
      sourceUrl: item.provenance.sourceUrl,
      fetchedAt: item.provenance.fetchedAt,
      publicationDate: item.provenance.publicationDate,
      rowCount: item.provenance.rowCount,
      sha256: item.provenance.sha256,
      stale: item.provenance.stale === true,
    }])).values()];
  if (datasets.length) result.provenance = { datasets };
  return result;
}

function parseCdxRows(json) {
  if (!Array.isArray(json) || !Array.isArray(json[0]) || !json[0].includes('timestamp')) return null;
  const timestampIndex = json[0].indexOf('timestamp');
  const rows = json.slice(1);
  if (!rows.every(row => Array.isArray(row) && /^\d{14}$/.test(row[timestampIndex] || ''))) return null;
  return rows.map(row => row[timestampIndex]).sort();
}

async function publicWayback(domain) {
  const source = 'Internet Archive CDX';
  const sourceUrl = 'https://web.archive.org/';
  const base = { url: `${domain}/*`, output: 'json', fl: 'timestamp', filter: 'statuscode:200' };
  const queries = [
    { ...base, from: '19900101', limit: '1' },
    { ...base, fastLatest: 'true', limit: '1' },
    { ...base, collapse: 'urlkey', limit: '1000' },
  ];
  const responses = await Promise.all(queries.map(query =>
    publicJson(`https://web.archive.org/cdx/search/cdx?${new URLSearchParams(query)}`)));
  const parsed = responses.map(response => response.status === 'ok' ? parseCdxRows(response.data) : null);
  const completed = parsed.filter(Array.isArray).length;
  if (!completed) return publicResult(source, sourceUrl,
    responses.some(response => response.status === 'blocked') ? 'blocked' : 'unknown', {},
    'The archive index failed; its capture history is unknown.');
  const sample = parsed[2] || [];
  const earliest = parsed[0]?.[0] || sample[0] || null;
  const latest = parsed[1]?.at(-1) || sample.at(-1) || null;
  const truncated = sample.length >= 1000;
  const result = publicResult(source, sourceUrl, sample.length || earliest || latest ? 'found' : completed < 3 ? 'unknown' : 'not_found', {
    earliestCapture: earliest,
    latestCapture: latest,
    sample: { returned: sample.length, shown: Math.min(sample.length, 20), totalCaptures: null, truncated, sampled: true },
  }, 'These are public archive index dates, not the current website. Capture totals are unknown; the bounded sample may be incomplete.',
  truncated || completed < 3);
  result.meaning = `The public archive returned ${sample.length} capture date${sample.length === 1 ? '' : 's'} in its bounded sample; earliest ${earliest || 'unknown'}, latest ${latest || 'unknown'}. The total number of captures is unknown.`;
  result.coverage.sources = { attempted: 3, completed, failed: 3 - completed, notWired: 0 };
  result.coverage.records = { shown: Math.min(sample.length, 20), total: sample.length, truncated };
  return result;
}

async function publicCommonCrawl(domain) {
  const source = 'Common Crawl';
  const sourceUrl = 'https://commoncrawl.org/';
  const indexList = await publicJson('https://index.commoncrawl.org/collinfo.json');
  if (indexList.status !== 'ok' || !Array.isArray(indexList.data) || !indexList.data.length) {
    return publicResult(source, sourceUrl, indexList.status === 'blocked' ? 'blocked' : 'unknown', {},
      'The latest public crawl index list is unavailable; archived pages are unknown.');
  }
  const latest = indexList.data[0];
  let endpoint;
  try { endpoint = new URL(latest['cdx-api']); } catch (_) { endpoint = null; }
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.hostname !== 'index.commoncrawl.org') {
    return publicResult(source, sourceUrl, 'unknown', {}, 'The crawl index did not provide an approved fixed Common Crawl search endpoint.');
  }
  endpoint.search = new URLSearchParams({
    url: `${domain}/*`, output: 'json', filter: 'status:200', collapse: 'urlkey', limit: '1000',
  }).toString();
  let response;
  try { response = await fetchStatusV(endpoint.href, 7000, 0); }
  catch (_) { response = null; }
  if (!response || response.status !== 200 || !response.complete || response.redirectError || response.redirectHopLimitReached) {
    return publicResult(source, sourceUrl, response?.status === 403 || response?.status === 429 ? 'blocked' : 'unknown', {},
      'The latest public crawl index query failed or was limited.');
  }
  let records;
  try {
    records = response.body.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
      .filter(record => typeof record.timestamp === 'string' && /^\d{14}$/.test(record.timestamp));
  } catch (_) { records = null; }
  if (!records) return publicResult(source, sourceUrl, 'unknown', {}, 'The latest public crawl returned incomplete or invalid records.');
  const dates = records.map(record => record.timestamp).sort();
  const truncated = records.length >= 1000;
  const result = publicResult(source, sourceUrl, records.length ? 'found' : 'not_found', {
    index: latest.id || latest.name || 'latest index',
    captures: { returned: records.length, shown: Math.min(records.length, 20), totalInIndex: null, truncated, sampled: true },
    earliestCapture: dates[0] || null,
    latestCapture: dates.at(-1) || null,
  }, 'These pages appeared in the latest available Common Crawl index; results do not describe the current website. The bounded sample may be incomplete.',
    truncated);
  result.meaning = `The latest public web crawl returned ${records.length} matching page records; earliest ${dates[0] || 'unknown'}, latest ${dates.at(-1) || 'unknown'}. This is an archive sample, not the current website.`;
  result.coverage.records = { shown: Math.min(records.length, 20), total: records.length, truncated };
  result.coverage.sources = { attempted: 2, completed: 2, failed: 0, notWired: 0 };
  return result;
}

async function publicUrlscan(domain) {
  const source = 'Existing urlscan.io scans';
  const sourceUrl = 'https://urlscan.io/';
  const query = new URLSearchParams({ q: `domain:${domain}`, size: '100' });
  const response = await publicJson(`https://urlscan.io/api/v1/search/?${query}`);
  if (response.status === 'blocked') return publicResult(source, sourceUrl, 'blocked', {},
    'The existing-scan search was denied or rate-limited. No scan was submitted.');
  const search = response.data;
  if (!search || !Array.isArray(search.results) || !Number.isSafeInteger(search.total)) {
    return publicResult(source, sourceUrl, 'unknown', {},
      'Existing public scan search failed or returned incomplete data. No scan was submitted.');
  }
  const results = search.results.slice(0, 20).map(item => ({
    url: item._id ? `https://urlscan.io/result/${encodeURIComponent(item._id)}/` : null,
    date: item.task?.time || null,
  }));
  const dates = results.map(item => item.date).filter(Boolean).sort();
  const result = publicResult(source, sourceUrl, results.length ? 'found' : 'not_found', {
    scans: results,
    records: { shown: results.length, total: search.total, truncated: search.total > results.length },
    earliestScan: dates[0] || null,
    latestScan: dates.at(-1) || null,
  }, 'This search only reads existing public scans; no scan was submitted. A scan does not establish that the domain is currently live or controlled by its registrant.',
  search.total > results.length);
  result.meaning = `The existing public scan index returned ${search.total} result${search.total === 1 ? '' : 's'}; ${results.length} are shown. No new scan was submitted.`;
  result.coverage.records = { shown: results.length, total: search.total, truncated: search.total > results.length };
  return result;
}

function publicPhone(phone, country = 'AU') {
  const parsed = parsePublicPhone(phone, country);
  if (!parsed) throw new TypeError('Invalid phone number');
  const validity = parsed.valid ? 'found' : 'unknown';
  const allocationDataset = parsed.country === 'AU' ? readFixedSource('acma-numbering')
    : ['US', 'CA'].includes(parsed.country) ? readFixedSource('nanpa-numbering')
      : { status: 'not_wired', reason: 'No allocation table is enabled for this country.' };
  const allocation = allocationDataset.status === 'ready'
    ? lookupAllocation(parsed, { enabled: true, dataset: allocationDataset })
    : allocationDataset.status === 'not_wired'
      ? lookupAllocation(parsed, { enabled: false })
      : {
        status: 'unknown',
        meaning: 'Allocation data is enabled but not currently available from its fixed source, so no block status can be determined.',
        reason: allocationDataset.reason || 'No fresh allocation table is cached.',
      };
  const data = {
    ...parsed,
    digits: parsed.e164.replace(/\D/g, '').length,
    international: true,
  };
  delete data.countryChoices;
  const details = publicResult('Phone Number Details', null, validity, data,
    'Parsed locally using libphonenumber-js/max metadata. Number validity and line type do not establish service, ownership, or subscriber identity.');
  details.provenance = parsed.metadata;
  const allocationFields = allocationResultFields(allocation);
  const allocationResult = publicResult('Number Allocation', allocationDataset.sourceUrl || null,
      allocationFields.status, allocationFields.data,
      allocation.reason || allocation.meaning);
  if (allocation.provenance) allocationResult.provenance = allocation.provenance;
  const google = googlePhoneData.lookup(parsed);
  const googleResult = publicResult('Original Carrier, Area, and Time Zone', null, google.status, google.data, google.reason);
  googleResult.provenance = google.provenance;
  return [
    details,
    allocationResult,
    googleResult,
  ];
}

async function publicGithubEmail(email) {
  const source = 'GitHub';
  const sourceUrl = 'https://github.com/';
  const query = new URLSearchParams({ q: `"${email}" in:email`, per_page: '5' });
  const searchResponse = await publicJson(`https://api.github.com/search/users?${query}`);
  if (searchResponse.status === 'blocked') return publicResult(source, sourceUrl, 'blocked', {}, 'GitHub search denied or rate-limited the lookup.');
  const search = searchResponse.data;
  if (!search || !Array.isArray(search.items) || search.incomplete_results !== false
    || !Number.isSafeInteger(search.total_count) || search.total_count < 0) {
    return publicResult(source, sourceUrl, 'unknown', {}, 'GitHub search failed, was limited, or returned incomplete data.');
  }
  const candidates = search.items.slice(0, 5).filter(item => typeof item?.login === 'string'
    && /^[A-Za-z0-9-]{1,39}$/.test(item.login));
  const profileResponses = await Promise.all(candidates.map(item => publicJson(`https://api.github.com/users/${encodeURIComponent(item.login)}`)));
  const profiles = profileResponses.map(response => response.data);
  const matches = profiles.filter(profile => typeof profile?.email === 'string'
    && profile.email.toLowerCase() === email && typeof profile.login === 'string'
    && /^[A-Za-z0-9-]{1,39}$/.test(profile.login))
    .map(profile => ({ login: profile.login, url: `https://github.com/${profile.login}` }));
  if (profileResponses.some(response => response.status === 'blocked')) {
    return publicResult(source, sourceUrl, 'blocked', matches.length ? { profiles: matches } : {},
      'GitHub denied or rate-limited profile verification; any matches shown are incomplete.', matches.length > 0);
  }
  if (!matches.length) return publicResult(source, sourceUrl, 'unknown', {},
    'No exact public profile email was verified; search omissions and private emails are possible.');
  return publicResult(source, sourceUrl, 'found', { profiles: matches },
    'Public profile email matched; this does not establish ownership of an account.',
    search.total_count > candidates.length || profiles.some(profile => !profile));
}

async function lookupPublicData(type, value, options = {}) {
  if (type === 'domain') {
    const domain = publicDomain(value);
    if (!domain) throw new TypeError('Invalid domain');
    const dnsResult = await isolatePublicSource(() => publicDns(domain), 'DNS', null);
    return Promise.all([
      Promise.resolve(dnsResult),
      isolatePublicSource(() => publicMailPosture(domain, dnsResult), 'Mail Delivery and Security Settings', null),
      isolatePublicSource(() => publicCertificates(domain), 'Certificate Transparency', 'https://crt.sh/'),
      isolatePublicSource(() => publicIpContext(dnsResult), 'IP Registration Context', 'https://data.iana.org/rdap/'),
      isolatePublicSource(() => publicRdap(domain), 'RDAP', 'https://data.iana.org/rdap/dns.json'),
      isolatePublicSource(() => publicWayback(domain), 'Internet Archive CDX', 'https://web.archive.org/'),
      isolatePublicSource(() => publicCommonCrawl(domain), 'Common Crawl', 'https://commoncrawl.org/'),
      isolatePublicSource(() => publicUrlscan(domain), 'Existing urlscan.io scans', 'https://urlscan.io/'),
    ]);
  }
  if (type === 'email') {
    const email = publicEmail(value);
    if (!email) throw new TypeError('Invalid email');
    const domain = publicDomain(email.split('@')[1]);
    const dnsResult = await isolatePublicSource(() => publicDns(domain, true), 'Email Domain DNS', null);
    const results = await Promise.all([
      Promise.resolve(dnsResult),
      isolatePublicSource(() => publicMailPosture(domain, dnsResult), 'Mail Delivery and Security Settings', null),
      isolatePublicSource(() => publicIpContext(dnsResult), 'IP Registration Context', 'https://data.iana.org/rdap/'),
      isolatePublicSource(() => publicRdap(domain), 'RDAP', 'https://data.iana.org/rdap/dns.json'),
      isolatePublicSource(() => publicGithubEmail(email), 'GitHub', 'https://github.com/search'),
      isolatePublicSource(() => publicGithubCommitEmail(email), 'GitHub Commit Authors', 'https://github.com/search'),
      isolatePublicSource(() => publicEmailStructure(email), 'Email Address Structure', null),
      isolatePublicSource(() => publicOpenPgp(email, options.pgpOptIn === true), 'OpenPGP Verified Email Keys', 'https://keys.openpgp.org/'),
    ]);
    return [...results.slice(0, 6), ...publicEmailLists(), results[6], results[7]];
  }
  if (type === 'phone') return publicPhone(value, options.country || 'AU');
  throw new TypeError('Invalid request');
}

module.exports = {  analyzeEmailDomain, probeHibpPublicPage, probeDuckDuckGoEmail,
  probeBingEmail, probeGitHubEmail, buildEmailPivots, analyzePhoneNumber, probeDuckDuckGoPhone,
  probeBingPhone, buildPhonePivots, probeDomainDns, probeDomainReachability, probeDomainCrtSh,
  buildDomainPivots, publicDomain, publicEmail, lookupPublicData };
