// Seeded hostile-input fuzzing of the tag archive import (.gpa): inspectArchive (header only) and decodeArchive,
// including authenticated hostile plaintexts. Oracle: valid contents that re-encode and decode to the same value, or a
// PortableVaultError; never a raw error, no prototype pollution, bounded time per input.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { createTagArchiveApi, type ArchiveContents } from './tag-archive-portable.js';
import { PortableVaultError } from './portable-errors.js';

// Pass-through spy on the real KDF: tests assert structurally (how often and with which cost the KDF runs) instead of
// timing it, which flakes on a loaded machine. vitest's testTimeout remains the hang guard.
vi.mock('@noble/hashes/scrypt.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@noble/hashes/scrypt.js')>();
  return { ...real, scryptAsync: vi.fn(real.scryptAsync) };
});
const kdf = vi.mocked(scryptAsync);
beforeEach(() => { kdf.mockClear(); });

const SEED = 0x7a6a_2026;
const PASS = 'birch-velvet-otter-copper-archer-quartz';
const N = 1 << 14;
const api = createTagArchiveApi();
const VALID: ArchiveContents = {
  createdAt: 1, keyVersion: 1,
  records: [{ chainId: 8453, createdAt: 1, updatedAt: 2, payload: { stealthAddress: '0x' + 'ab'.repeat(20), announcementId: '0x' + 'cd'.repeat(32) + ':1', logIndex: 1, clientLabel: 'Client', invoiceLabel: 'Inv', notes: 'n' } }],
  history: { '8453': 'opaque' },
};

/** Seals arbitrary plaintext in the archive format (same header/AAD/cipher as encodeArchive), so the parser behind
 *  authentication is reached with hostile JSON. */
async function sealer(): Promise<(plain: string) => Promise<Uint8Array>> {
  const salt = new Uint8Array(16).fill(7);
  const h = new Uint8Array(24);
  h.set(new TextEncoder().encode('GPA1'), 0); h[4] = 1; h[5] = 14; h[6] = 8; h[7] = 1; h.set(salt, 8);
  const raw = await scryptAsync(new TextEncoder().encode(PASS.normalize('NFKC')), salt, { N, r: 8, p: 1, dkLen: 32 });
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt']);
  let n = 0;
  return async (plain) => {
    const iv = new Uint8Array(12); new DataView(iv.buffer).setUint32(8, ++n);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: h, tagLength: 128 }, key, new TextEncoder().encode(plain)));
    const out = new Uint8Array(24 + 12 + ct.length); out.set(h); out.set(iv, 24); out.set(ct, 36);
    return out;
  };
}

// Every decode derives a real scrypt key (N=2^14) before parsing. No wall-clock bound on this path: it flaked under
// load, and vitest's testTimeout is the hang guard. Header-only paths below assert that the KDF never runs.
async function check(bytes: Uint8Array): Promise<void> {
  let out: ArchiveContents | undefined;
  try { out = await api.decodeArchive(bytes, PASS); } catch (e) {
    expect(e, `${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`).toBeInstanceOf(PortableVaultError);
  }
  expect(Object.prototype).not.toHaveProperty('polluted');
  if (out === undefined) return;
  // Re-encode and decode: the same contents come back (the archive a user restores is the archive they saved).
  expect(await api.decodeArchive(await api.encodeArchive(out, PASS, { N }), PASS)).toEqual(out);
}

