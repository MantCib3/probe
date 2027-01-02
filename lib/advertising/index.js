'use strict';

const { domainToASCII } = require('node:url');
const { isIP } = require('node:net');

function domainName(value) {
  if (typeof value !== 'string' || value !== value.trim() || /[^a-zA-Z0-9.-]/.test(value)) return null;
  const domain = domainToASCII(value.toLowerCase().replace(/\.$/, ''));
  if (!domain || domain.length > 253 || isIP(domain) || !domain.includes('.')) return null;
  return domain.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label)) ? domain : null;
}

function parseAdsTxt(body) {
  if (typeof body !== 'string') throw new TypeError('ads.txt body must be a string');
  const records = [];
  const directives = [];
  let malformed = 0;
  body.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).forEach((raw, index) => {
    const line = raw.split('#', 1)[0].trim();
    if (!line) return;
    if (!line.includes(',') && line.includes('=')) {
      const match = /^([a-z][a-z0-9_-]*)\s*=\s*(\S+)$/i.exec(line);
      if (!match) { malformed++; return; }
      directives.push({ name: match[1].toLowerCase(), value: match[2], line: index + 1 });
      return;
    }
    const fields = line.split(',').map(field => field.trim());
    const system = domainName(fields[0]);
    const relationship = (fields[2] || '').toUpperCase();
    if ((fields.length !== 3 && fields.length !== 4) || !system ||
        !fields[1] || /\s/.test(fields[1]) || !['DIRECT', 'RESELLER'].includes(relationship) ||
        (fields.length === 4 && (!fields[3] || /\s/.test(fields[3])))) {
      malformed++;
      return;
    }
    records.push({ system, accountId: fields[1], relationship,
      certificationId: fields[3] || null, line: index + 1 });
  });
  return { records, directives, malformed, state: records.length || directives.length ? 'ok' : malformed ? 'malformed' : 'checked-empty' };
}

