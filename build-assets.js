const fs = require('fs/promises');
const path = require('path');
const { minify } = require('terser');
const CleanCSS = require('clean-css');
const { FIELD_REGISTRY } = require('./lib/enrichment');

const root = __dirname;
const ASSETS = [
  { inputs: ['node_modules/libphonenumber-js/bundle/libphonenumber-max.js', 'client/util.js', 'client/profile-fields.js', 'client/profile-model.js', 'client/evidence-grade.js', 'lib/capture-honesty.js', 'lib/trace-presentation.js', 'client/analyst-core.js', 'client/recursive-expansion.js', 'client/recursive-expansion-ui.js', 'script.js'], output: 'script.min.js', type: 'js' },
  { input: 'roadmap.js', output: 'roadmap.min.js', type: 'js' },
  { input: 'recover.js', output: 'recover.min.js', type: 'js' },
  { input: 'styles.css', output: 'styles.min.css', type: 'css' },
  { input: 'editorial.css', output: 'editorial.min.css', type: 'css' },
];

function profileFieldsSource(registry = FIELD_REGISTRY) {
  return `// Generated from lib/enrichment.js FIELD_REGISTRY; run npm run build:assets to refresh.\n` +
    `const PROFILE_FIELDS = Object.freeze(${JSON.stringify(registry, null, 2)});\n` +
    `const PROFILE_FIELD_NAMES = Object.freeze(Object.keys(PROFILE_FIELDS));\n`;
}

async function minifyJavaScript(source, input) {
  const result = await minify(source, {
    compress: true,
    mangle: true,
    format: { comments: false },
  });
  if (!result.code) throw new Error(`No output generated for ${input}`);
  return `${result.code}\n`;
}

function minifyCss(source, input) {
  const result = new CleanCSS({ level: 2 }).minify(source);
  if (result.errors.length) throw new Error(`${input}: ${result.errors.join('; ')}`);
  return `${result.styles}\n`;
}

async function buildAsset({ input, inputs, type }, directory = root) {
  const files = inputs || [input];
  const sources = await Promise.all(files.map(file => fs.readFile(path.join(directory, file), 'utf8')));
  const source = sources.join(type === 'js' ? '\n;\n' : '\n');
  return (type === 'js' ? minifyJavaScript : minifyCss)(source, files.join(', '));
}

async function build() {
  await fs.writeFile(path.join(root, 'client/profile-fields.js'), profileFieldsSource());
  await Promise.all(ASSETS.map(async asset => {
    const minified = await buildAsset(asset);
    const { output } = asset;
    await fs.writeFile(path.join(root, output), minified);
  }));
}

module.exports = { ASSETS, profileFieldsSource, minifyJavaScript, minifyCss, buildAsset, build };

if (require.main === module) {
  build().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}