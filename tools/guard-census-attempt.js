'use strict';

async function assertUnusedAttempts({ env = process.env, fetchImpl = fetch } = {}) {
  const attemptText = env.GITHUB_RUN_ATTEMPT;
  if (!attemptText) {
    if (env.GITHUB_ACTIONS === 'true') throw new Error('Missing workflow attempt identity.');
    return;
  }
  if (!/^[1-9]\d*$/.test(attemptText) || !Number.isSafeInteger(Number(attemptText))) {
    throw new Error('Invalid workflow attempt identity.');
  }
  const attempt = Number(attemptText);
  if (attempt === 1) return;
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, GH_TOKEN: token } = env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/^[1-9]\d*$/.test(runId || '') || !token) {
    throw new Error('Cannot verify earlier workflow attempts; census is held.');
  }
  for (let previous = 1; previous < attempt; previous++) {
    let seen = 0;
    let total;
    for (let page = 1; ; page++) {
      let payload;
      try {
        const response = await fetchImpl(
          `https://api.github.com/repos/${repo}/actions/runs/${runId}/attempts/${previous}/jobs?per_page=100&page=${page}`,
          { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28' }, redirect: 'error', signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error('HTTP failure');
        payload = await response.json();
      } catch (_) {
        throw new Error('Earlier attempt evidence is unavailable; census is held.');
      }
      if (!Number.isSafeInteger(payload?.total_count) || payload.total_count < 0 ||
          !Array.isArray(payload.jobs) || payload.jobs.length > 100 ||
          (total !== undefined && total !== payload.total_count)) {
        throw new Error('Invalid earlier attempt evidence; census is held.');
      }
      total = payload.total_count;
      for (const job of payload.jobs) {
        if (!job || job.run_id !== Number(runId) || job.run_attempt !== previous ||
            job.status !== 'completed' || job.conclusion !== 'skipped' ||
            !Array.isArray(job.steps) || job.steps.length !== 0) {
          throw new Error('An earlier attempt ran or may have run steps; never retry the census.');
        }
      }
      seen += payload.jobs.length;
      if (seen === total) break;
      if (!payload.jobs.length || seen > total) throw new Error('Incomplete earlier attempt evidence; census is held.');
    }
  }
}

module.exports = { assertUnusedAttempts };
