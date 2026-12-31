import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { allowWorkerWasm } from '../privacy-pools/hosting-headers.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const tracked = read('apps/web/public/_headers');

test('the local Privacy Pools build lets its proving worker compile WebAssembly and changes nothing else', () => {
  const out = allowWorkerWasm(tracked);
  assert.match(out, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.equal(out.replace(" 'wasm-unsafe-eval'", ''), tracked);
  assert.doesNotMatch(out, /'unsafe-eval'|'unsafe-inline'/);
});

test('headers without the expected policy are refused instead of shipping a build that cannot prove', () => {
  assert.throws(() => allowWorkerWasm('/*\n  X-Frame-Options: DENY\n'), /script-src/);
  assert.throws(() => allowWorkerWasm(allowWorkerWasm(tracked)), /script-src/);
});

test('the tracked policies never allow WebAssembly, so the page stays blocked by its meta policy', () => {
  assert.doesNotMatch(tracked, /wasm-unsafe-eval/);
  assert.doesNotMatch(read('apps/web/index.html'), /wasm-unsafe-eval/);
  assert.match(read('apps/web/index.html'), /http-equiv="Content-Security-Policy"\s+content="[^"]*script-src 'self';/);
});
