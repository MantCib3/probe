'use strict';

// Public email association is not a complete account-registration signal.
function githubEmailCandidates(response) {
  const search = response?.data;
  if (response?.status === 'blocked' || !search || !Array.isArray(search.items)
    || search.incomplete_results !== false || !Number.isSafeInteger(search.total_count)
    || search.total_count < 0) return [];
  return search.items.slice(0, 5).filter(item => typeof item?.login === 'string'
    && /^[A-Za-z0-9-]{1,39}$/.test(item.login));
}

function classifyGithubEmail(email, searchResponse, profileResponses) {
  if (searchResponse?.status === 'blocked') {
    return { status: 'blocked', data: {}, reason: 'GitHub search denied or rate-limited the lookup.' };
  }
  const search = searchResponse?.data;
  if (!search || !Array.isArray(search.items) || search.incomplete_results !== false
    || !Number.isSafeInteger(search.total_count) || search.total_count < 0) {
    return { status: 'unknown', data: {}, reason: 'GitHub search failed, was limited, or returned incomplete data.' };
  }
  const candidates = githubEmailCandidates(searchResponse);
  const matches = candidates.flatMap((candidate, index) => {
    const response = profileResponses[index];
    const profile = response?.data;
    if (response?.status !== 'ok' || typeof profile?.email !== 'string'
      || profile.email.toLowerCase() !== email || typeof profile.login !== 'string'
      || profile.login.toLowerCase() !== candidate.login.toLowerCase()
      || !/^[A-Za-z0-9-]{1,39}$/.test(profile.login)) return [];
    return [{ login: profile.login, url: `https://github.com/${profile.login}` }];
  });
  if (profileResponses.some(response => response?.status === 'blocked')) {
    return { status: 'blocked', data: matches.length ? { profiles: matches } : {},
      reason: 'GitHub denied or rate-limited profile verification; any matches shown are incomplete.',
      truncated: matches.length > 0 };
  }
  if (!matches.length) {
    return { status: 'unknown', data: {},
      reason: 'No exact public profile email was verified; search omissions and private emails are possible.' };
  }
  return { status: 'found', data: { profiles: matches },
    reason: 'Public profile email matched; this does not establish ownership of an account.',
    truncated: search.total_count > candidates.length
      || candidates.some((_, index) => !profileResponses[index]?.data) };
}

module.exports = { githubEmailCandidates, classifyGithubEmail };
