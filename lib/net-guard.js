'use strict';

const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

const BLOCKED_ADDRESSES = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([address, prefix]) => BLOCKED_ADDRESSES.addSubnet(address, prefix, 'ipv4'));
// IPv4-mapped IPv6 (::ffff:a.b.c.d) is matched against the IPv4 rules above
// by BlockList itself; an explicit ::ffff:0:0/96 rule would block all IPv4.
[
  ['::', 96], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].forEach(([address, prefix]) => BLOCKED_ADDRESSES.addSubnet(address, prefix, 'ipv6'));

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (!family) return true;
  return BLOCKED_ADDRESSES.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function publicLookup(hostname, options, callback) {
  const opts = typeof options === 'number' ? { family: options } : (options || {});
  // Resolver seam for tests: an injected lookup replaces the ambient
  // resolver entirely, so a test never depends on public DNS answering.
  const lookupFn = lookupOverride || dns.lookup;
  lookupFn(hostname, { all: true, verbatim: true })
    .then(addresses => {
      const publicAddresses = addresses.filter(item => !isPrivateAddress(item.address));
      if (!publicAddresses.length) throw new Error('Private or non-routable address blocked');
      const requestedFamily = Number(opts.family) || 0;
      const eligible = requestedFamily
        ? publicAddresses.filter(item => item.family === requestedFamily)
        : publicAddresses;
      if (!eligible.length) throw new Error('No address for requested family');
      if (opts.all) return callback(null, eligible);
      callback(null, eligible[0].address, eligible[0].family);
    })
    .catch(error => callback(error));
}

// SSRF guard shared by proxy endpoints that accept an arbitrary target URL.
// IP-literal hosts never reach publicLookup (Node skips DNS for them), so
// this check is the only barrier for them; URL hostnames bracket IPv6.
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = net.isIP(h);
  return (
    (family > 0 && isPrivateAddress(h)) ||
    h === '' || h === 'localhost' || h.endsWith('.localhost') ||
    h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')
  );
}

/* ── Safe URL for href (prevent javascript: etc.) ─────────────────────── */
function isSafeUrl(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'https:' || p.protocol === 'http:';
  } catch (_) { return false; }
}

/* ── Test seams ──────────────────────────────────────────────────────────
 * Fixtures run local servers on 127.0.0.1 and stub DNS without touching
 * the ambient resolver. Both seams default to off: the allowlist is empty
 * and there is no lookup override. Nothing in production code ever sets
 * either of them, and no loopback address is special-cased here — a host
 * is allowed only when a test explicitly allowlists it.
 *   setTestHostAllowlist(hosts) — hosts exempt from the isBlockedHost
 *     refusal (IP literals never reach a DNS lookup, so this is their
 *     only path into a fixture). Pass [] to clear.
 *   setLookupOverride(fn) — fn(hostname, { all, verbatim }) with the
 *     dns.promises.lookup signature; replaces the resolver used by
 *     publicLookup. Pass null to restore the real resolver. */
const testHostAllowlist = new Set();
let lookupOverride = null;
// A spawned server under test cannot call setTestHostAllowlist, so the
// allowlist may also be seeded from the environment. Test-only: never set
// in production (Render config does not set it). Empty by default.
for (const host of (process.env.PROBE_TEST_ALLOW_PRIVATE_HOSTS || '').split(',')) {
  if (host.trim()) testHostAllowlist.add(normalizeHost(host.trim()));
}

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function setTestHostAllowlist(hosts) {
  testHostAllowlist.clear();
  for (const host of hosts || []) testHostAllowlist.add(normalizeHost(host));
}

function isTestHostAllowed(hostname) {
  return testHostAllowlist.has(normalizeHost(hostname));
}

// The guard's refusal check: a private host is blocked unless a test has
// explicitly allowlisted it. Production callers must use this, never
// isPrivateHost directly, so fixtures can run without editing prod code.
function isBlockedHost(hostname) {
  return isPrivateHost(hostname) && !isTestHostAllowed(hostname);
}

function setLookupOverride(fn) {
  lookupOverride = typeof fn === 'function' ? fn : null;
}

module.exports = { publicLookup, isPrivateHost, isBlockedHost, isTestHostAllowed, setTestHostAllowlist, setLookupOverride };
