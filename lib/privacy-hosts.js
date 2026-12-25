'use strict';

const PROFILE_CAPTURE_DENIED_HOSTS = new Set([
  'forum.breastcancernow.org',
  'www.sextfun.com',
]);

function isProfileCaptureDeniedHost(hostname) {
  const host = String(hostname || '').replace(/\.$/, '').toLowerCase();
  return [...PROFILE_CAPTURE_DENIED_HOSTS].some(denied => host === denied || host.endsWith(`.${denied}`));
}

module.exports = { PROFILE_CAPTURE_DENIED_HOSTS, isProfileCaptureDeniedHost };
