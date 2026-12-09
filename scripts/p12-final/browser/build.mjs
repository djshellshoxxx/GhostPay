// Bundles sd-harness-entry.mjs for the browser with vite's JS API (vite 8 from root node_modules; no installs).
import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync } from 'node:fs';
const here = path.dirname(fileURLToPath(import.meta.url));
// SD package dist: env P12F_SD_DIST (a directory holding index.js), default the PR #831 review worktree build.
const sdDist = path.resolve(process.env.P12F_SD_DIST ?? path.join(here, '../../../.p12f-wt/831/packages/selective-disclosure/dist'));
if (!existsSync(path.join(sdDist, 'index.js'))) throw new Error(`P12F_SD_DIST has no index.js: ${sdDist}`);
await build({
  root: here, configFile: false, logLevel: 'warn',
  build: { outDir: path.join(here, 'out'), emptyOutDir: true, minify: false, sourcemap: false, target: 'es2022',
    lib: { entry: path.join(here, 'sd-harness-entry.mjs'), formats: ['es'], fileName: 'sd-harness' } },
  resolve: { preserveSymlinks: false, alias: { 'p12f-sd-dist': path.join(sdDist, 'index.js') } },
});
console.log('built', path.join(here, 'out'));
