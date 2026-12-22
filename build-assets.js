const fs = require('fs/promises');
const path = require('path');
const { minify } = require('terser');
const CleanCSS = require('clean-css');

const root = __dirname;
const ASSETS = [
  { inputs: ['client/util.js', 'script.js'], output: 'script.min.js', type: 'js' },
  { input: 'roadmap.js', output: 'roadmap.min.js', type: 'js' },
  { input: 'recover.js', output: 'recover.min.js', type: 'js' },
  { input: 'styles.css', output: 'styles.min.css', type: 'css' },
  { input: 'editorial.css', output: 'editorial.min.css', type: 'css' },
];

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
  await Promise.all(ASSETS.map(async asset => {
    const minified = await buildAsset(asset);
    const { output } = asset;
    await fs.writeFile(path.join(root, output), minified);
  }));
}

module.exports = { ASSETS, minifyJavaScript, minifyCss, buildAsset, build };

if (require.main === module) {
  build().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}