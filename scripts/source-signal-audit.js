'use strict';

const fs = require('node:fs');
const path = require('node:path');

const signalFields = [
  'errorMsg', 'positiveMsg', 'positiveIdentityMarkers', 'usernameInBody', 'abstainOn200', 'requestAdapter', 'redirectIdentityMarker',
];

function hasValue(value) {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

function auditSources(sites) {
  const active = sites.filter(site => !site.defunct);
  const automatic = active.filter(site => !site.undetectable);
  const rows = [];
  const tiers = { 1: 0, 2: 0, 3: 0 };

  for (const site of automatic) {
    const signals = signalFields.filter(field => hasValue(site[field]));
    let tier;
    if (site.checkMethod === 'status_code' && signals.length === 0) {
      tier = site.notFoundStatus != null || site.apiUrl || site.checkUrl ? 2 : 1;
    } else if (site.checkMethod === 'message' && hasValue(site.errorMsg) &&
      !hasValue(site.positiveMsg) && !hasValue(site.positiveIdentityMarkers) && site.expectedStatus === 200) {
      tier = 3;
    } else {
      continue;
    }
    tiers[tier]++;
    rows.push({
      name: site.name,
      tier,
      checkMethod: site.checkMethod,
      expectedStatus: site.expectedStatus,
      notFoundStatus: site.notFoundStatus,
      signals,
      url: site.apiUrl || site.checkUrl || site.url,
    });
  }
  rows.sort((a, b) => a.tier - b.tier ||
    (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 :
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { active: active.length, automatic: automatic.length, manual: active.length - automatic.length, tiers, rows };
}

function markdownCell(value) {
  return String(value ?? '—').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function renderAudit(audit) {
  const lines = [
    '# Source signal audit',
    '',
    `Active: ${audit.active} | Automatic: ${audit.automatic} | Manual: ${audit.manual}`,
    `Tier 1: ${audit.tiers[1]} | Tier 2: ${audit.tiers[2]} | Tier 3: ${audit.tiers[3]}`,
    '',
    '| Name | Tier | Check method | Expected status | Not-found status | Signal fields present | URL template |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of audit.rows) {
    lines.push(`| ${[row.name, row.tier, row.checkMethod, row.expectedStatus, row.notFoundStatus,
      row.signals.join(', ') || '—', row.url].map(markdownCell).join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  try {
    let input;
    let output;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--out' && args[i + 1] && !args[i + 1].startsWith('--') && !output) {
        output = args[++i];
      } else if (!args[i].startsWith('-') && !input) {
        input = args[i];
      } else {
        throw new Error('Usage: node scripts/source-signal-audit.js [sites.json] [--out path]');
      }
    }
    const sites = JSON.parse(fs.readFileSync(input || path.join(__dirname, '..', 'sites.json'), 'utf8'));
    const markdown = renderAudit(auditSources(sites));
    if (output) fs.writeFileSync(output, markdown);
    else process.stdout.write(markdown);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { auditSources };
