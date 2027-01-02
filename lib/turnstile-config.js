'use strict';

function invalidTurnstileSitekey(env) {
  const sitekey = (env.TURNSTILE_SITEKEY || '').trim();
  const secret = (env.TURNSTILE_SECRET || '').trim();
  if (!sitekey) return false;
  return sitekey.length >= 30 || (secret && sitekey === secret) || /[\s\x00-\x1f\x7f-\x9f]/.test(sitekey);
}

module.exports = { invalidTurnstileSitekey };
