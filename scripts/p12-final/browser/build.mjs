// Bundles sd-harness-entry.mjs for the browser with vite's JS API (vite 8 from root node_modules; no installs).
import { build } from '/home/user/GhostPay/node_modules/vite/dist/node/index.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
await build({
  root: here, configFile: false, logLevel: 'warn',
  build: { outDir: path.join(here, 'out'), emptyOutDir: true, minify: false, sourcemap: false, target: 'es2022',
    lib: { entry: path.join(here, 'sd-harness-entry.mjs'), formats: ['es'], fileName: 'sd-harness' } },
  resolve: { preserveSymlinks: false },
});
console.log('built', path.join(here, 'out'));
