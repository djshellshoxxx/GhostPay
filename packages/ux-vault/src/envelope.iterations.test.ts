// PBKDF2 pre-authentication cost ceiling (W-G fuzz finding). A forged header must not make import run a multi-second
// KDF before authentication, and no backup any GhostPay writer has produced may be refused.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { backupFromText, createBackup, decodeBackup } from './backup.js';
import { DEFAULT_KDF, MAX_ITERATIONS, checkPolicy, defaultCryptoDeps, parseHeader, type CryptoDeps } from './envelope.js';

// Written by the first merged backup writer (ca30bf82, PR #24) with its unchanged default of 600,000 iterations.
const OLDEST = readFileSync(new URL('./fixtures/backup-ca30bf82-pr24.txt', import.meta.url), 'utf8').trim();
const OLDEST_PASS = 'oldest writer fixture pass';
const SEED = 20261203;

function withIterations(blob: Uint8Array, n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(blob);
  new DataView(out.buffer).setUint32(6, n, false);
  return out;
}
function countingDeps(): { deps: CryptoDeps; derive: ReturnType<typeof vi.fn> } {
  const base = defaultCryptoDeps();
  const derive = vi.fn(base.subtle.deriveKey.bind(base.subtle));
  const subtle = new Proxy(base.subtle, { get: (t, k) => {
    if (k === 'deriveKey') return derive;
    const value = Reflect.get(t, k, t) as unknown;
    return typeof value === 'function' ? value.bind(t) as unknown : value;
  } });
  return { deps: { ...base, subtle }, derive };
}
const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'other');

describe('PBKDF2 iteration ceiling', () => {
  it('opens a real backup written by the oldest merged writer (600,000 iterations)', async () => {
    const blob = backupFromText(OLDEST);
    expect(new DataView(blob.buffer).getUint32(6, false)).toBe(600_000);
    const decoded = await decodeBackup(defaultCryptoDeps(), blob, OLDEST_PASS);
    expect(decoded.book.contacts).toEqual([]);
    expect(decoded.sourceProfileId).toBe('00112233445566778899aabbccddeeff');
  });

  it('caps the pre-authentication cost well below the old 10,000,000 bound and above every writer default', () => {
    expect(MAX_ITERATIONS).toBeLessThanOrEqual(1_000_000);
    expect(MAX_ITERATIONS).toBeGreaterThanOrEqual(DEFAULT_KDF.iterations);
  });

  it('refuses a hostile header asking for 10,000,000 iterations before running any KDF', async () => {
    const forged = withIterations(backupFromText(OLDEST), 10_000_000);
    const { deps, derive } = countingDeps();
    // The same counter sees the derivation of a backup that is accepted.
    expect(await code(decodeBackup(deps, backupFromText(OLDEST), OLDEST_PASS))).toBe('ok');
    expect(derive).toHaveBeenCalledTimes(1);
    derive.mockClear();
    expect(await code(decodeBackup(deps, forged, OLDEST_PASS))).toBe('CORRUPT');
    expect(derive).not.toHaveBeenCalled();
  });

  it('never lets a writer policy exceed what readers accept', () => {
    expect(() => checkPolicy({ iterations: MAX_ITERATIONS + 1, minIterations: 1 })).toThrow();
    expect(() => checkPolicy(DEFAULT_KDF)).not.toThrow();
  });

  it('a backup written now still opens, and header iteration counts are bounded exactly at the ceiling', async () => {
    const blob = await createBackup(defaultCryptoDeps(), { contacts: [] }, 'ffeeddccbbaa99887766554433221100', 'current writer pass 2026', 1);
    expect((await decodeBackup(defaultCryptoDeps(), blob, 'current writer pass 2026')).book.contacts).toEqual([]);
    fc.assert(fc.property(fc.integer({ min: 0, max: 0xffff_ffff }), (n) => {
      const accepted = (() => { try { parseHeader(defaultCryptoDeps(), withIterations(blob, n), 'backup'); return true; } catch { return false; } })();
      expect(accepted).toBe(n >= DEFAULT_KDF.minIterations && n <= MAX_ITERATIONS);
    }), { numRuns: 500, seed: SEED });
  });
});
