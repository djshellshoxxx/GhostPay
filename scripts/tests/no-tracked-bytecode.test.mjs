// node --test scripts/tests/no-tracked-bytecode.test.mjs
// Compiled Python bytecode is generated per machine: it embeds the absolute source path of whoever compiled it, is
// opaque to review and to the text-based guards (secrets, bidi, npx), and every local test run rewrites it, which
// dirties a tracked tree that release scripts require to be clean. Python regenerates it from the source, so it is never
// tracked (.gitignore ignores it as well).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const BYTECODE = /(?:^|\/)__pycache__\/|\.py[co]$/;

test('detector matches bytecode paths only', () => {
  for (const bad of ['tools/x/__pycache__/serve.cpython-313.pyc', '__pycache__/a.txt', 'a/b.pyc', 'b.pyo']) assert.ok(BYTECODE.test(bad), bad);
  for (const ok of ['tools/x/serve.py', 'docs/pycache.md', 'a/b.pyc.md', 'src/my__pycache__x.ts']) assert.ok(!BYTECODE.test(ok), ok);
});

test('no Python bytecode is tracked', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  assert.deepEqual(files.filter((f) => BYTECODE.test(f)), []);
});
