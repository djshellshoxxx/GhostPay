// Seeded hostile-input fuzzing of the reconciliation backup import (tests only; the codec is owned elsewhere):
// inspectReconciliationEnvelope (unauthenticated header) and ReconciliationVault.previewImport (authenticated).
// Oracle: an Envelope/preview, or a PortableVaultError; never a raw error, no prototype pollution, bounded time,
// and a refused import leaves the target vault unchanged.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createReconciliationApi, type ReconciliationVaultStore } from './reconciliation-portable.js';
import { PortableVaultError } from './portable-errors.js';

const SEED = 0x2ec0_2026;
const api = createReconciliationApi();
const SCOPE = { sellerKeyId: 'ab'.repeat(32), chainId: 8453 };
const KEY = (): Uint8Array => new Uint8Array(32).fill(9);

class Store implements ReconciliationVaultStore {
  public text: string | null = null;
  public read(): Promise<string | null> { return Promise.resolve(this.text); }
  public compareAndSwap(_k: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    guard();
    if (this.text !== expected) return Promise.resolve(false);
    this.text = next;
    return Promise.resolve(true);
  }
}

async function vault() {
  const store = new Store();
  const v = new api.ReconciliationVault(store, SCOPE, () => undefined, () => 1_800_000_000_000);
  await v.unlock(KEY());
  return { v, store };
}

function typed(e: unknown): void {
  expect(e, `${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`).toBeInstanceOf(PortableVaultError);
}

describe('reconciliation backup import under hostile input (seeded)', () => {
  it('envelope mutations: inspection and authenticated preview fail closed with the typed error', async () => {
    const source = await vault();
    const exported = await source.v.exportEncrypted();
    source.v.lock();
    const target = await vault();
    const before = target.store.text;
    const envelope = JSON.parse(exported) as Record<string, unknown>;
    expect(api.inspectReconciliationEnvelope(exported)).toBeTruthy();
    await expect(target.v.previewImport(exported)).resolves.toMatchObject({ recordCount: 0 });

    const HOSTILE: unknown[] = [null, true, 0, -0, -1, 1.5, 2 ** 53, 1e21, '', ' ', '\u202e', 'ab'.repeat(32).toUpperCase(), 'x'.repeat(5000), [], {}, { polluted: 1 }];
    const mutation = fc.oneof(
      fc.tuple(fc.constantFrom(...Object.keys(envelope), 'extra', '__proto__'), fc.constantFrom(...HOSTILE, undefined)).map(([k, value]) => {
        const o: Record<string, unknown> = structuredClone(envelope);
        if (value === undefined) delete o[k]; else Object.defineProperty(o, k, { value, enumerable: true, writable: true, configurable: true });
        return JSON.stringify(o);
      }),
      fc.tuple(fc.nat(), fc.nat(), fc.constantFrom('0', 'f', 'A', '=', '"', '\\u0000')).map(([at, cut, ch]) => {
        const i = at % exported.length;
        const flipped = exported.slice(0, i) + ch + exported.slice(i + 1);
        return cut % 4 === 0 ? flipped.slice(0, cut % (flipped.length + 1)) : flipped;
      }),
      fc.constantFrom(
        exported.replace(/^\{/, '{"__proto__":{"polluted":1},'),
        exported.replace(/^\{/, '{"version":2,'),
        exported.replace(/"chainId":8453/, '"chainId":8453,"chainId":1'),
        exported.replace(/"chainId":8453/, '"chainId":1'),
        exported.replace(/"chainId":8453/, '"chainId":8453.0'),
        `${'['.repeat(3000)}${']'.repeat(3000)}`,
        '\uFEFF' + exported,
        exported + ' ',
      ),
    );
    await fc.assert(fc.asyncProperty(mutation, async (text) => {
      const started = performance.now();
      let inspected = false;
      try { api.inspectReconciliationEnvelope(text); inspected = true; } catch (e) { typed(e); }
      try {
        const preview = await target.v.previewImport(text);
        // Only an input that authenticates under this scope and key can produce a preview.
        expect(inspected).toBe(true);
        expect(preview.recordCount).toBe(0);
      } catch (e) { typed(e); }
      expect(performance.now() - started).toBeLessThan(250);
      expect(Object.prototype).not.toHaveProperty('polluted');
    }), { seed: SEED, numRuns: 400 });
    // Previews never write: the vault holds exactly what it held before.
    expect(target.store.text).toBe(before);
  }, 60_000);

  it('arbitrary text never escapes the typed error', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 300 }), (t) => {
      try { api.inspectReconciliationEnvelope(t); } catch (e) { typed(e); }
    }), { seed: SEED + 1, numRuns: 500 });
  });
});
