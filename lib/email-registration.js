'use strict';

const services = [
  'LinkedIn', 'X', 'TikTok', 'Pinterest', 'Tumblr', 'Quora', 'OK.ru',
  'GitHub', 'GitLab', 'Replit', 'Codecademy', 'Google', 'Microsoft',
  'Microsoft Teams', 'Dropbox', 'Adobe', 'Firefox', 'Proton Mail', 'Zoho',
  'Spotify', 'Plex', 'Pandora', 'VSCO', 'Flickr', 'Gravatar', 'Amazon',
  'Walmart', 'DoorDash', 'Etsy', 'Patreon', 'Quizlet', 'Duolingo', 'WordPress',
];

const registry = Object.freeze(services.map(service => Object.freeze({
  service,
  methodClass: 'not selected',
  noise: 'unverified',
  evidence: Object.freeze([]),
  validation: 'not verified',
  status: 'not_wired',
  reason: 'No silent method has been verified with a controlled mailbox and paired positive and unused controls.',
})));

module.exports = { registry };
