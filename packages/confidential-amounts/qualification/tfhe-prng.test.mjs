import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deriveBytes,
  deriveMetadata,
  deriveTestId,
  deriveU64,
  generateSeed,
  normalizeSeed,
} from './tfhe-prng.mjs';

const SEED_A = '0123456789abcdef0123456789abcdef';
const SEED_B = 'fedcba9876543210fedcba9876543210';

test('generateSeed returns 32 lowercase hex characters', () => {
  const s1 = generateSeed();
  const s2 = generateSeed();
  assert.match(s1, /^[0-9a-f]{32}$/);
  assert.match(s2, /^[0-9a-f]{32}$/);
  assert.notEqual(s1, s2);
});

test('normalizeSeed validates length and hex alphabet strictly', () => {
  assert.equal(normalizeSeed('0xABCDEF0123456789'), 'abcdef0123456789');
  assert.equal(normalizeSeed(SEED_A), SEED_A);
  for (const bad of ['', '   ', '1234', 'zzzzzzzzzzzzzzzz', '0123456789abcde', '01'.repeat(33), null, 42, '0123\x00456789abcdef']) {
    assert.throws(() => normalizeSeed(bad), /seed/i);
  }
});

test('deriveBytes is deterministic, domain-separated, and rejects out-of-range lengths', () => {
  const a1 = deriveBytes(SEED_A, 'round-0', 32);
  const a2 = deriveBytes(SEED_A, 'round-0', 32);
  const b1 = deriveBytes(SEED_A, 'round-1', 32);
  const c1 = deriveBytes(SEED_B, 'round-0', 32);
  assert.ok(a1 instanceof Uint8Array);
  assert.equal(a1.length, 32);
  assert.deepEqual(a1, a2);
  assert.notDeepEqual(a1, b1);
  assert.notDeepEqual(a1, c1);

  assert.throws(() => deriveBytes(SEED_A, 'x', -1), /length/i);
  assert.throws(() => deriveBytes(SEED_A, 'x', 70000), /length/i);
  assert.throws(() => deriveBytes(SEED_A, '', 16), /label/i);
});

test('deriveU64 covers exact boundaries and stays within [0, 2^64 - 1]', () => {
  assert.equal(deriveU64(SEED_A, 0), 1n);
  assert.equal(deriveU64(SEED_A, 1), (1n << 64n) - 1n);
  assert.equal(deriveU64(SEED_A, 2), 0n);

  const v3a = deriveU64(SEED_A, 3);
  const v3b = deriveU64(SEED_A, 3);
  const v4 = deriveU64(SEED_A, 4);
  assert.equal(v3a, v3b);
  assert.notEqual(v3a, v4);
  assert.ok(v3a >= 0n && v3a <= (1n << 64n) - 1n);
  assert.throws(() => deriveU64(SEED_A, -1), /roundIndex/i);
});

test('deriveMetadata produces deterministic 92-byte fhEVM metadata with big-endian chainId', () => {
  const m1 = deriveMetadata(SEED_A, 'node-0', 11155111);
  const m2 = deriveMetadata(SEED_A, 'node-0', 11155111);
  assert.equal(m1.length, 92);
  assert.deepEqual(m1, m2);
  // Last 4 bytes encode 11155111 (0xaa36a7) big-endian
  assert.equal(m1[88], 0x00);
  assert.equal(m1[89], 0xaa);
  assert.equal(m1[90], 0x36);
  assert.equal(m1[91], 0xa7);
  assert.throws(() => deriveMetadata(SEED_A, 'node-0', -1), /chainId/i);
});

test('deriveTestId creates deterministic collision-resistant IDs', () => {
  const id0 = deriveTestId('node-round', SEED_A, '0');
  const id1 = deriveTestId('node-round', SEED_A, '1');
  const id0b = deriveTestId('node-round', SEED_A, '0');
  assert.equal(id0, id0b);
  assert.notEqual(id0, id1);
  assert.match(id0, /^node-round-[0-9a-f]{16}$/);
});
