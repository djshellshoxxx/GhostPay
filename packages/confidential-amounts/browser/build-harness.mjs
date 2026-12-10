// Invoked by run.mjs in its own process so bundling and browser execution have independent lifetimes.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
// Only build into a newly created directory, including when this helper is invoked directly.
mkdirSync(out);
await build({
  configFile: false,
  root: here,
  logLevel: 'warn',
  build: {
    outDir: out,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
    lib: { entry: join(here, 'harness.ts'), formats: ['es'], fileName: () => 'harness.js' },
  },
});
