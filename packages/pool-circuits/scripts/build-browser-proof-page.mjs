// Disposable qualification bundle. A fresh directory also makes direct invocation safe.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const out = process.argv[2];
mkdirSync(out);
const provingMarker = 'qualification: real fullProve invoked';
let instrumented = 0;
// Only instrument the disposable worker bundle; no source/package or release build changes.
// Signal after invoking the real engine, not at fetch, worker creation or an arbitrary delay.
const provingMarkerPlugin = () => ({
  name: 'local-proof-entry-marker',
  enforce: 'pre',
  transform(code, id) {
    if (!id.replaceAll('\\', '/').endsWith('/pool-prover/dist/prover.js')) return;
    const start = 'return groth16.fullProve(';
    const end = 'undefined, undefined, singleThread === true ? { singleThread: true } : undefined);';
    assert.equal(code.split(start).length, 2, 'Expected exact fullProve entry');
    assert.equal(code.split(end).length, 2, 'Expected exact fullProve options');
    instrumented++;
    return code.replace(start, 'const pending = groth16.fullProve(')
      .replace(end, end + '\nconsole.info(' + JSON.stringify(provingMarker) + ');\nreturn pending;');
  }
});
await build({ configFile: false, root: fileURLToPath(new URL('./browser-proof-page/', import.meta.url)),
    publicDir: false, base: './', build: { outDir: out, emptyOutDir: true, target: 'es2022', sourcemap: false }, worker: { format: 'es', plugins: () => [provingMarkerPlugin()] } });
assert.equal(instrumented, 1, 'Expected one instrumented dedicated worker module');
