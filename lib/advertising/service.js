'use strict';

const { createCollector, MAX_SELLERS } = require('./fetch');
const { parseAdsTxt, parseSellersJson, parseTrackers, resolveSeller, buildAdvertisingGraph } = require('./index');
const { advertisingLibraries } = require('./libraries');

const VERSION = 'advertising-evidence-1';

function omitAbsent(value) {
  if (Array.isArray(value)) return value.map(omitAbsent);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== null && item !== undefined)
    .map(([key, item]) => [key, omitAbsent(item)]));
}

async function lookupAdvertising(domain, developerDomain, options = {}) {
  const collector = options.collector || createCollector();
  const artifacts = [];
  const observations = [];
  const sellerDomains = new Set();
  const listings = [];
  const fetchOptions = { parserVersion: VERSION };

  async function collect(host, kind, path, parser) {
    const fetched = await collector.fetchArtifact(`https://${host}${path}`, fetchOptions);
    const parsed = fetched.state === 'ok' ? parser(fetched.body) : null;
    const artifact = { domain: host, kind, state: parsed?.state === 'malformed' ? 'malformed' : fetched.state,
      provenance: fetched.provenance, ...(fetched.reason ? { reason: fetched.reason } : {}) };
    if (parsed) artifact.parsed = parsed;
    artifacts.push(artifact);
    if (fetched.state !== 'unavailable') {
      observations.push({ domain: host, kind, source: fetched.provenance.url,
        content: fetched.state === 'ok' ? fetched.body : '', provenance: fetched.provenance,
        role: host === domain ? 'domain' : 'developer' });
    }
    if (parsed?.records && kind !== 'trackers') {
      for (const record of parsed.records) {
        sellerDomains.add(record.system);
        listings.push({ domain: host, kind, source: fetched.provenance.url, ...record });
      }
    }
  }

  await collect(domain, 'ads.txt', '/ads.txt', parseAdsTxt);
  await collect(domain, 'app-ads.txt', '/app-ads.txt', parseAdsTxt);
  if (developerDomain && developerDomain !== domain) {
    await collect(developerDomain, 'app-ads.txt', '/app-ads.txt', parseAdsTxt);
  }
  await collect(domain, 'trackers', '/', parseTrackers);

  const sellerFiles = await collector.fetchSellers([...sellerDomains], fetchOptions);
  const sellerIndex = new Map();
  for (const file of sellerFiles) {
    const parsed = file.state === 'ok' ? parseSellersJson(file.body) : null;
    artifacts.push({ domain: file.domain, kind: 'sellers.json',
      state: parsed?.state === 'malformed' ? 'malformed' : file.state,
      provenance: file.provenance, ...(file.reason ? { reason: file.reason } : {}), ...(parsed ? { parsed } : {}) });
    if (parsed) sellerIndex.set(file.domain, parsed);
    if (file.state !== 'unavailable') {
      observations.push({ domain: file.domain, kind: 'sellers.json', source: file.provenance.url,
        content: file.state === 'ok' ? file.body : '', provenance: file.provenance });
    }
  }

  const resolutions = listings.map(listing => {
    const parsed = sellerIndex.get(listing.system);
    const resolution = parsed?.state === 'malformed' ? { state: 'malformed' } :
      parsed ? resolveSeller(parsed, listing.accountId) : { state: 'unavailable' };
    return { ...listing, ...resolution };
  });
  const resolved = resolutions.filter(item => item.state === 'resolved').length;
  const graph = buildAdvertisingGraph({ domains: [domain, ...(developerDomain ? [developerDomain] : [])], observations });
  const libraries = advertisingLibraries(domain);
  for (const link of libraries) {
    graph.nodes.push({ id: `library-search:${link.platform}`, type: 'advertiser-search',
      value: { platform: link.platform, url: link.url, keyword: domain, linkOnly: true } });
  }
  return omitAbsent({
    domain, ...(developerDomain ? { developerDomain } : {}),
    limits: { sellerDomains: MAX_SELLERS, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024, deadlineMs: 15000 },
    denominators: { listed: listings.length, resolved, unresolvedOrConfidential: listings.length - resolved,
      sellerDomainsListed: sellerDomains.size, sellerDomainsFetched: sellerFiles.length },
    artifacts, resolutions, graph, libraries,
    notice: 'Commercial infrastructure clues only; shared sellers or tags do not prove common ownership. No device or person tracking.',
  });
}

module.exports = { lookupAdvertising, VERSION };
