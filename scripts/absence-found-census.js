#!/usr/bin/env node
'use strict';

// This is an explicitly versioned model, not an interpreter for arbitrary classifiers.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const IMPLEMENTATIONS = {
  'lib/classifier.js': ['351e53ae722e60a840877bea28fad481b899eb3a19d253d796c55563d3e7d97b', 'ab415874e64eeba230b78160f2560512a2dbaeb152fa9974aa965b50cf01e65c'],
  'lib/probe-engine.js': ['c95f2499c88d36c338e9b20ae305d1d5edf127dd48ed12cc0dab5ae870d7b0eb', 'a1d8d7572a5b9d6d94c0a046ac753db04bbb6eb48ac8e71257da9744e59c190f'],
  'source-request-adapter.js': ['8990cf234258960b4a87e1ff177ed11caa6e2c85b4b3692aac724ffb0b622f4c'],
  'lib/source-counts.js': ['398498749063be1bc7202c9593648f0b42309a484932c26aebc2d7c0394d6b2d'],
  'lib/control-probe.js': ['774dbe5ab255bc051433dbc0709dbaee6881383f1e90942ba825584f0e602ab9', '8cedbdbc6652a078bf013c6211fefa76ca285ab65218d1886ee53e6c66f2c849'],
  'lib/engine-catalog.js': ['bba88fbdc0323655d1b1b19bc6f8e97540b768db26d9467c22e79a20539cf271'],
  'lib/scan-waves.js': ['77470e68d8bf2edf7ca17fe7cd245cf8912fe4d3493453c6f380e0c02757a3ed'],
  'lib/config.js': ['38f37e3f4f9c64697d2c0298cb02fa1d7ce0c477caf0cba698ca6791546c8cfa', 'c2c5bfb0225d2c4ccdffd10a5b2cf6fde86f749817feb6294430cceaac15b6f3'],
  'lib/evidence-envelope.js': ['4f942fedc30c4a03326f883c56644c6c18eb383756720d93fcfdc54b1ce5f64f', 'fc9c1c2327472506840137d3b3873bb9c31978bfabd30b037f5bbd19516efa7a'],
};
const CATEGORIES = ['positive-evidence', 'absence-Found', 'mixed/conditional', 'cannot-decide', 'unclassified'];
const TIERS = ['generic absence', 'shell-prone absence', 'specific-marker absence'];
const GENERIC_ERRORS = new Set(['not found', '404', 'page not found', 'user not found', 'profile not found', 'this page does not exist', "the page you were looking for doesn't exist"]);
const CONTROL_REASONS = new Set(['site_expected_status', 'site_status_code_200', 'skip_body_check_enabled', 'adapter_head_expected_status', 'body_guard_username_match', 'site_auth_redirect_found', 'site_redirect_found']);
const EVIDENCE_HASHES = {
  'docs/briefs/move-probe-nightly-to-github-actions/probe-nightly-2026-12-06-run.json': '2a45f6b89e6b892e2ddf966a9b0b6f5494aa52b7a4adf4705162968999e559aa',
  'docs/core-318/manual.csv': '6620506176dda84c03ad5ab31c25aa56f5ffeab7ff2b9300978b24b2953ce6ed',
};
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const unique = values => [...new Set(values)];

