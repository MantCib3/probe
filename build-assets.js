const fs = require('fs/promises');
const path = require('path');
const { minify } = require('terser');
const CleanCSS = require('clean-css');

const root = __dirname;
const ASSETS = [
  { input: 'script.js', output: 'script.min.js', type: 'js' },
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

async function build() {
  await Promise.all(ASSETS.map(async ({ input, output, type }) => {
    const source = await fs.readFile(path.join(root, input), 'utf8');
    const minified = await (type === 'js' ? minifyJavaScript : minifyCss)(source, input);
    await fs.writeFile(path.join(root, output), minified);
  }));
}

module.exports = { ASSETS, minifyJavaScript, minifyCss, build };

if (require.main === module) {
  build().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}