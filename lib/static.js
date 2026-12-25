'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT_DIR, IS_PRODUCTION, getScanSites, getCataloguedCount, LAB_RUNTIME_FINGERPRINT } = require('./config');
const { activeSourceCounts } = require('./source-counts');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css' : 'text/css; charset=utf-8',
  '.js'  : 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml' : 'application/xml; charset=utf-8',
  '.txt' : 'text/plain; charset=utf-8',
  '.ico' : 'image/x-icon',
  '.svg' : 'image/svg+xml',
  '.png' : 'image/png',
};

/* ── Security headers ─────────────────────────────────────────────────
 * Applied to every response. CSP allows same-origin scripts/styles plus
 * the Cloudflare Turnstile script/frame (widget + its own beacon calls).
 * `style-src 'unsafe-inline'` is required because index.html uses a
 * handful of inline style="" attributes; script-src does NOT need
 * 'unsafe-inline' since there are no inline <script> blocks or on*=
 * handlers in the markup. */
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https:",
  "connect-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

// /recover carries a single-use token in the fragment: no fonts, no
// third-party anything except the lazily loaded Turnstile script.
const RECOVER_CSP = [
  "default-src 'none'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

function setSecurityHeaders(res, pathname) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // Recovery links carry a single-use token in the fragment; never leak it.
  res.setHeader('Referrer-Policy', pathname === '/recover' ? 'no-referrer' : 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', pathname === '/recover' ? RECOVER_CSP : CSP);
  if (IS_PRODUCTION) {
    // Render terminates TLS in front of this process, so it's safe to
    // tell browsers to always use HTTPS for this origin going forward.
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }
}

/* ── Static file helper ───────────────────────────────────────────────── */
// Small in-memory cache for versioned static assets (css/js) to
// avoid a synchronous disk read on every single request. Data files that
// may be regenerated at runtime (sites.json) are
// intentionally excluded so edits are picked up without a restart.
const _staticCache = new Map(); // filePath → Buffer
const CACHEABLE_EXT = new Set(['.css', '.js']);
const PUBLIC_SCRIPT_FILES = new Set(['script.min.js', 'roadmap.min.js', 'recover.min.js']
  .map(filename => path.join(ROOT_DIR, filename).toLowerCase()));

function isPrivateScript(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const relative = path.relative(ROOT_DIR, path.resolve(filePath)).toLowerCase().split(path.sep);
  let resolved = relative;
  try {
    resolved = path.relative(fs.realpathSync(ROOT_DIR), fs.realpathSync(filePath)).toLowerCase().split(path.sep);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return true;
  }
  const billingPrivate = relative[0] === 'billing-private' ||
    (relative[0] === 'migrations' && relative[1] === 'billing') ||
    resolved[0] === '..' || resolved[0] === 'billing-private' ||
    (resolved[0] === 'migrations' && resolved[1] === 'billing');
  return billingPrivate || (ext === '.js' && !PUBLIC_SCRIPT_FILES.has(path.resolve(filePath).toLowerCase())) || ext === '.map';
}

/* ── Public file allowlist ────────────────────────────────────────────
 * The web root is the repository root, so serving "whatever exists" would
 * expose reports/ (contact-form PII), dotfiles (.git, .github), internal
 * briefs under docs/, and the paid engine catalogue. A file is public
 * only if it is explicitly listed here, a blog page, or a social card
 * image. Adding a public asset means adding it to this list. Scripts are
 * additionally gated by isPrivateScript, so both checks must pass. */
// The accuracy draft is served separately only on an identified staging service.
const PUBLIC_ROOT_FILES = new Set([
  'index.html', 'privacy.html', 'terms.html', 'roadmap.html', 'recover.html',
  'script.min.js', 'roadmap.min.js', 'recover.min.js', 'styles.min.css', 'editorial.min.css',
  'sites.json',
  'robots.txt', 'sitemap.xml', 'llms.txt', 'favicon.svg',
]);

function isPublicAsset(filePath) {
  const relative = path.relative(ROOT_DIR, path.resolve(filePath)).toLowerCase();
  if (!relative || path.isAbsolute(relative)) return false;
  const segments = relative.split(path.sep);
  if (segments[0] === '..') return false;
  if (segments.length === 1) return PUBLIC_ROOT_FILES.has(segments[0]);
  if (segments.length === 2 && segments[0] === '.well-known') return segments[1] === 'security.txt';
  if (segments.length === 2 && segments[0] === 'blog') return segments[1].endsWith('.html');
  if (segments.length === 2 && segments[0] === 'social') return segments[1].endsWith('.png');
  return false;
}

function isPrivateFile(filePath) {
  return isPrivateScript(filePath) || !isPublicAsset(filePath);
}

const CLEAN_PAGE_ROUTES = new Map([
  ['/recover', 'recover.html'],
  ['/roadmap', 'roadmap.html'],
  ['/privacy', 'privacy.html'],
  ['/terms', 'terms.html'],
  ['/blog/audit-your-username-footprint', 'blog/audit-your-username-footprint.html'],
  ['/blog/choosing-a-private-username', 'blog/choosing-a-private-username.html'],
  ['/blog/giving-up-your-privacy', 'blog/giving-up-your-privacy.html'],
  ['/blog/accuracy-methodology', 'blog/accuracy-methodology.html'],
  ['/blog/how-to-search-a-username', 'blog/how-to-search-a-username.html'],
  ['/blog/when-a-profile-field-stays-empty', 'blog/when-a-profile-field-stays-empty.html'],
  ['/blog/profile-details-pilot', 'blog/profile-details-pilot.html'],
  ['/blog/checking-the-checks', 'blog/checking-the-checks.html'],
  ['/blog/why-probe-abstains', 'blog/why-probe-abstains.html'],
  ['/blog/maintaining-a-source-catalog', 'blog/maintaining-a-source-catalog.html'],
]);

const LEGACY_PAGE_REDIRECTS = new Map([
  ['/index.html', '/'],
  ...[
    ['measuring-username-search-accuracy', '/blog/accuracy-methodology'],
    ['improving-accuracy-without-guessing', '/blog/accuracy-methodology'],
    ['reading-an-accuracy-snapshot', '/blog/accuracy-methodology'],
    ['what-were-building-next', '/roadmap'],
    ['the-soft-404-epidemic', '/blog/'],
    ['decay-of-the-open-web', '/blog/'],
    ['the-internet-isnt-forever', '/blog/'],
    ['what-your-username-doesnt-hide', '/blog/'],
  ].flatMap(([slug, target]) => [[`/blog/${slug}`, target], [`/blog/${slug}.html`, target]]),
  ...Array.from(CLEAN_PAGE_ROUTES, ([cleanPath, filePath]) => [`/${filePath}`, cleanPath])
    .filter(([legacyPath]) => legacyPath !== '/index.html'),
]);

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (isPrivateFile(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('Not found');
  }
  const ct  = MIME[ext] || 'application/octet-stream';
  try {
    let data = CACHEABLE_EXT.has(ext) ? _staticCache.get(filePath) : undefined;
    if (!data) {
      data = fs.readFileSync(filePath);
      if (CACHEABLE_EXT.has(ext)) _staticCache.set(filePath, data);
    }
    const cacheControl = ext === '.html'
      ? 'no-cache, no-store, must-revalidate'
      : CACHEABLE_EXT.has(ext)
        ? 'public, max-age=86400'
        : 'public, max-age=3600';
    res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': cacheControl });
    res.end(data);
  } catch (_) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

function serveStagingAccuracy(res, pathname, head = false) {
  if (pathname !== '/accuracy' && pathname !== '/accuracy.html') return false;
  const identities = [process.env.RENDER_SERVICE_NAME, process.env.PROBE_SERVICE_NAME].filter(Boolean);
  const staging = process.env.PROBE_STAGING === '1' &&
    identities.every(name => name === 'probe-staging') &&
    (!IS_PRODUCTION || identities.length > 0);
  if (!staging) return false;
  const now = Date.now();
  const counts = activeSourceCounts(getScanSites(now), [], now);
  const values = {
    ACTIVE: counts.total, AUTOMATIC: counts.automatic, MANUAL: counts.manual,
    CATALOGUED: getCataloguedCount(now), DATE: new Date(now).toISOString().slice(0, 10),
    SNAPSHOT: LAB_RUNTIME_FINGERPRINT.catalogueHash,
  };
  const html = fs.readFileSync(path.join(ROOT_DIR, 'accuracy.html'), 'utf8')
    .replace(/\{\{(ACTIVE|AUTOMATIC|MANUAL|CATALOGUED|DATE|SNAPSHOT)\}\}/g, (_, key) => values[key]);
  res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  res.end(head ? undefined : html);
  return true;
}

function handleHead(res, pathname) {
  if (serveStagingAccuracy(res, pathname, true)) return;
  let decodedHeadPath;
  try { decodedHeadPath = decodeURIComponent(pathname); }
  catch (_) { res.writeHead(400); return res.end(); }
  const headPath = pathname === '/'
    ? 'index.html'
    : CLEAN_PAGE_ROUTES.get(pathname) || decodedHeadPath.replace(/^\//, '');
  const safeHeadPath = path.normalize(headPath).replace(/^(\.\.[\\/])+/, '');
  let fullHeadPath = path.join(ROOT_DIR, safeHeadPath);
  // GET serves a directory's index.html, so HEAD must describe that same file.
  try { if (fs.statSync(fullHeadPath).isDirectory()) fullHeadPath = path.join(fullHeadPath, 'index.html'); }
  catch (_) { /* missing path: the 404 below handles it */ }
  if (isPrivateFile(fullHeadPath)) {
    res.writeHead(404, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (!fullHeadPath.startsWith(ROOT_DIR + path.sep) || !fs.existsSync(fullHeadPath)) {
    res.writeHead(404);
    return res.end();
  }
  const ext = path.extname(fullHeadPath).toLowerCase();
  const cacheControl = ext === '.html'
    ? 'no-cache, no-store, must-revalidate'
    : CACHEABLE_EXT.has(ext)
      ? 'public, max-age=86400'
      : 'public, max-age=3600';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
  });
  return res.end();
}

/* ── Static files ───────────────────────────────────────────────────── */
function serveRequestPath(res, pathname) {
  if (serveStagingAccuracy(res, pathname)) return;
  let filePath;
  if (pathname === '/') {
    filePath = path.join(ROOT_DIR, 'index.html');
  } else if (CLEAN_PAGE_ROUTES.has(pathname)) {
    filePath = path.join(ROOT_DIR, CLEAN_PAGE_ROUTES.get(pathname));
  } else {
    // Sanitize – prevent path traversal
    let decodedPath;
    try { decodedPath = decodeURIComponent(pathname); }
    catch (_) { res.writeHead(400); return res.end('Bad Request'); }
    const normalized = path.normalize(decodedPath).replace(/^(\.\.[\\/])+/, '');
    filePath = path.join(ROOT_DIR, normalized);
    if (!filePath.startsWith(ROOT_DIR + path.sep) && filePath !== ROOT_DIR) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    try {
      if (fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, 'index.html');
    } catch (_) { /* serveStatic returns the 404 */ }
  }

  serveStatic(res, filePath);
}

module.exports = { setSecurityHeaders, LEGACY_PAGE_REDIRECTS, serveStatic, handleHead,
  serveRequestPath };
