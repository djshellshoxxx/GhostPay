// Deterministic SHA-256 counter-mode PRNG and test-ID helpers for P13 TFHE qualification.
// Uses node:crypto exclusively (no Math.random).
import { createHash, randomBytes } from 'node:crypto';

const HEX_SEED_RE = /^(?:0x)?([0-9a-fA-F]{16,64})$/;
const UINT64_MASK = (1n << 64n) - 1n;

export function generateSeed() {
  return randomBytes(16).toString('hex');
}

export function normalizeSeed(seed) {
  if (typeof seed !== 'string') {
    throw new Error('seed must be a hex string (16..64 hex chars)');
  }
  const trimmed = seed.trim();
  const m = HEX_SEED_RE.exec(trimmed);
  if (!m || m[1].length % 2 !== 0) {
    throw new Error('seed must be an even-length hex string between 16 and 64 characters');
  }
  return m[1].toLowerCase();
}

export function deriveBytes(seed, label, length) {
  const norm = normalizeSeed(seed);
  if (typeof label !== 'string' || label.length === 0 || label.length > 256 || label.includes('\0')) {
    throw new Error('label must be a non-empty bounded string without NUL');
  }
  if (!Number.isSafeInteger(length) || length < 0 || length > 65536) {
    throw new Error('length must be an integer between 0 and 65536');
  }
  if (length === 0) return new Uint8Array(0);
  const out = new Uint8Array(length);
  let offset = 0;
  let counter = 0;
  while (offset < length) {
    const h = createHash('sha256')
      .update('ghostpay.p13.tfhe-prng.v1|')
      .update(norm)
      .update('|')
      .update(label)
      .update('|')
      .update(String(counter))
      .digest();
    const take = Math.min(h.length, length - offset);
    out.set(h.subarray(0, take), offset);
    offset += take;
    counter += 1;
  }
  return out;
}

export function deriveU64(seed, roundIndex) {
  const norm = normalizeSeed(seed);
  if (!Number.isSafeInteger(roundIndex) || roundIndex < 0) {
    throw new Error('roundIndex must be a non-negative safe integer');
  }
  // Exercise key uint64 boundary values deterministically on the first three rounds.
  if (roundIndex === 0) return 1n;
  if (roundIndex === 1) return UINT64_MASK;
  if (roundIndex === 2) return 0n;
  const bytes = deriveBytes(norm, `u64:${roundIndex}`, 8);
  let v = 0n;
  for (let i = 0; i < 8; i += 1) {
    v = (v << 8n) | BigInt(bytes[i]);
  }
  return v & UINT64_MASK;
}

export function classifyU64Value(v) {
  if (v === 0n) return 'boundary-0';
  if (v === 1n) return 'boundary-1';
  if (v === UINT64_MASK) return 'boundary-u64max';
  return 'seeded-u64';
}

export function deriveMetadata(seed, label, chainId = 11155111) {
  const norm = normalizeSeed(seed);
  let c;
  if (typeof chainId === 'bigint') {
    c = chainId;
  } else if (Number.isSafeInteger(chainId) && chainId >= 0) {
    c = BigInt(chainId);
  } else {
    throw new Error('chainId must be a non-negative integer or bigint');
  }
  if (c < 0n || c >= (1n << 256n)) {
    throw new Error('chainId out of uint256 range');
  }
  const addrBytes = deriveBytes(norm, `meta:${label}`, 60);
  const m = new Uint8Array(92);
  m.set(addrBytes, 0);
  for (let i = 0; i < 32; i += 1) {
    m[91 - i] = Number((c >> BigInt(8 * i)) & 0xffn);
  }
  return m;
}

export function deriveTestId(prefix, seed, key) {
  const norm = normalizeSeed(seed);
  if (typeof prefix !== 'string' || !/^[a-z0-9-]+$/.test(prefix)) {
    throw new Error('prefix must match /^[a-z0-9-]+$/');
  }
  const tag = createHash('sha256')
    .update('ghostpay.p13.tfhe-testid.v1|')
    .update(prefix)
    .update('|')
    .update(norm)
    .update('|')
    .update(String(key))
    .digest('hex')
    .slice(0, 16);
  return `${prefix}-${tag}`;
}

export function createDeterministicRng(seed, streamLabel = 'stream') {
  const norm = normalizeSeed(seed);
  let blockIndex = 0;
  let block = Buffer.alloc(0);
  let cursor = 0;

  const refill = () => {
    block = createHash('sha256')
      .update('ghostpay.p13.tfhe-stream.v1|')
      .update(norm)
      .update('|')
      .update(streamLabel)
      .update('|')
      .update(String(blockIndex))
      .digest();
    blockIndex += 1;
    cursor = 0;
  };

  const nextBytes = (n) => {
    if (!Number.isSafeInteger(n) || n < 0 || n > 65536) {
      throw new Error('nextBytes length out of range');
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      if (cursor >= block.length) refill();
      const take = Math.min(block.length - cursor, n - written);
      block.copy(out, written, cursor, cursor + take);
      cursor += take;
      written += take;
    }
    return out;
  };

  const nextUint32 = () => nextBytes(4).readUInt32BE(0);
  const nextInt = (maxExclusive) => {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 0x100000000) {
      throw new Error('maxExclusive out of range');
    }
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    for (;;) {
      const r = nextUint32();
      if (r < limit) return r % maxExclusive;
    }
  };
  const nextBigInt64 = () => nextBytes(8).readBigUInt64BE(0);
  const pick = (arr) => arr[nextInt(arr.length)];

  return { seed: norm, nextBytes, nextUint32, nextInt, nextBigInt64, pick };
}
