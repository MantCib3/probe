'use strict';

const dns = require('dns').promises;
const { fetchStatus, fetchStatusV } = require('./http-fetch');
const { hashBodySample, normalizeResult } = require('./classifier');
const { normalizePhone, isValidPhone, normalizeDomain, normalizeEmail, isValidDomain, isValidEmail } = require('./validation');
const { isPrivateHost } = require('./net-guard');
const { parsePublicPhone, lookupAllocation } = require('./public-phone');
const { readFixedSource, resolveRdapEndpoint } = require('./public-data-runtime');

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
    ? [['mx', 'resolveMx', domain], ['spf', 'resolveTxt', domain], ['dmarc', 'resolveTxt', `_dmarc.${domain}`]]
    : [['a', 'resolve4', domain], ['aaaa', 'resolve6', domain], ['mx', 'resolveMx', domain], ['ns', 'resolveNs', domain]];
  const answers = await Promise.all(specs.map(([, method, name]) => dnsQuery(method, name)));
  const data = {};
  let truncated = false;
  let any = false;
  let failed = false;
  specs.forEach(([key], i) => {
    const answer = answers[i];
    if (!answer.value && !answer.empty) { data[key] = null; failed = true; return; }
    const records = answer.value || [];
    if (email && (key === 'spf' || key === 'dmarc')) {
      data[key] = records.some(parts => Array.isArray(parts) && new RegExp(`^v=${key}1(?:\\s|;|$)`, 'i').test(parts.join('')));
      any ||= data[key];
    } else {
      const list = cappedStrings(key === 'mx' ? records.map(record => record.exchange) : records);
      data[key] = list.values;
      truncated ||= list.truncated;
      any ||= list.values.length > 0;
    }
  });
  return publicResult(email ? 'Email Domain DNS' : 'DNS', null,
    failed ? 'unknown' : any ? 'found' : 'not_found', data,
    failed ? 'Configured DNS resolver: one or more queries failed or timed out; partial data is not a negative result.'
      : 'Configured DNS resolver; records do not establish ownership, mailbox existence, or deliverability.', truncated);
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
  const response = await publicJson(`https://crt.sh/?q=${encodeURIComponent(domain)}&output=json`);
  if (response.status === 'blocked') return publicResult(source, sourceUrl, 'blocked', {}, 'Certificate service denied or rate-limited the lookup.');
  const json = response.data;
  if (!Array.isArray(json) || !json.every(row => row && typeof row.name_value === 'string')) {
    return publicResult(source, sourceUrl, 'unknown', {}, 'Certificate lookup failed or returned incomplete data.');
  }
  const dates = json.map(row => row?.entry_timestamp).filter(date => typeof date === 'string' && /^\d{4}-\d\d-\d\d/.test(date)).sort();
  return publicResult(source, sourceUrl, json.length ? 'found' : 'not_found',
    { count: json.length, firstSeen: dates[0] || null, lastSeen: dates.at(-1) || null },
    'Certificate log entries do not establish current operation or ownership.');
}

