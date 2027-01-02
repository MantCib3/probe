'use strict';

const { isIP } = require('node:net');
const { TRUST_PROXY, CF_FRONTED, TRUST_X_REAL_IP } = require('./config');

/**
 * Resolve the client IP using an explicit trust chain instead of blindly
 * reading X-Forwarded-For (which any client can set to an arbitrary value
 * to evade rate limiting). Preference order:
 *   1. CF-Connecting-IP — only trusted if CF_FRONTED=1 and requests cannot
 *      bypass Cloudflare, which overwrites this header. It is spoofable on
 *      a directly reachable origin such as Railway.
 *   2. X-Real-IP — only trusted if TRUST_X_REAL_IP=1 and the platform edge
 *      overwrites client-supplied values before forwarding to the process.
 *   3. Right-most X-Forwarded-For entry — only trusted if TRUST_PROXY=1
 *      (that hop is the one appended by our own trusted reverse proxy;
 *      anything the client prepended to the left is untrustworthy).
 *   4. Raw socket address — used when no trusted header contains a valid IP.
 */
function resolveClientIp(req, { cfFronted, trustXRealIp, trustProxy }) {
  if (cfFronted) {
    const cfIp = (req.headers['cf-connecting-ip'] || '').trim();
    if (isIP(cfIp)) return cfIp;
  }
  if (trustXRealIp) {
    const realIp = (req.headers['x-real-ip'] || '').trim();
    if (isIP(realIp)) return realIp;
  }
  if (trustProxy) {
    const xff = (req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (isIP(xff)) return xff;
  }
  return req.socket.remoteAddress || '0.0.0.0';
}

function getClientIp(req) {
  return resolveClientIp(req, { cfFronted: CF_FRONTED, trustXRealIp: TRUST_X_REAL_IP, trustProxy: TRUST_PROXY });
}

/** Read up to maxLen bytes from req body, resolve as string. */
function readBody(req, maxLen = 8192) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxLen) {
        tooLarge = true;
        const error = new Error('body_too_large');
        error.code = 'BODY_TOO_LARGE';
        reject(error);
        return;
      }
      data += chunk;
    });
    req.on('end', () => { if (!tooLarge) resolve(data); });
    req.on('error', error => { if (!tooLarge) reject(error); });
  });
}

module.exports = { getClientIp, resolveClientIp, readBody };