const DOC = JSON.parse(JSON.stringify({ version: 1, ...VALID })) as Record<string, unknown> & { records: Record<string, unknown>[] };
const HOSTILE: unknown[] = [null, true, 0, -0, -1, 1.5, 2 ** 53, 1e21, '', ' ', '\u202e', 'x'.repeat(5000), [], {}, [[]], { polluted: 1 }];
const TOP = ['version', 'createdAt', 'keyVersion', 'records', 'history'];
const REC = ['chainId', 'createdAt', 'updatedAt', 'payload'];
const PAY = ['stealthAddress', 'announcementId', 'logIndex', 'clientLabel', 'invoiceLabel', 'notes', 'extra'];
const structural = fc.tuple(fc.constantFrom(...TOP.map((k) => `top.${k}`), ...REC.map((k) => `rec.${k}`), ...PAY.map((k) => `pay.${k}`), 'hist.key', 'hist.value'), fc.constantFrom(...HOSTILE, undefined)).map(([path, value]) => {
  const d = structuredClone(DOC);
  const [where, key] = path.split('.') as [string, string];
  const target: Record<string, unknown> = where === 'top' ? d : where === 'rec' ? d.records[0]! : where === 'pay' ? d.records[0]!['payload'] as Record<string, unknown> : d['history'] as Record<string, unknown>;
  if (where === 'hist') {
    if (key === 'key') { delete target['8453']; target[typeof value === 'string' ? value : '__proto__'] = 'x'; } else target['8453'] = value;
  } else if (value === undefined) delete target[key]; else target[key] = value;
  return JSON.stringify(d);
});
const TEXTUAL = [
  JSON.stringify(DOC).replace('"version":1', '"version":1,"version":1'),
  JSON.stringify(DOC).replace('"history":{', '"history":{"__proto__":"x",'),
  JSON.stringify(DOC).replace('"version":1', '"__proto__":{"polluted":1},"version":1'),
  JSON.stringify(DOC).replace('"version":1', '"version":2'),
  JSON.stringify(DOC).replace('"logIndex":1', '"logIndex":1e0'),
  JSON.stringify(DOC).replace('"logIndex":1', '"logIndex":-0'),
  JSON.stringify({ ...DOC, records: Array.from({ length: 2000 }, () => DOC.records[0]) }),
  `${'['.repeat(3000)}${']'.repeat(3000)}`,
  '\uFEFF' + JSON.stringify(DOC),
  JSON.stringify(DOC).slice(0, 40),
];

describe('tag archive import under hostile input (seeded)', () => {
  it('a genuine archive round-trips', async () => {
    const bytes = await api.encodeArchive(VALID, PASS, { N });
    kdf.mockClear();
    expect(await api.decodeArchive(bytes, PASS)).toEqual(VALID);
    // Structural cost check: one derivation per decode, with the parameters from the header.
    expect(kdf).toHaveBeenCalledTimes(1);
    expect(kdf.mock.calls[0]?.[2]).toMatchObject({ N, r: 8, p: 1, dkLen: 32 });
    await check(bytes);
  });

  it('header inspection: truncation, bit flips and parameter bytes never escape the typed error', () => {
    const base = new Uint8Array(24 + 12 + 32); base.set(new TextEncoder().encode('GPA1')); base[4] = 1; base[5] = 14; base[6] = 8; base[7] = 1;
    fc.assert(fc.property(fc.nat(base.length), fc.array(fc.tuple(fc.nat(base.length - 1), fc.integer({ min: 0, max: 255 })), { maxLength: 4 }), (cut, flips) => {
      const b = base.slice(0, cut);
      for (const [i, v] of flips) if (i < b.length) b[i] = v;
      try {
        const info = api.inspectArchive(b);
        expect(info.N).toBeGreaterThanOrEqual(1 << 14);
        expect(info.N).toBeLessThanOrEqual(1 << 18);
        expect(info.r).toBeLessThanOrEqual(8);
        expect(info.p).toBeLessThanOrEqual(2);
      } catch (e) { expect(e).toBeInstanceOf(PortableVaultError); }
      expect(kdf).not.toHaveBeenCalled();
    }), { seed: SEED, numRuns: 1000 });
  });

  it('authenticated hostile plaintexts: structural field mutations', async () => {
    const seal = await sealer();
    await fc.assert(fc.asyncProperty(structural, async (t) => { await check(await seal(t)); }), { seed: SEED + 1, numRuns: 40 });
  }, 120_000);

  it('authenticated hostile plaintexts: duplicate/prototype keys, number forms, versions, nesting, size, truncation', async () => {
    const seal = await sealer();
    for (const t of TEXTUAL) await check(await seal(t));
    for (const t of ['', 'null', '[]', '"x"', '{}', '\uD800', String.fromCharCode(0)]) await check(await seal(t));
  }, 120_000);

  it('arbitrary bytes behind the magic are refused before key derivation', () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 80 }), (tail) => {
      const b = new Uint8Array(4 + tail.length); b.set(new TextEncoder().encode('GPA1')); b.set(tail, 4);
      try { api.inspectArchive(b); } catch (e) { expect(e).toBeInstanceOf(PortableVaultError); }
      expect(kdf).not.toHaveBeenCalled();
    }), { seed: SEED + 3, numRuns: 500 });
  });
});