function markerType(value, name) {
  if (!value) return 'none';
  const marker = value.trim().toLowerCase();
  if (GENERIC_ERRORS.has(marker) || marker === '{}' ||
      /^(?:\{?\s*)?"?(?:error|errors|status|code|message|success|type)"?\s*:/i.test(marker)) return 'generic';
  const brand = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const compact = marker.replace(/[^a-z0-9]/g, '');
  return brand.length >= 4 && compact.includes(brand) ? 'specific' : 'generic';
}

function shape(site) {
  return site.apiUrl || site.checkUrl || site.url || null;
}

function basePath(site) {
  const adapter = site.requestAdapter;
  const json = adapter?.response?.json;
  const positive = Boolean(site.positiveMsg || site.positiveIdentityMarkers);
  const status = site.expectedStatus || 0;
  const head = adapter?.method === 'HEAD';
  const effective = head ? adapter.response?.expectedStatus : status || 200;
  const blocked = [401, 403, 404, 410, 429, 999].includes(effective) ||
    (effective >= 301 && effective <= 308) || effective === site.notFoundStatus;
  const base = { url: shape(site), checkMethod: site.checkMethod || null,
    expectedStatus: status || null, notFoundStatus: site.notFoundStatus ?? null,
    errorMsg: site.errorMsg || null, errorType: markerType(site.errorMsg, site.name),
    positiveMsg: site.positiveMsg || null, positiveIdentityMarkers: site.positiveIdentityMarkers || null,
    usernameInBody: Boolean(site.usernameInBody), skipBodyCheck: Boolean(site.skipBodyCheck),
    abstainOn200: Boolean(site.abstainOn200),
    effectiveStatus: effective,
    adapter: adapter ? { method: adapter.method, json: json || null, headExpectedStatus: head ? effective : null } : null,
    foundReasons: [], absenceReasons: [], signals: [], condition: '', category: '' };
  if (site.requiresAuth) {
    return { ...base, category: 'cannot-decide', condition: 'Runtime returns requires_authentication before request.' };
  }
  if (site.enginePolicy || site.engineId || site.engineProvenance) {
    return { ...base, category: 'unclassified', condition: 'Engine policy/provenance requires reviewed eligibility and decision model.' };
  }
  if (adapter && (!['GET', 'POST', 'HEAD'].includes(adapter.method) ||
      (head && !Number.isInteger(effective)) ||
      (head && json) ||
      (adapter.response && Object.keys(adapter.response).some(k => !['json', 'expectedStatus'].includes(k))) ||
      (json && Object.keys(json).some(k => !['positive', 'negative'].includes(k))))) {
    return { ...base, category: 'unclassified', condition: 'Unsupported adapter configuration.' };
  }
  if (blocked) {
    return { ...base, category: 'cannot-decide', condition: 'Expected status is intercepted by definitive status or redirect handling.' };
  }
  if (head) {
    return { ...base, category: 'absence-Found', foundReasons: ['adapter_head_expected_status'],
      absenceReasons: ['adapter_head_expected_status'], condition: 'HEAD expected status after status/WAF guards; no body required.' };
  }
  if (status && status !== 200 && json) {
    // JSON predicates are evaluated at any expected non-redirect status.
  } else if (status && status !== 200 && !json && !positive) {
    return { ...base, category: 'absence-Found', foundReasons: ['site_expected_status'],
      absenceReasons: ['site_expected_status'], condition: 'Complete expected-status response after guards; usernameInBody and 200-only abstention do not apply.' };
  }
  if (json) {
    return json.positive
      ? { ...base, category: 'positive-evidence', foundReasons: ['adapter_json_positive'], signals: ['JSON positive predicate'], condition: 'JSON predicate takes precedence over markers and status fallback.' }
      : { ...base, category: 'cannot-decide', condition: 'Negative-only JSON adapter: negative or inconclusive, never Found.' };
  }
  if (positive) {
    return { ...base, category: 'positive-evidence', foundReasons: [status ? 'site_expected_status' : 'site_positive_message'],
      signals: [site.positiveMsg ? 'positiveMsg' : null, site.positiveIdentityMarkers ? 'positiveIdentityMarkers' : null].filter(Boolean),
      condition: status ? 'Expected-status reason requires configured positive marker(s), despite its name; complete body.' : 'Positive marker(s) required; marker conflict abstains.' };
  }
  if (site.abstainOn200 && effective === 200) {
    return { ...base, category: 'cannot-decide', condition: '200 abstains after negative/generic patterns.' };
  }
  if (site.usernameInBody && effective === 200) {
    return { ...base, category: 'positive-evidence', foundReasons: [status ? 'site_expected_status' : 'username_present_in_body'],
      signals: ['username in body'], condition: 'Username must appear in 200 body; expected-status reason does not imply absence here.' };
  }
  if (status || site.checkMethod === 'status_code' || site.skipBodyCheck) {
    const reason = status ? 'site_expected_status' : site.checkMethod === 'status_code' ? 'site_status_code_200' : 'skip_body_check_enabled';
    return { ...base, category: 'absence-Found', foundReasons: [reason], absenceReasons: [reason],
      condition: 'Complete body; blocked/auth/rate, site negative and applicable generic 200 patterns take precedence.' };
  }
  return { ...base, category: 'positive-evidence', foundReasons: ['body_guard_username_match'],
    signals: ['generic username substring (not site-specific)'], condition: 'Generic body guard requires username substring; may match a reflected request, not necessarily identity.' };
}

function classifySite(site, evidenceRecords = []) {
  const variants = [{ label: 'without credential', ...basePath(site) }];
  if (site.credential) {
    const overrides = site.credential.overrides || {};
    const supported = ['apiUrl', 'checkUrl', 'checkMethod', 'expectedStatus', 'notFoundStatus', 'requestAdapter'];
    const variant = Object.keys(overrides).some(key => !supported.includes(key))
      ? { ...basePath(site), category: 'unclassified', condition: 'Unsupported credential override; review required.', foundReasons: [], absenceReasons: [] }
      : basePath({ ...site, ...overrides });
    variants.push({ label: `with ${site.credential.env}`, ...variant });
  }
  const redirect = [];
  if (!site.requiresAuth && site.authRedirectMeansFound) redirect.push('site_auth_redirect_found');
  if (!site.requiresAuth && site.redirectMeansFound) redirect.push('site_redirect_found');
  const kinds = unique(variants.map(v => v.category));
  let category = kinds.length === 1 ? kinds[0] : 'mixed/conditional';
  if (kinds.includes('unclassified')) category = 'unclassified';
  else if (redirect.length) category = 'mixed/conditional';
  const hasAbsence = category !== 'unclassified' && (variants.some(v => v.absenceReasons.length) || redirect.length > 0);
  const reasons = unique([...variants.flatMap(v => v.foundReasons), ...redirect]).sort(compare);
  const absenceReasons = unique([...variants.flatMap(v => v.absenceReasons), ...redirect]).sort(compare);
  const absentPaths = variants.filter(v => v.absenceReasons.length);
  const errorType = absentPaths.some(v => v.errorType === 'none' || v.adapter?.method === 'HEAD') || redirect.length ? 'none' :
    absentPaths.some(v => v.errorType === 'generic') ? 'generic' : 'specific';
  const shellEvidence = absentPaths.find(v => v.errorType === 'specific' &&
    /\b(spa|app.shell|soft.?404|single.page|shell)\b/i.test(site.caveat || ''));
  const tier = !hasAbsence ? null : errorType !== 'specific' || redirect.length ? TIERS[0] : shellEvidence ? TIERS[1] : TIERS[2];
  const eligibleReasons = reasons.filter(reason => CONTROL_REASONS.has(reason));
  const eligible = !site.engineId && !site.engineProvenance && !site.requiresAuth && !site.undetectable && !site.credential && eligibleReasons.length;
  const recorded = evidenceRecords.find(record => record.name === site.name);
  return { name: site.name, category, variants, redirectFoundReasons: redirect, foundReasons: reasons,
    absenceReasons, riskTier: tier, shellRisk: shellEvidence ? 'catalogue caveat indicates shell risk' : 'unknown',
    riskRationale: tier ? `${errorType} load-bearing negative marker; ${redirect.length ? 'redirect Found is body-independent; ' : ''}${shellEvidence ? `catalogue caveat: ${site.caveat}` : 'shell risk not established offline'}` : null,
    controlProbeEligibility: eligible ? `conditional on runtime gate, budget and no strong reason; eligible reasons: ${eligibleReasons.join(', ')}` : 'ineligible: source flags or no control-eligible Found reason',
    evidence: recorded || { state: 'unmeasured', detail: 'No dated per-source control denominator established as of this head.' },
    _rank: [TIERS.indexOf(tier), recorded?.alert ? 0 : recorded ? 2 : 1, ['none', 'generic', 'specific'].indexOf(errorType),
      absentPaths.some(v => v.adapter?.method === 'HEAD' || v.skipBodyCheck || v.checkMethod === 'status_code') || redirect.length ? 0 : 1,
      absentPaths.some(v => v.effectiveStatus === 200) ? 0 : 1,
      absentPaths.some(v => v.positiveMsg || v.positiveIdentityMarkers) ? 1 : 0] };
}

function census(sites, evidenceRecords = []) {
  if (!Array.isArray(sites) || sites.some(s => !s || typeof s.name !== 'string')) throw new Error('Invalid catalogue.');
  if (new Set(sites.map(s => s.name)).size !== sites.length) throw new Error('Duplicate source names.');
  if (sites.some(s => !s.defunct && s.engineProvenance)) throw new Error('Active engine provenance requires as-of eligibility review; refusing an incorrect denominator.');
  const active = sites.filter(s => !s.defunct);
  const automatic = active.filter(s => !s.undetectable);
  const rows = automatic.map(site => classifySite(site, evidenceRecords)).sort((a, b) => compare(a.name, b.name));
  const ranked = rows.filter(r => r.riskTier).sort((a, b) => {
    for (let i = 0; i < a._rank.length; i++) if (a._rank[i] !== b._rank[i]) return a._rank[i] - b._rank[i];
    return compare(a.name, b.name);
  });
  ranked.forEach((row, i) => { row.riskRank = i + 1; });
  rows.forEach(row => delete row._rank);
  return { denominators: { catalogued: sites.length, active: active.length, automatic: automatic.length, manualOnly: active.length - automatic.length },
    counts: Object.fromEntries(CATEGORIES.map(c => [c, rows.filter(r => r.category === c).length])), rows };
}

function escapeMarkdown(value) {
  return value.replace(/\r\n|[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[`*_[\]{}]/g, '\\$&');
}

function report(data, meta) {
  const { denominators: d, counts, rows } = data;
  const pct = (n, denominator) => denominator ? `${n} / ${denominator} (${(100 * n / denominator).toFixed(2)}%)` : `${n} / 0 (not applicable)`;
  const absence = rows.filter(r => r.category === 'absence-Found');
  const mixed = rows.filter(r => r.category === 'mixed/conditional');
  const lines = [`# Absence-Found census — ${meta.head}`, '', `As of commit time: ${meta.time}. Scope: free automatic sources in sites.json; catalogue decision paths, not live verification.`, '',
    `Rerun: \`node scripts/absence-found-census.js --ref ${meta.head} --out docs/absence-found/${meta.head}\``,
    `Promotion rerun: \`node scripts/absence-found-census.js --ref <promotion-head> --out docs/absence-found/<promotion-head>\``, '',
    'Git subprocesses set GIT_NO_LAZY_FETCH=1; missing commits, trees or blobs fail locally instead of being fetched. A shallow or partial checkout must have all required objects populated before the offline run. Use a Git version that honors GIT_NO_LAZY_FETCH (verified with Git 2.56.1); older versions may ignore it and must not be used for an offline run. This versioned model checks decision and eligibility code hashes and fails closed on unreviewed drift; a changed implementation requires review and a model/allowlist update before a promotion rerun.', '',
    'No requests to source sites; no classifier, catalogue, verdict or gate changes. This is path exposure, not a false-Found rate.', '',
    '## Inputs', '', ...Object.entries(meta.hashes).map(([f, hash]) => `- \`${f}\` SHA-256: \`${hash}\``),
    `- classifier version: \`${meta.version}\``, '',
    '## Denominators', '', `- Catalogued: ${d.catalogued}; active: ${d.active} / ${d.catalogued}; automatic: ${d.automatic} / ${d.active}; manual-only: ${d.manualOnly} / ${d.active}.`,
    '- Active is !defunct; automatic is active && !undetectable; manual-only is active && undetectable. Active promoted engine entries require an explicit as-of eligibility review and cause the tool to fail closed. External engine catalogue and paid/elite sources are not included. Engine-labelled catalogue entries are not silently assumed equivalent.',
    '- `tools/run-guarded-census.js` hard-pins 380 sources for an older guarded campaign; it does not derive this report’s head-specific free-source catalogue count and is not evidence that these totals are wrong. The 272-source figure below belongs to a different dated historical nightly.', '',
    ...CATEGORIES.map(c => `- ${c}: ${pct(counts[c], d.automatic)} automatic`), '',
    '## Absence-Found risk tiers', '', ...TIERS.map(t => {
      const n = absence.filter(r => r.riskTier === t).length;
      return `- ${t}: ${pct(n, absence.length)} absence-Found; ${pct(n, d.automatic)} automatic`;
    }), '', '## Absence-Found reason codes', '',
    ...unique(absence.flatMap(r => r.absenceReasons)).sort(compare).map(reason => `- ${reason}: ${pct(absence.filter(r => r.absenceReasons.includes(reason)).length, d.automatic)} automatic`),
    '', `Measured: ${pct(absence.filter(r => r.evidence.state === 'measured').length, absence.length)} absence-Found; unmeasured: ${pct(absence.filter(r => r.evidence.state === 'unmeasured').length, absence.length)} absence-Found. Eligibility is not measurement.`, '',
    `Mixed/conditional: ${mixed.length} / ${d.automatic} automatic. Risk ranking covers both absence-Found and mixed sources with an absence or redirect path.`, '',
    '## Ranking and interpretation', '',
    'Order: generic, evidenced shell-prone, specific-marker; then recorded alert before unmeasured before measured-clean, no/generic/specific load-bearing negative marker, nominal status-code/skip-body flags or HEAD/redirect before the remaining paths, effective 200, no positive marker, then source name (UTF-16 code-unit order). Conservatively, a marker counts as specific only when it contains the normalized source name (at least four letters/digits); generic error/status/code/message/success/type JSON shapes, empty objects, and all other markers of unknown specificity are ranked generic. This is a risk heuristic, not a claim that the marker is ineffective. Status-code and skip-body still inspect site and generic negative patterns on a complete body; only HEAD and redirect bypass body checks. Shell risk is unknown unless a catalogue caveat explicitly indicates shell/SPA/soft-404 behavior; synthetic fixtures alone are not site evidence. Redirect Found is ranked generic because no body marker is required.',
    'Expected-status can emit site_expected_status even when positive marker or username is mandatory. A JSON negative-only adapter cannot Found. HEAD has no body guard; generic username substring is affirmative but can be reflected and is not site-specific identity evidence. Incomplete bodies abstain on absence paths except HEAD/redirect status paths; blocked/auth/rate, negative, generic patterns and redirect-integrity checks can preempt Found. Redirect exceptions are conditional, not proof of identity. Credential overrides are separate variants, without inspecting environment secrets. Control eligibility also depends on actual result reasons and runtime budget.', '',
    `Existing offline evidence: \`docs/briefs/move-probe-nightly-to-github-actions/probe-nightly-2026-12-06-run.json\` records a failed nightly, snapshot 2026-11-30, 272 automatic sources, and a critical Alura false-Found alert on 3 listed negative controls (2 generated, 1 unreviewed). \`docs/core-318/manual.csv\` notes Spotify 6/6 synthetic false-Found over three passes and Polarsteps/skeb shell ambiguity; those observations are undated. As-of catalogue eligibility: ${meta.evidenceEligibility || 'not supplied'}. This historical evidence does not establish a head-specific control denominator for other sources. Codecademy-shaped synthetic classifier fixture is not evidence that the actual site serves a shell.`, '',
    '## Ranked absence and mixed paths', '',
    '| Rank | Source | Category | Tier | Found reasons |', '|---:|---|---|---|---|',
    ...rows.filter(r => r.riskTier).sort((a, b) => a.riskRank - b.riskRank).map(r => `| ${r.riskRank} | ${escapeMarkdown(r.name)} | ${r.category} | ${r.riskTier} | ${r.foundReasons.join(', ')} |`),
    '', `All mixed/conditional sources (including any without absence paths): ${mixed.map(r => escapeMarkdown(r.name)).join(', ') || 'none'}.`,
    '', `Unclassified: ${rows.filter(r => r.category === 'unclassified').map(r => escapeMarkdown(r.name)).join(', ') || 'none'}.`,
    '', 'The accompanying JSON enumerates every automatic source once, all variants, templates, markers, reason codes, conditions, eligibility, evidence and risk rationale.'];
  return lines.join('\n') + '\n';
}

function runGit(args, execute = execFileSync) {
  return execute('git', args, { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
}
function git(...args) {
  return runGit(args);
}
function validateImplementation(file, hash) {
  if (!IMPLEMENTATIONS[file]?.includes(hash)) throw new Error(`Unsupported decision/eligibility code drift in ${file}: ${hash}; review model before rerunning.`);
}
function parseEvidence(buffer, asOf) {
  const snapshot = JSON.parse(buffer);
  const text = snapshot.canary;
  const date = text.match(/"asOf":"([^"]+)"/)?.[1];
  if (!date || !snapshot.createdAt || !Number.isFinite(Date.parse(date)) ||
      !Number.isFinite(Date.parse(snapshot.createdAt))) throw new Error('Unsupported nightly evidence format.');
  if (Date.parse(snapshot.createdAt) > Date.parse(asOf) || Date.parse(date) > Date.parse(asOf)) return [];
  const records = [];
  for (const line of text.split('\n')) {
    const alert = line.match(/^- \[critical\] ([^:]+): False "found" or profile leak on a negative control: (.+)$/);
    if (!alert) continue;
    const controls = alert[2].split('; ');
    if (controls.some(control => !/\((?:generated_synthetic|candidate_unreviewed), [^)]+\)$/.test(control))) {
      throw new Error('Unsupported nightly alert controls; review evidence.');
    }
    records.push({ name: alert[1], state: 'measured', date, denominator: controls.length,
      alert: 'critical false-Found or profile leak on negative controls',
      detail: `Historical failed nightly; ${controls.length} listed negative controls. Not an error-rate estimate.`,
      source: 'docs/briefs/move-probe-nightly-to-github-actions/probe-nightly-2026-12-06-run.json' });
  }
  return records;
}
function main(args) {
  if (args.length !== 4 || args[0] !== '--ref' || args[2] !== '--out') throw new Error('Usage: node scripts/absence-found-census.js --ref <commit> --out <output-prefix>');
  const ref = args[1];
  if (!/^[a-zA-Z0-9._/-]+$/.test(ref) || ref.startsWith('-')) throw new Error('Invalid ref.');
  const head = git('rev-parse', '--verify', `${ref}^{commit}`).toString().trim();
  const time = git('show', '-s', '--format=%cI', head).toString().trim();
  const read = file => git('show', `${head}:${file}`);
  const hashes = {};
  const catalogue = read('sites.json');
  hashes['sites.json'] = sha(catalogue);
  let nightly;
  for (const [file, expected] of Object.entries(EVIDENCE_HASHES)) {
    const bytes = read(file);
    hashes[file] = sha(bytes);
    if (hashes[file] !== expected) throw new Error(`Evidence changed in ${file}; review evidence and ranking before rerunning.`);
    if (file.endsWith('probe-nightly-2026-12-06-run.json')) nightly = bytes;
  }
  hashes['test/classifier.test.js'] = sha(read('test/classifier.test.js'));
  for (const file of Object.keys(IMPLEMENTATIONS)) {
    hashes[file] = sha(read(file));
    validateImplementation(file, hashes[file]);
  }
  const envelope = read('lib/evidence-envelope.js').toString();
  const version = envelope.match(/const CLASSIFIER_VERSION = '([^']+)'/)?.[1];
  if (!version) throw new Error('Classifier version missing.');
  const sites = JSON.parse(catalogue);
  const data = census(sites, parseEvidence(nightly, time));
  const evidenceEligibility = ['Alura', 'Spotify', 'Polarsteps', 'skeb'].map(name => {
    const site = sites.find(item => item.name === name);
    return `${name}: ${!site ? 'not catalogued' : site.defunct ? 'defunct' : site.undetectable ? 'manual-only' : 'automatic'}`;
  }).join('; ');
  const meta = { head, time, hashes, version, evidenceEligibility };
  const prefix = args[3];
  fs.mkdirSync(path.dirname(prefix), { recursive: true });
  fs.writeFileSync(`${prefix}.json`, JSON.stringify({ ...meta, ...data }, null, 2) + '\n');
  fs.writeFileSync(`${prefix}.txt`, report(data, meta));
  console.log(JSON.stringify({ head, ...data.denominators, counts: data.counts }));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { census, classifySite, report, main, validateImplementation, parseEvidence, runGit };
