'use strict';

const REPOSITORIES = ['probe', 'probe-lab'];
const COMPUTE_SKU = /^(?:actions_(?:linux|windows|macos)(?:_|$)|sandbox_(?:linux|memory)$)/;

function computeSummary(items, allowance) {
  if (!Array.isArray(items)) throw new Error('Invalid billing usage response');
  const rows = items.map(item => {
    if (typeof item.product !== 'string' || typeof item.sku !== 'string' ||
        !Number.isFinite(item.grossAmount) || !Number.isFinite(item.discountAmount) ||
        !Number.isFinite(item.netAmount)) throw new Error('Incomplete billing usage item');
    return { product: item.product, sku: item.sku, unitType: item.unitType,
      grossAmount: item.grossAmount, discountAmount: item.discountAmount, netAmount: item.netAmount };
  });
  const compute = rows.filter(item => COMPUTE_SKU.test(item.sku));
  const gross = compute.reduce((sum, item) => sum + item.grossAmount, 0);
  const unknown = rows.filter(item => /^(actions_|sandbox_)/.test(item.sku) &&
    !COMPUTE_SKU.test(item.sku) && !/(?:storage|snapshot)/.test(item.sku)).map(item => item.sku);
  return {
    items: rows,
    knownComputeGrossUsd: gross,
    unknownComputeSkus: [...new Set(unknown)],
    thresholdWarnings: allowance && !unknown.length
      ? [50, 80, 95].filter(level => gross >= allowance * level / 100) : [],
  };
}

async function collectLedger({ owner, token, allowance, now = new Date(), fetchImpl = fetch }) {
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner)) throw new Error('Invalid account name');
  if (!token) throw new Error('GITHUB_TOKEN is required');
  if (allowance !== undefined && (!Number.isFinite(allowance) || allowance <= 0)) {
    throw new Error('Included compute credit must be a positive number');
  }
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const first = `${year}-${String(month).padStart(2, '0')}-01`;
  const last = now.toISOString().slice(0, 10);
  async function get(apiPath) {
    const response = await fetchImpl(`https://api.github.com${apiPath}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'probe-actions-ledger' },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);
    return response.json();
  }
  async function pages(apiPath, key, boundedRuns = false) {
    const items = [];
    for (let page = 1; ; page++) {
      const separator = apiPath.includes('?') ? '&' : '?';
      const data = await get(`${apiPath}${separator}per_page=100&page=${page}`);
      if (!Array.isArray(data[key]) || !Number.isSafeInteger(data.total_count)) {
        throw new Error(`Invalid ${key} response`);
      }
      if (boundedRuns && data.total_count > 1000) throw new Error('Run search exceeds GitHub 1000-result limit');
      items.push(...data[key]);
      if (items.length >= data.total_count) return items;
      if (!data[key].length) throw new Error(`Incomplete ${key} pagination`);
    }
  }
  const billing = await get(`/users/${encodeURIComponent(owner)}/settings/billing/usage/summary?year=${year}&month=${month}`);
  const totals = [];
  for (const repo of REPOSITORIES) {
    const root = `/repos/${encodeURIComponent(owner)}/${repo}/actions`;
    const runs = await pages(`${root}/runs?created=${first}..${last}`, 'workflow_runs', true);
    const workflows = new Map();
    for (const run of runs) {
      if (!Number.isSafeInteger(run.id) || typeof run.name !== 'string') throw new Error('Invalid workflow run');
      const jobs = await pages(`${root}/runs/${run.id}/jobs?filter=all`, 'jobs');
      const entry = workflows.get(run.name) || { workflow: run.name, estimatedMinutes: 0, incompleteJobs: 0 };
      for (const job of jobs) {
        if (job.status !== 'completed' || !job.started_at || !job.completed_at) {
          entry.incompleteJobs++;
          continue;
        }
        const duration = Date.parse(job.completed_at) - Date.parse(job.started_at);
        if (!Number.isFinite(duration) || duration < 0) throw new Error('Invalid job timestamps');
        entry.estimatedMinutes += Math.ceil(duration / 60000);
      }
      workflows.set(run.name, entry);
    }
    totals.push({ repository: repo, workflows: [...workflows.values()] });
  }
  return {
    month: first.slice(0, 7),
    billing: computeSummary(billing.usageItems, allowance),
    repositoryWorkflowEstimates: totals,
    note: 'Account billing is authoritative; workflow minutes are estimates, include public/self-hosted jobs, omit runs created before this month, and are not a bill. Calendar month may differ from the billing cycle.',
  };
}

if (require.main === module) {
  const [owner, allowanceText] = process.argv.slice(2);
  const allowance = allowanceText === undefined ? undefined : Number(allowanceText);
  collectLedger({ owner, allowance, token: process.env.GITHUB_TOKEN }).then(result => {
    console.log(JSON.stringify(result, null, 2));
  }).catch(error => {
    console.error(`Actions ledger failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { collectLedger, computeSummary };
