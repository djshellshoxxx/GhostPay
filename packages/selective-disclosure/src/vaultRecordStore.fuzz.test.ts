/** Seeded property tests for the encrypted record store. Fixed seed, 500 runs each. Test-only. */
import { SecretBox } from '@ghostpay/secret-box';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MemoryCasBackend } from './testutil/memoryCasBackend.testutil.js';
import { SelectiveDisclosureError } from './types.js';
import { EncryptedAtomicRecordStore } from './vaultRecordStore.js';

const PARAMS = { seed: 0x5d12_00a1, numRuns: 500 } as const;
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const bytes = (s: string): number => new TextEncoder().encode(s).length;

async function make(backend = new MemoryCasBackend()) {
  const store = await EncryptedAtomicRecordStore.create({
    backend,
    rootKey: SecretBox.copyOf(new Uint8Array(32).fill(5)),
    namespace: 'fuzz',
  });
  return { backend, store };
}

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof SelectiveDisclosureError ? e.code : 'other';
  }
  return 'ok';
};

describe('vault record store properties', () => {
  it('any (key, value) pair: BAD_INPUT exactly when invalid, else exact round trip with uniform padding', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: 'binary', maxLength: 600 }),
        fc.string({ unit: 'binary', maxLength: 1100 }),
        async (k, v) => {
          const { store, backend } = await make();
          const valid = !LONE.test(k) && !LONE.test(v) && bytes(k) >= 1 && bytes(k) <= 512 && bytes(v) <= 1024;
          const outcome = await codeOf(store.compareAndSwap(k, null, v));
          if (!valid) {
            expect(outcome).toBe('BAD_INPUT');
            expect(backend.data.size).toBe(0);
            return;
          }
          expect(outcome).toBe('ok');
          expect(await store.get(k)).toBe(v);
          const blob = [...backend.data.values()][0]!;
          expect(blob.length).toBe(1 + 12 + Math.ceil((4 + bytes(k) + bytes(v)) / 256) * 256 + 16);
        },
      ),
      PARAMS,
    );
  });

  it('model: random CAS/get/reload schedules match a Map and the backend holds one blob per live key', async () => {
    const op = fc.record({
      kind: fc.constantFrom('cas-model', 'cas-wrong', 'cas-null', 'get', 'reload'),
      key: fc.integer({ min: 0, max: 3 }),
      value: fc.string({ unit: 'grapheme', maxLength: 40 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 14 }), async (ops) => {
        const backend = new MemoryCasBackend();
        let { store } = await make(backend);
        const model = new Map<number, string>();
        const name = (i: number): string => `key/${i}/ключ`;
        for (const o of ops) {
          const cur = model.get(o.key) ?? null;
          if (o.kind === 'reload') ({ store } = await make(backend));
          else if (o.kind === 'get') expect(await store.get(name(o.key))).toBe(cur);
          else {
            const expected = o.kind === 'cas-model' ? cur : o.kind === 'cas-null' ? null : `${cur ?? ''}#wrong`;
            const won = await store.compareAndSwap(name(o.key), expected, o.value);
            expect(won).toBe(expected === cur);
            if (won) model.set(o.key, o.value);
          }
        }
        expect(backend.data.size).toBe(model.size);
        for (const [i, v] of model) expect(await store.get(name(i))).toBe(v);
      }),
      PARAMS,
    );
  });

  it('flipping any bit of any stored blob makes get and CAS throw and never modifies the blob', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: 'grapheme', minLength: 1, maxLength: 60 }),
        fc.string({ unit: 'grapheme', maxLength: 60 }),
        fc.nat(),
        fc.integer({ min: 0, max: 7 }),
        async (k, v, pos, bit) => {
          const { store, backend } = await make();
          await store.compareAndSwap(k, null, v);
          const sk = await store.storageKeyFor(k);
          const bad = backend.data.get(sk)!.slice();
          bad[pos % bad.length] = bad[pos % bad.length]! ^ (1 << bit);
          backend.data.set(sk, bad);
          expect(await codeOf(store.get(k))).toBe('RECORD_STORE_CORRUPT');
          expect(await codeOf(store.compareAndSwap(k, v, 'x'))).toBe('RECORD_STORE_CORRUPT');
          expect(backend.data.get(sk)).toEqual(bad);
        },
      ),
      PARAMS,
    );
  });

  it('arbitrary garbage blobs never decode and are never replaced', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 400 }), async (garbage) => {
        const { store, backend } = await make();
        const sk = await store.storageKeyFor('k');
        backend.data.set(sk, garbage);
        expect(await codeOf(store.get('k'))).toBe('RECORD_STORE_CORRUPT');
        expect(await codeOf(store.compareAndSwap('k', null, 'x'))).toBe('RECORD_STORE_CORRUPT');
        expect(backend.data.get(sk)).toEqual(garbage);
      }),
      PARAMS,
    );
  });

  it('N parallel CAS with random interleaving: exactly one winner', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 2, maxLength: 12 }), async (yields) => {
        const { store, backend } = await make();
        let i = 0;
        backend.yields = () => yields[i++ % yields.length]!;
        const res = await Promise.all(yields.map((_, n) => store.compareAndSwap('k', null, `v${n}`)));
        expect(res.filter(Boolean)).toHaveLength(1);
      }),
      PARAMS,
    );
  });
});
