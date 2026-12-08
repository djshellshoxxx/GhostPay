import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  minimizeByteMutation,
  runLightweightFuzz,
  runReceiptCorruptionFuzz,
} from './tfhe-fuzz.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('tfhe-fuzz lightweight and receipt corruption suites execute deterministically with zero failures', () => {
  const seed = '0123456789abcdef0123456789abcdef';
  const r1 = runLightweightFuzz({ seed, count: 500, repoRoot: REPO_ROOT });
  const r2 = runLightweightFuzz({ seed, count: 500, repoRoot: REPO_ROOT });
  assert.equal(r1.executed, 500);
  assert.equal(r1.failures.length, 0);
  assert.deepEqual(r1.categoryCounts, r2.categoryCounts);

  const c1 = runReceiptCorruptionFuzz({ seed, count: 100, repoRoot: REPO_ROOT });
  assert.equal(c1.executed, 100);
  assert.equal(c1.failures.length, 0);
});

test('minimizeByteMutation shrinks failing payload to minimal prefix or change', () => {
  // Predicate returns true (meaning "unexpectedly accepted / still failing") whenever byte[0] === 0xaa and length >= 4
  const buf = Buffer.from([0xaa, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
  const min = minimizeByteMutation(buf, (candidate) => candidate.length >= 4 && candidate[0] === 0xaa);
  assert.equal(min.length, 4);
  assert.equal(min[0], 0xaa);
});