async function publicRdap(domain) {
  const source = 'RDAP';
  const bootstrap = readFixedSource('iana-rdap');
  const sourceUrl = bootstrap.sourceUrl || 'https://data.iana.org/rdap/dns.json';
  if (bootstrap.status !== 'ready') {
    return publicResult(source, sourceUrl, 'unknown', {
      tldCoverage: { covered: 0, total: 'not yet available' },
    }, 'The IANA RDAP directory is not cached yet. Registration status is unknown while its fixed-source background refresh runs.');
  }
  const endpoint = resolveRdapEndpoint(domain, bootstrap);
  const coverage = { covered: bootstrap.rowCount, total: bootstrap.rowCount, fetchedAt: bootstrap.fetchedAt };
  if (endpoint.status !== 'ready') {
    return publicResult(source, sourceUrl, 'unknown', { tldCoverage: coverage }, endpoint.reason);
  }
  const base = endpoint.endpoints.find(value => value.startsWith('https://'));
  if (!base) return publicResult(source, sourceUrl, 'unknown', { tldCoverage: coverage }, 'The IANA bootstrap lists no usable secure RDAP service.');
  const response = await publicJson(`${base.replace(/\/+$/, '')}/domain/${encodeURIComponent(domain)}`);
  if (response.status === 'blocked') return publicResult(source, sourceUrl, 'blocked', {}, 'Registration service denied or rate-limited the lookup.');
  const json = response.data;
  if (!json || json.objectClassName !== 'domain' || !Array.isArray(json.events)) {
    return publicResult(source, sourceUrl, 'unknown', { tldCoverage: coverage },
      'Registration data unavailable or unsupported. A registry response such as 404 does not mean the domain is unregistered.');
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
  return publicResult(source, sourceUrl, 'found', {
    registrar: registrarName,
    registrantOrganization,
    events,
    status: statuses.values,
    nameservers: nameservers.values,
    secureDNS: json.secureDNS?.delegationSigned ?? null,
    registrarReferral: referral,
    tldCoverage: coverage,
  }, 'Registration data does not establish who currently controls the domain.',
    statuses.truncated || json.events.length > 10);
}

async function publicArchive(domain) {
  const source = 'Internet Archive';
  const sourceUrl = 'https://web.archive.org/';
  const params = new URLSearchParams({ url: `${domain}/`, output: 'json', fl: 'timestamp,statuscode', filter: 'statuscode:200', limit: '11' });
  const response = await publicJson(`https://web.archive.org/cdx/search/cdx?${params}`);
  if (response.status === 'blocked') return publicResult(source, sourceUrl, 'blocked', {}, 'Archive service denied or rate-limited the lookup.');
  const json = response.data;
  if (!Array.isArray(json) || !Array.isArray(json[0]) || json[0][0] !== 'timestamp' || json[0][1] !== 'statuscode'
    || !json.slice(1).every(row => Array.isArray(row) && /^\d{14}$/.test(row[0]) && row[1] === '200')) {
    return publicResult(source, sourceUrl, 'unknown', {}, 'Archive index unavailable or returned an unexpected response.');
  }
  const snapshots = json.slice(1, 11).map(row => row[0]);
  return publicResult(source, sourceUrl, snapshots.length ? 'found' : 'not_found',
    { earliestSnapshots: snapshots }, 'Earliest indexed captures of the exact homepage URL; not a complete history.', json.length > 11);
}

function publicPhone(phone, country = 'AU') {
  const parsed = parsePublicPhone(phone, country);
  if (!parsed) throw new TypeError('Invalid phone number');
  const validity = parsed.valid ? 'found' : 'unknown';
  const allocationDataset = parsed.country === 'AU' ? readFixedSource('acma-numbering')
    : ['US', 'CA'].includes(parsed.country) ? readFixedSource('nanpa-numbering')
      : { status: 'not_wired', reason: 'No allocation table is enabled for this country.' };
  const allocation = lookupAllocation(parsed, {
    enabled: allocationDataset.status === 'ready',
    dataset: allocationDataset.status === 'ready' ? allocationDataset : null,
  });
  const data = {
    ...parsed,
    digits: parsed.e164.replace(/\D/g, '').length,
    international: true,
  };
  delete data.countryChoices;
  return [
    publicResult('Phone Number Details', null, validity, data,
      'Parsed locally using libphonenumber-js/max metadata. Number validity and line type do not establish service, ownership, or subscriber identity.'),
    publicResult('Number Allocation', allocationDataset.sourceUrl || null,
      allocation.status === 'not_wired' ? 'not_wired' : allocation.status,
      { ...(allocation.data || {}), meaning: allocation.meaning },
      allocation.reason || allocation.meaning),
    publicResult('Original Carrier, Area, and Time Zone', null, 'not_wired', {},
      'The pinned Google allocation datasets are not wired in this deployment. Current carrier and device location are not established.'),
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
    return Promise.all([publicDns(domain), publicCertificates(domain), publicRdap(domain), publicArchive(domain)]);
  }
  if (type === 'email') {
    const email = publicEmail(value);
    if (!email) throw new TypeError('Invalid email');
    const domain = publicDomain(email.split('@')[1]);
    return Promise.all([publicDns(domain, true), publicGithubEmail(email)]);
  }
  if (type === 'phone') return publicPhone(value, options.country || 'AU');
  throw new TypeError('Invalid request');
}

module.exports = {  analyzeEmailDomain, probeHibpPublicPage, probeDuckDuckGoEmail,
  probeBingEmail, probeGitHubEmail, buildEmailPivots, analyzePhoneNumber, probeDuckDuckGoPhone,
  probeBingPhone, buildPhonePivots, probeDomainDns, probeDomainReachability, probeDomainCrtSh,
  buildDomainPivots, publicDomain, publicEmail, lookupPublicData };