function parseSellersJson(body) {
  if (typeof body !== 'string') throw new TypeError('sellers.json body must be a string');
  if (!body.trim()) return { sellers: [], malformed: 0, state: 'checked-empty' };
  let json;
  try { json = JSON.parse(body); } catch (_) {
    return { sellers: [], malformed: 1, state: 'malformed' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray(json.sellers)) {
    return { sellers: [], malformed: 1, state: 'malformed' };
  }
  const sellers = [];
  let malformed = 0;
  for (const seller of json.sellers) {
    if (!seller || typeof seller !== 'object' || Array.isArray(seller) ||
        typeof seller.seller_id !== 'string' || !seller.seller_id.trim() ||
        seller.seller_id !== seller.seller_id.trim() ||
        !['PUBLISHER', 'INTERMEDIARY', 'BOTH'].includes(seller.seller_type) ||
        (seller.is_confidential !== undefined && ![0, 1, false, true].includes(seller.is_confidential))) {
      malformed++;
      continue;
    }
    const confidential = seller.is_confidential === 1 || seller.is_confidential === true;
    sellers.push({ sellerId: seller.seller_id, sellerType: seller.seller_type, confidential,
      name: !confidential && typeof seller.name === 'string' ? seller.name : null,
      domain: !confidential ? domainName(seller.domain) : null });
  }
  return { sellers, malformed, state: sellers.length ? 'ok' : malformed ? 'malformed' : 'checked-empty' };
}

function resolveSeller(parsed, sellerId) {
  const matches = parsed.sellers.filter(seller => seller.sellerId === sellerId);
  if (!matches.length) return { state: 'not-found', seller: null };
  if (matches.length > 1) return { state: 'ambiguous', seller: null };
  return { state: matches[0].confidential ? 'confidential' : 'resolved', seller: matches[0] };
}

function parseTrackers(html) {
  if (typeof html !== 'string') throw new TypeError('HTML must be a string');
  const records = [];
  const seen = new Set();
  const add = (type, id, index) => {
    const key = `${type}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    records.push({ type, id, line: html.slice(0, index).split('\n').length });
  };
  const visible = html.replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '));
  const tags = /<script\b([^>]*)>/gi;
  let tag;
  while ((tag = tags.exec(visible))) {
    const closing = /<\/script(?=[\s/>])/gi;
    closing.lastIndex = tags.lastIndex;
    const end = closing.exec(visible);
    if (!end) break;
    const endOfTag = visible.indexOf('>', closing.lastIndex);
    if (endOfTag < 0) break;
    tag[2] = visible.slice(tags.lastIndex, end.index);
    tag[0] = visible.slice(tag.index, endOfTag + 1);
    tags.lastIndex = endOfTag + 1;
    const attrs = tag[1];
    const src = /(?:^|\s)src\s*=\s*(["'])(.*?)\1/i.exec(attrs);
    if (src) {
      try {
        const url = new URL(src[2].replace(/&amp;/gi, '&'), 'https://invalid.example');
        const host = url.hostname.toLowerCase();
        const id = url.searchParams.get('id');
        if (host === 'www.googletagmanager.com' && url.pathname === '/gtm.js' && /^GTM-[A-Z0-9]+$/.test(id || '')) add('gtm', id, tag.index);
        if (host === 'www.googletagmanager.com' && url.pathname === '/gtag/js' && /^(?:G-[A-Z0-9]+|UA-\d+-\d+)$/.test(id || '')) add('google-analytics', id, tag.index);
      } catch (_) { /* Invalid static URL. */ }
    }
    const client = /(?:^|\s)data-ad-client\s*=\s*(["'])(ca-pub-\d{16})\1/i.exec(attrs);
    if (client) add('adsense', client[2].toLowerCase(), tag.index);
    const commands = /\b(gtag|ga)\s*\(\s*(['"])(config|create)\2\s*,\s*(['"])((?:G-[A-Z0-9]+|UA-\d+-\d+))\4\s*\)/g;
    let command;
    while ((command = commands.exec(tag[2]))) {
      if ((command[1] === 'gtag' && command[3] === 'config') ||
          (command[1] === 'ga' && command[3] === 'create' && command[5].startsWith('UA-'))) {
        add('google-analytics', command[5], tag.index + tag[0].indexOf(tag[2]) + command.index);
      }
    }
    const signatures = [
      ['meta-pixel', /\bfbq\s*\(\s*['"]init['"]\s*,\s*['"](\d{5,20})['"]/g],
      ['tiktok-pixel', /\bttq\.load\s*\(\s*['"]([A-Za-z0-9]{10,40})['"]/g],
      ['linkedin-insight', /\b_linkedin_partner_id\s*=\s*['"](\d+)['"]/g],
      ['x-pixel', /\btwq\s*\(\s*['"]config['"]\s*,\s*['"]([a-z0-9]{5,20})['"]/g],
      ['microsoft-clarity', /\bclarity\s*\(\s*['"]init['"]\s*,\s*['"]([a-z0-9]{5,20})['"]/g],
      ['hotjar', /\b_hjSettings\s*=\s*\{[^}]*\bhjid\s*:\s*(\d+)/g]
    ];
    for (const [type, pattern] of signatures) {
      let match;
      while ((match = pattern.exec(tag[2]))) add(type, match[1], tag.index + tag[0].indexOf(tag[2]) + match.index);
    }
    if (/\bnew\s+UET\s*\(/.test(tag[2])) {
      const uet = /\bti\s*:\s*['"](\d+)['"]/.exec(tag[2]);
      if (uet) add('microsoft-uet', uet[1], tag.index + tag[0].indexOf(tag[2]) + uet.index);
    }
  }
  return { records, state: records.length ? 'ok' : 'checked-empty' };
}

const KINDS = new Set(['ads.txt', 'app-ads.txt', 'sellers.json', 'trackers']);
const STRONG_TYPES = new Set(['corporate-registry', 'audited-acquisition']);

function buildAdvertisingGraph({ domains = [], observations = [], strongSignals = [] } = {}) {
  if (!Array.isArray(domains) || !Array.isArray(observations) || !Array.isArray(strongSignals)) throw new TypeError('Expected domain, observation and signal arrays');
  const sites = new Set(domains.map(domain => {
    const name = domainName(domain);
    if (!name) throw new TypeError('Invalid domain');
    return name;
  }));
  const checked = Object.fromEntries([...KINDS].map(kind => [kind, new Set()]));
  const byKey = new Map();
  const findings = [];
  const artifacts = [];
  const sellerArtifacts = new Map();

  for (const observation of observations) {
    const domain = domainName(observation?.domain);
    if (!domain || !KINDS.has(observation.kind) || typeof observation.source !== 'string' ||
        !observation.source.trim() || typeof observation.content !== 'string') throw new TypeError('Invalid observation');
    if (observation.kind !== 'sellers.json') sites.add(domain);
    checked[observation.kind].add(domain);
    const parsed = observation.kind === 'sellers.json' ? parseSellersJson(observation.content) :
      observation.kind === 'trackers' ? parseTrackers(observation.content) : parseAdsTxt(observation.content);
    const { state, malformed = 0 } = parsed;
    const provenance = observation.provenance ?? null;
    if (provenance !== null && (typeof provenance !== 'object' || Array.isArray(provenance))) throw new TypeError('Invalid provenance');
    const role = typeof observation.role === 'string' ? observation.role : null;
    artifacts.push({ domain, kind: observation.kind, source: observation.source, provenance, role, state, malformed });
    if (observation.kind === 'sellers.json') {
      const existing = sellerArtifacts.get(domain) || [];
      existing.push(parsed);
      sellerArtifacts.set(domain, existing);
    }
    for (const record of [...(parsed.records || []), ...(parsed.directives || []), ...(parsed.sellers || [])]) {
      findings.push({ level: 'L1', domain, kind: observation.kind, source: observation.source, provenance, role, record });
      let key;
      if (observation.kind === 'trackers') key = `tracker:${record.type}:${record.id}`;
      else if ((observation.kind === 'ads.txt' || observation.kind === 'app-ads.txt') && record.accountId) key = `seller:${record.system}:${record.accountId}`;
      if (!key) continue;
      if (!byKey.has(key)) byKey.set(key, new Map());
      const domains = byKey.get(key);
      if (!domains.has(domain)) domains.set(domain, []);
      domains.get(domain).push({ kind: observation.kind, source: observation.source, provenance, role, line: record.line });
    }
  }

  const associations = [];
  for (const [key, domains] of byKey) {
    const names = [...domains.keys()].sort();
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
      const kind = key.startsWith('tracker:') ? 'trackers' : 'ads';
      const denominator = kind === 'trackers' ? checked.trackers.size :
        new Set([...checked['ads.txt'], ...checked['app-ads.txt']]).size;
      associations.push({ level: 'L2', domains: [names[i], names[j]], key,
        label: kind === 'trackers' ? 'shared measurement identifier observed' : 'shared seller account observed',
        provenance: [...domains.get(names[i]).map(item => ({ domain: names[i], ...item })),
          ...domains.get(names[j]).map(item => ({ domain: names[j], ...item }))],
        commonness: { domains: names.length, checkedDomains: denominator, totalDomains: sites.size },
        alternatives: ['shared provider or reseller', 'agency-managed account or tag', 'coincidence or stale configuration'] });
    }
  }

  const groupedSignals = new Map();
  for (const signal of strongSignals) {
    const domains = Array.isArray(signal?.domains) ? signal.domains.map(domainName).sort() : [];
    if (domains.length !== 2 || !domains[0] || !domains[1] || domains[0] === domains[1] ||
        !domains.every(domain => sites.has(domain)) || !STRONG_TYPES.has(signal.type) ||
        typeof signal.source !== 'string' || !signal.source.trim()) throw new TypeError('Invalid strong signal');
    const fact = { level: 'L1', kind: 'verified-ownership-signal', domains, type: signal.type, source: signal.source,
      provenance: signal.provenance ?? null };
    findings.push(fact);
    const key = JSON.stringify(domains);
    if (!groupedSignals.has(key)) groupedSignals.set(key, []);
    groupedSignals.get(key).push(fact);
  }
  const ownership = [];
  for (const [key, signals] of groupedSignals) {
    if (signals.some(a => signals.some(b => a.type !== b.type && a.source !== b.source))) {
      ownership.push({ level: 'L3', domains: JSON.parse(key), signals,
        alternatives: ['records may be stale or refer to a past transaction'] });
    }
  }
  const resolutions = [];
  for (const finding of findings) {
    if (!['ads.txt', 'app-ads.txt'].includes(finding.kind) || !finding.record.accountId) continue;
    const entries = sellerArtifacts.get(finding.record.system);
    if (!entries) continue;
    const parsed = { sellers: entries.flatMap(entry => entry.sellers) };
    resolutions.push({ domain: finding.domain, source: finding.source, provenance: finding.provenance, line: finding.record.line,
      system: finding.record.system, accountId: finding.record.accountId,
      sellerSources: artifacts.filter(a => a.kind === 'sellers.json' && a.domain === finding.record.system)
        .map(a => ({ source: a.source, provenance: a.provenance })),
      ...resolveSeller(parsed, finding.record.accountId) });
  }
  const nodes = new Map();
  const edges = [];
  const node = (id, type, value) => {
    if (!nodes.has(id)) nodes.set(id, { id, type, value });
    return id;
  };
  const siteNode = domain => node(JSON.stringify(['site', domain]), 'site', domain);
  for (const domain of sites) siteNode(domain);
  for (const finding of findings) {
    if (finding.kind === 'verified-ownership-signal') continue;
    const record = finding.record;
    const from = finding.kind === 'sellers.json'
      ? node(JSON.stringify(['ad-system', finding.domain]), 'ad-system', finding.domain)
      : siteNode(finding.domain);
    let to;
    if (finding.kind === 'trackers') {
      to = node(JSON.stringify(['tracker', record.type, record.id]), 'tracker', { type: record.type, id: record.id });
    } else if (finding.kind === 'sellers.json' || record.accountId) {
      const system = finding.kind === 'sellers.json' ? finding.domain : record.system;
      const accountId = finding.kind === 'sellers.json' ? record.sellerId : record.accountId;
      to = node(JSON.stringify(['seller-account', system, accountId]), 'seller-account', { system, accountId });
    } else {
      to = node(JSON.stringify(['directive', finding.domain, record.name, record.value]), 'directive',
        { name: record.name, value: record.value });
    }
    const time = finding.provenance?.fetchedAt ?? null;
    edges.push({ level: 'L1', from, to, kind: finding.kind, source: finding.source,
      provenance: finding.provenance, role: finding.role, record, firstSeen: time, lastSeen: time });
    const evidence = { level: 'L1', source: finding.source, provenance: finding.provenance,
      firstSeen: time, lastSeen: time };
    if (record.accountId) {
      const system = node(JSON.stringify(['ad-system', record.system]), 'ad-system', record.system);
      edges.push({ ...evidence, from: to, to: system, kind: 'account-at-system' });
    }
    if (finding.kind === 'sellers.json' && !record.confidential && (record.name || record.domain)) {
      const entity = node(JSON.stringify(['seller-entity', finding.domain, record.sellerId]), 'seller-entity',
        { name: record.name, domain: record.domain });
      edges.push({ ...evidence, from: to, to: entity, kind: 'seller-disclosure' });
      if (record.domain) {
        const sellerDomain = node(JSON.stringify(['seller-domain', record.domain]), 'seller-domain', record.domain);
        edges.push({ ...evidence, from: entity, to: sellerDomain, kind: 'seller-domain' });
      }
    }
    if (['ownerdomain', 'managerdomain'].includes(record.name) && domainName(record.value)) {
      const domain = domainName(record.value);
      const domainType = record.name === 'ownerdomain' ? 'owner-domain' : 'manager-domain';
      const declared = node(JSON.stringify([domainType, domain]), domainType, domain);
      edges.push({ ...evidence, from, to: declared, kind: record.name });
    }
  }
  for (const association of associations) {
    const times = association.provenance.map(item => item.provenance?.fetchedAt).filter(time => typeof time === 'string').sort();
    edges.push({ ...association, from: siteNode(association.domains[0]), to: siteNode(association.domains[1]),
      firstSeen: times[0] ?? null, lastSeen: times.at(-1) ?? null });
  }
  for (const relation of ownership) {
    const times = relation.signals.map(item => item.provenance?.fetchedAt).filter(time => typeof time === 'string').sort();
    edges.push({ ...relation, from: siteNode(relation.domains[0]), to: siteNode(relation.domains[1]),
      firstSeen: times[0] ?? null, lastSeen: times.at(-1) ?? null });
  }
  return { sites: [...sites].sort(), nodes: [...nodes.values()], edges, artifacts, findings, associations, ownership, resolutions,
    denominators: { totalDomains: sites.size, checkedDomains: Object.fromEntries([...KINDS].map(kind => [kind, checked[kind].size])) } };
}

module.exports = { domainName, parseAdsTxt, parseSellersJson, resolveSeller, parseTrackers, buildAdvertisingGraph };
