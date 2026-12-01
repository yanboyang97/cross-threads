import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle browser UI JS with @modelcontextprotocol/ext-apps and inline into dist/app.html
const uiResult = await build({
  entryPoints: [path.join(rootDir, 'src', 'ui', 'app.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const bundledUiJs = uiResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const templateHtml = fs.readFileSync(path.join(rootDir, 'src', 'ui', 'template.html'), 'utf8');
const finalHtml = templateHtml.replace('/* __APP_JS_BUNDLE__ */', () => bundledUiJs);
fs.writeFileSync(path.join(distDir, 'app.html'), finalHtml, 'utf8');

// 2. Bundle Node.js MCP Server into a single self-contained dist/server.mjs
await build({
  entryPoints: [path.join(rootDir, 'src', 'server.mjs')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node18'],
  external: ['node:*'],
  banner: {
    js: `import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);`,
  },
});

const htmlSize = (fs.statSync(path.join(distDir, 'app.html')).size / 1024).toFixed(1);
const srvSize = (fs.statSync(path.join(distDir, 'server.mjs')).size / 1024).toFixed(1);
console.log(`Build complete:\n  dist/app.html   ${htmlSize} KB\n  dist/server.mjs ${srvSize} KB`);
