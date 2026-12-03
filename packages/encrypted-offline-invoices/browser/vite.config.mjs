import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
// Output is never committed: P04_OUT_DIR (set by qualify.mjs) points into the scratchpad / temp dir.
export default defineConfig({
  root: here,
  logLevel: 'warn',
  build: {
    outDir: process.env.P04_OUT_DIR,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
    lib: {
      entry: path.join(here, 'harness-entry.js'),
      formats: ['iife'],
      name: 'P04Harness',
      fileName: () => 'harness.js',
    },
  },
});
