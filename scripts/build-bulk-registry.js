'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BATTERY_SCRIPT_SHA256, BATTERY_SPEC_SHA256, loadEngineCatalog, validateBulkAdmission, validateRegistry,
} = require('../lib/engine-catalog');

const root = path.resolve(__dirname, '..');
const resultsHash = '55aec9759a08fdef9d8510021afd0b630431758aecdbc12ff35a1643d7195097';
const manifestHash = '159a6311a080fc6509ece54645398a3135295deb47fbc9b9651e54bac478a919';
const specHash = '03d17fb4b0675a3b98ba51c67b575ff67ffae1682c3d8be26441bc4ba4fb4a54';
const scriptHash = '8c43787f3c65c185565ff312f6531217df24d67743595d3c42ce4643a71697e5';

function readVerified(file, expected) {
  const contents = fs.readFileSync(file);
  if (crypto.createHash('sha256').update(contents).digest('hex') !== expected) {
    throw new Error('Bulk evidence hash does not match the pinned source');
  }
  return JSON.parse(contents.toString('utf8'));
}

function build(resultsPath, manifestPath, outputPath) {
  if (BATTERY_SPEC_SHA256 !== specHash || BATTERY_SCRIPT_SHA256 !== scriptHash) {
    throw new Error('Battery hashes changed; C evidence requires revalidation');
  }
  const results = readVerified(resultsPath, resultsHash);
  const manifest = readVerified(manifestPath, manifestHash);
  if (results.batch !== 'phase4-bulk-discourse' || manifest.batch !== results.batch ||
      results.manifestSha256 !== manifestHash || !Array.isArray(results.results) ||
      !Array.isArray(manifest.instances)) throw new Error('Invalid bulk evidence format');
  const byId = new Map(manifest.instances.map(instance => [instance.id, instance]));
  if (byId.size !== manifest.instances.length) throw new Error('Duplicate manifest instance id');
  const staticSites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  const staticHosts = new Set(staticSites.filter(site => site.urlMain)
    .map(site => new URL(site.urlMain).hostname.toLowerCase()));
  const passes = results.results.filter(result => result.status === 'pass');
  if (passes.length !== 2662 || new Set(passes.map(result => result.instanceId)).size !== passes.length) {
    throw new Error('Unexpected bulk pass count or duplicate pass id');
  }
  let excluded = 0;
  const instances = [];
  for (const result of passes) {
    const source = byId.get(result.instanceId);
    if (!source) throw new Error('Bulk pass has no manifest instance');
    const url = new URL(source.baseUrl);
    if (url.pathname !== '/' || url.search || url.hash) throw new Error('Bulk base URL is not an origin');
    if (source.alreadyCatalogued === true || staticHosts.has(url.hostname.toLowerCase())) {
      excluded++;
      continue;
    }
    instances.push({
      id: source.id, engineId: 'discourse-json', baseUrl: source.baseUrl,
      state: 'admitted', approved: true, automatic: true, egressPath: 'free',
      admission: {
        admissionKind: 'bulk', status: 'passed', batch: manifest.batch,
        bulkResultsSha256: resultsHash, manifestSha256: manifestHash,
        passedAt: result.checkedAt, lastLightPassedAt: result.checkedAt,
        reason: result.reason, engine: source.engine,
      },
    });
  }
  if (excluded !== 3 || instances.length !== 2659) throw new Error('Unexpected bulk exclusion or registry count');
  instances.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const templateDoc = JSON.parse(fs.readFileSync(path.join(root, 'engine-templates.json'), 'utf8'));
  validateRegistry(templateDoc.templates, instances);
  if (instances.some(instance => !validateBulkAdmission(instance, templateDoc.templates[instance.engineId]))) {
    throw new Error('Built instance failed bulk admission validation');
  }
  const doc = `${JSON.stringify({ schemaVersion: 1, instances }, null, 2)}\n`;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-registry-'));
  try {
    fs.copyFileSync(path.join(root, 'engine-templates.json'), path.join(scratch, 'engine-templates.json'));
    fs.writeFileSync(path.join(scratch, 'engine-sites.json'), doc);
    if (loadEngineCatalog(scratch).instances.length !== 2659) throw new Error('Built catalog failed verification');
    fs.writeFileSync(outputPath, doc);
  } finally {
    for (const filename of ['engine-sites.json', 'engine-templates.json']) {
      const file = path.join(scratch, filename);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(scratch);
  }
  console.log('Verified 2,659 instances: no duplicate ids or hosts; all pass bulk admission and catalog validation.');
}

if (require.main === module) {
  if (process.argv.length !== 5) {
    console.error('Usage: node scripts/build-bulk-registry.js RESULTS MANIFEST OUTPUT');
    process.exitCode = 1;
  } else {
    try { build(process.argv[2], process.argv[3], process.argv[4]); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}

module.exports = { build };
