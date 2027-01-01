'use strict';

const services = [
  'LinkedIn', 'X', 'TikTok', 'Pinterest', 'Tumblr', 'Quora', 'OK.ru',
  'GitHub', 'GitLab', 'Replit', 'Codecademy', 'Google', 'Microsoft',
  'Microsoft Teams', 'Dropbox', 'Adobe', 'Firefox', 'Proton Mail', 'Zoho',
  'Spotify', 'Plex', 'Pandora', 'VSCO', 'Flickr', 'Gravatar', 'Amazon',
  'Walmart', 'DoorDash', 'Etsy', 'Patreon', 'Quizlet', 'Duolingo', 'WordPress',
];

const candidates = {
  GitHub: {
    methodClass: 'public API',
    candidateMethod: 'Existing public user search followed by exact public-profile email comparison',
    evidence: ['username', 'profile URL'],
    reason: 'Synthetic fixtures verify public email association only. Private emails and search omissions prevent a registration-negative verdict; live paired controls and silence canary are untested.',
    canary: 'Using operator-owned registered and unused mailboxes, review permitted GET /search/users and GET /users/{login} calls. Observe a no-request baseline, both bounded lookups, and delayed mail; record only counts and verdicts. Do not publish addresses. Any alert or ambiguous response holds the module.',
    fixtureState: 'public association tested; registration unverified',
  },
  GitLab: {
    methodClass: 'public API',
    candidateMethod: 'Public user-profile API, not a registration or recovery endpoint',
    reason: 'The existing adapter searches usernames. No reviewed unauthenticated email-to-user mapping is wired; a missing public email cannot prove no account.',
    canary: 'First establish a permitted public email-to-profile method, without tokens. If one is available, use operator-owned known-positive and unused mailboxes with a no-request baseline and delayed-mail observation. Do not try authenticated /user, recovery, or login routes.',
  },
  WordPress: {
    methodClass: 'hash lookup',
    candidateMethod: 'Existing browser-local Gravatar hash lane, not a WordPress account check',
    reason: 'A Gravatar profile or avatar is not evidence of WordPress registration. No separate silent WordPress email mapping is wired; use the existing browser-hash lane without duplicating it.',
    canary: 'Reuse the Gravatar hash-only canary on operator-owned registered and unused mailboxes. A WordPress-specific public signal and independent paired controls are still required; a shared avatar does not satisfy them. Never send raw email to a new WordPress endpoint.',
  },
  Patreon: {
    reason: 'The existing public profile adapter needs a username. No reviewed silent email-to-profile method is wired; do not infer an account from the email local part.',
    canary: 'Select and review a permitted public email-to-profile method before any mailbox check. Until then, make no requests. If available, use operator-owned paired mailboxes, a no-request baseline and delayed-mail observation; never submit membership, signup, recovery or login forms.',
  },
  Quizlet: {
    reason: 'The existing public profile adapter needs a username. No reviewed silent email-to-profile method is wired; a profile or a failed search is not a registration verdict.',
    canary: 'Select and review a permitted public email-to-profile method before any mailbox check. Until then, make no requests. If available, use operator-owned paired mailboxes, a no-request baseline and delayed-mail observation; never submit signup, recovery or login forms.',
  },
  Gravatar: {
    methodClass: 'hash lookup',
    candidateMethod: 'Separate existing browser-local SHA-256 profile and avatar lane',
    evidence: ['display name', 'avatar', 'location', 'profile URL'],
    reason: 'Already available in the separate browser-hash lane. No duplicate email adapter is wired, and a profile or avatar does not prove registration on other services.',
    canary: 'Use the existing hash-only lane with operator-owned public-profile and unused mailbox controls. Observe a no-request baseline, both bounded profile/avatar lookups and delayed mail. Record no addresses or hashes. Do not submit any account form.',
  },
};

const registry = Object.freeze(services.map(service => Object.freeze({
  service,
  methodClass: 'not selected',
  noise: 'unverified',
  validation: 'not verified',
  status: 'not_wired',
  reason: 'No silent method has been verified with a controlled mailbox and paired positive and unused controls.',
  candidateMethod: 'No permitted method selected',
  fixtureState: 'not tested',
  canaryState: 'untested',
  canary: 'Select a permitted silent method first; then use operator-owned known-positive and unused mailboxes, a no-request baseline and delayed-mail observation. No account forms or credentials.',
  ...candidates[service],
  evidence: Object.freeze(candidates[service]?.evidence || []),
})));

module.exports = { registry };
