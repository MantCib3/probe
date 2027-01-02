'use strict';

// Offline candidate validation only; the anonymous email mapping remains not wired.
function classifyGitlabEmail(email, response) {
  if (response?.status === 'blocked') {
    return { status: 'blocked', data: {}, reason: 'GitLab denied or rate-limited the public lookup.' };
  }
  const users = response?.data;
  if (response?.status !== 'ok' || !Array.isArray(users) || users.length !== 1) {
    return { status: 'unknown', data: {},
      reason: 'No single public GitLab profile was verified; private emails and unavailable lookup data are possible.' };
  }
  const user = users[0];
  const username = user?.username;
  if (typeof email !== 'string' || typeof user?.public_email !== 'string'
    || !user.public_email || user.public_email.toLowerCase() !== email.toLowerCase()
    || typeof username !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{1,254}$/.test(username)
    || username.includes('..') || username.endsWith('.') || /\.(git|atom)$/i.test(username)) {
    return { status: 'unknown', data: {},
      reason: 'An exact public email and valid GitLab username were not verified; an account may still exist.' };
  }
  return { status: 'found', data: { profiles: [{ username, url: `https://gitlab.com/${username}` }] },
    reason: 'The returned public profile email matched; this is not account-registration verification.' };
}

module.exports = { classifyGitlabEmail };
