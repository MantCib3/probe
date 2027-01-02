'use strict';

const services = [
  'LinkedIn', 'X', 'TikTok', 'Pinterest', 'Tumblr', 'Quora', 'OK.ru',
  'GitHub', 'GitLab', 'Replit', 'Codecademy', 'Google', 'Microsoft',
  'Microsoft Teams', 'Dropbox', 'Adobe', 'Firefox', 'Proton Mail', 'Zoho',
  'Spotify', 'Plex', 'Pandora', 'VSCO', 'Flickr', 'Gravatar', 'Amazon',
  'Walmart', 'DoorDash', 'Etsy', 'Patreon', 'Quizlet', 'Duolingo', 'WordPress',
];

const inaccessibleDocs = 'documentation/terms unverified — vendor docs inaccessible, no official mirror found';

const candidates = {
  LinkedIn: { reason: inaccessibleDocs },
  X: {
    reason: 'The official user lookup example uses usernames and requires application or user authentication; an anonymous email mapping remains unverified.',
  },
  TikTok: {
    reason: 'The official research user-info client takes a username and requires client credentials; an anonymous email mapping remains unverified.',
  },
  Pinterest: {
    reason: 'The documented user-account API returns the authorized account and requires credentials; an anonymous email mapping remains unverified.',
  },
  Quora: { reason: inaccessibleDocs },
  'OK.ru': {
    reason: 'The inspected official SDK uses application initialization and authorization; a permitted anonymous email-to-profile method and terms remain unverified.',
  },
  Replit: {
    reason: 'The inspected extension API looks up users by ID or username; an anonymous email mapping and applicable terms remain unverified.',
  },
  Codecademy: { reason: inaccessibleDocs },
  Adobe: {
    reason: 'The inspected official site retrieves the current IMS profile; a permitted anonymous email-to-profile method and terms remain unverified.',
  },
  'Proton Mail': {
    reason: 'The inspected official client defines an email-availability request, but its response, permission, and silence are unverified; it is not a reviewed profile mapping.',
  },
  Zoho: {
    reason: 'The official CRM email-search example initializes OAuth credentials and searches CRM records; it is not an anonymous public profile lookup.',
  },
  Plex: { reason: inaccessibleDocs },
  Pandora: { reason: inaccessibleDocs },
  VSCO: { reason: inaccessibleDocs },
  Amazon: { reason: inaccessibleDocs },
  Walmart: { reason: inaccessibleDocs },
  DoorDash: { reason: inaccessibleDocs },
  Duolingo: { reason: inaccessibleDocs },
  Tumblr: {
    reason: 'The documented email-based follow requires OAuth and follows a blog; it is not a silent public lookup.',
  },
  Google: {
    reason: 'The documented People API searches authenticated contacts or a permitted domain directory, not an anonymous public email directory.',
  },
  Microsoft: {
    reason: 'Microsoft Graph user listing requires authentication and directory permissions; an anonymous email-to-profile mapping remains unverified.',
  },
  'Microsoft Teams': {
    reason: 'Microsoft Graph user listing requires authentication and directory permissions; a separate anonymous Teams email-to-profile mapping remains unverified.',
  },
  Dropbox: {
    reason: 'The documented account-info API requires an account ID and sharing.read scope; an anonymous email-to-profile mapping remains unverified.',
  },
  Firefox: {
    reason: 'Mozilla documents profile access with OAuth or session authentication; the rate-limited account-status endpoint is not a reviewed public profile mapping.',
  },
  Spotify: {
    reason: 'The inspected Spotify API specification addresses profiles by user ID; an anonymous email-to-profile mapping and current terms remain unverified.',
  },
  Flickr: {
    reason: 'Flickr documents findByEmail, but its official SDK requires an API key; current endpoint availability and terms remain unverified without credentials.',
  },
  Etsy: {
    reason: 'Etsy Open API v3 requires an active application and API key; a credential-free email-to-profile mapping remains unverified.',
  },
  GitHub: {
    status: 'public_association',
    methodClass: 'public API',
    candidateMethod: 'Existing public user search followed by exact public-profile email comparison',
    evidence: ['username', 'profile URL'],
    reason: 'A public profile can list this email; private emails and search omissions prevent a registration-negative verdict.',
    canary: 'Use an operator-owned mailbox with public email set and an unused control. Establish a no-request baseline; run bounded GET /search/users and GET /users/{login} lookups, observe delayed mail, and repeat. Record counts and verdicts only, never addresses. Mailbox canary unperformed.',
    fixtureState: 'public association tested; registration unverified',
  },
  GitLab: {
    methodClass: 'public API',
    candidateMethod: 'GET /api/v4/users?public_email= (not yet enabled)',
    reason: 'The inspected GitLab server requires a username for anonymous user-list requests; public_email alone is forbidden. GitLab.com behavior and applicable terms have not been verified.',
    canary: 'First establish a permitted public email-to-profile method, without tokens. If one is available, use operator-owned known-positive and unused mailboxes with a no-request baseline and delayed-mail observation. Do not try authenticated /user, recovery, or login routes.',
    fixtureState: 'offline public-association candidate tested; anonymous mapping and registration unverified',
  },
  WordPress: {
    methodClass: 'hash lookup',
    candidateMethod: 'Existing browser-local Gravatar hash lane, not a WordPress account check',
    reason: 'A Gravatar profile is not WordPress registration. WordPress core guest user search excludes email; a separate WordPress.com email mapping and terms remain unverified.',
    canary: 'Reuse the Gravatar hash-only canary on operator-owned registered and unused mailboxes. A WordPress-specific public signal and independent paired controls are still required; a shared avatar does not satisfy them. Never send raw email to a new WordPress endpoint.',
  },
  Patreon: {
    reason: 'Patreon API access is OAuth identity or campaign scoped; no reviewed public email-to-profile search is wired.',
    canary: 'Select and review a permitted public email-to-profile method before any mailbox check. Until then, make no requests. If available, use operator-owned paired mailboxes, a no-request baseline and delayed-mail observation; never submit membership, signup, recovery or login forms.',
  },
  Quizlet: {
    reason: inaccessibleDocs,
    canary: 'Select and review a permitted public email-to-profile method before any mailbox check. Until then, make no requests. If available, use operator-owned paired mailboxes, a no-request baseline and delayed-mail observation; never submit signup, recovery or login forms.',
  },
  Gravatar: {
    status: 'public_association',
    methodClass: 'hash lookup',
    candidateMethod: 'Separate existing browser-local SHA-256 profile and avatar lane',
    evidence: ['display name', 'avatar', 'location', 'profile URL'],
    reason: 'The existing browser-hash lane can return a public profile or avatar; this does not prove registration on another service.',
    canary: 'Use an operator-owned mailbox with public profile set and an unused control. Establish a no-request baseline; run bounded hash-only profile/avatar lookups, observe delayed mail, and repeat. Record counts and verdicts only, never addresses or hashes. Mailbox canary unperformed.',
  },
};

const registry = Object.freeze(services.map(service => Object.freeze({
  service,
  methodClass: 'not selected',
  noise: 'unverified',
  validation: 'not verified',
  status: 'not_wired',
  reason: 'Documentation and terms have not been reviewed.',
  candidateMethod: 'No permitted method selected',
  fixtureState: 'not tested',
  canaryState: 'untested',
  canary: 'Select a permitted silent method first; then use operator-owned known-positive and unused mailboxes, a no-request baseline and delayed-mail observation. No account forms or credentials.',
  ...candidates[service],
  evidence: Object.freeze(candidates[service]?.evidence || []),
})));

function registryCoverage(modules = registry) {
  return {
    registered: modules.length,
    associationEnabled: modules.filter(item => item.status === 'public_association').length,
    registrationVerified: modules.filter(item => item.status === 'registration_verified').length,
    notWired: modules.filter(item => item.status === 'not_wired').length,
  };
}

module.exports = { registry, registryCoverage };
