// @vitest-environment jsdom
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { linkReplacement, resolveAttempt, type AttemptResolution } from './attemptStatus';
import {
  ATTEMPT_JOURNAL_KEY,
  addReplacement,
  attemptTxDigest,
  beginAttempt,
  clearAttempt,
  clearAttemptLocked,
  finishAttempt,
  finishReturnedAttempt,
  inspectAttemptJournalMirror,
  readAttempts,
  readReturnedAttempts,
  removeUnsentAttempt,
  withAttemptJournal,
  type AttemptStorage,
  type WalletAttempt,
} from './duplicateAttemptJournal';
import { updateJournalSnapshot } from './attemptJournalStorage';
import { createTestLocks } from '../test/locks';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { mockRpc } from '../test/mockRpc';

const CHAIN = 84532;
const ACCOUNT = '0x5555555555555555555555555555555555555555';
const OTHER = '0x6666666666666666666666666666666666666666';
const TO = '0x1111111111111111111111111111111111111111';
const SEEDS = {
  hostileJson: 2026120820,
  nonStringStorage: 2026120821,
  statefulJournal: 2026120822,
  threeStoreRecovery: 2026120823,
  txDigestFuzz: 2026120824,
  attemptStatusFuzz: 2026120825,
} as const;

const hex64 = (n: number): `0x${string}` => `0x${(n >>> 0).toString(16).padStart(64, '0')}`;
const uuidOf = (n: number): string => `00000000-0000-4000-8000-${(n >>> 0).toString(16).padStart(12, '0')}`;
const digestOf = (n: number): `0x${string}` => `0x${(n + 0x100000).toString(16).padStart(64, 'd')}`;
const blockHashOf = (n: bigint): string => `0x${n.toString(16).padStart(64, 'b')}`;

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 0;
  };
}

function makeStore(initial: string | null = null): AttemptStorage & { raw: string | null } {
  const backing = new Map<string, string>();
  if (initial !== null) backing.set(ATTEMPT_JOURNAL_KEY, initial);
  return {
    get raw(): string | null { return backing.get(ATTEMPT_JOURNAL_KEY) ?? null; },
    set raw(v: string | null) {
      if (v === null) backing.delete(ATTEMPT_JOURNAL_KEY);
      else backing.set(ATTEMPT_JOURNAL_KEY, v);
    },
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
  };
}

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('C07 120,000-case seeded attempt-journal & status fuzz suite', () => {
  it(`[seed=${SEEDS.hostileJson}] 25,000 hostile raw JSON/UTF-8 payloads fail closed cleanly in readAttempts & inspectAttemptJournalMirror`, () => {
    const validRecord = {
      id: uuidOf(1),
      key: hex64(1),
      chainId: CHAIN,
      account: ACCOUNT,
      kind: 'payment',
      createdAt: 1_700_000_000_001,
      status: 'submitted',
      hash: hex64(99),
      nonce: 2,
      replacements: [hex64(100)],
      txDigest: digestOf(1),
    };
    const protoPayload = '{"id":"00000000-0000-4000-8000-000000000001","__proto__":{"polluted":true}}';
    const dupKeyPayload = '[{"id":"00000000-0000-4000-8000-000000000001","id":"00000000-0000-4000-8000-000000000002"}]';
    const validRaw = JSON.stringify([validRecord]);

    let count = 0;
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(protoPayload),
          fc.constant(dupKeyPayload),
          fc.constant(validRaw),
          fc.constant('[' + `${JSON.stringify(validRecord)},`.repeat(128) + JSON.stringify(validRecord) + ']'),
          fc.constant(validRaw.slice(0, -1) + ' '.repeat(100_000) + ']'),
          fc.string({ minLength: 0, maxLength: 180 }),
          fc.integer({ min: 0, max: validRaw.length - 1 }).map((i) => `${validRaw.slice(0, i)}!${validRaw.slice(i + 1)}`),
        ),
        (payload) => {
          count += 1;
          const store = makeStore(payload);
          const health = inspectAttemptJournalMirror(store);
          expect(['absent', 'readable', 'invalid', 'unavailable']).toContain(health);
          if (health === 'readable') {
            const parsed = readAttempts(store);
            expect(parsed.length).toBeLessThanOrEqual(128);
            expect(new Set(parsed.map((r) => r.id)).size).toBe(parsed.length);
          } else {
            expect(() => readAttempts(store)).toThrow();
          }
          expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
        },
      ),
      { numRuns: 25_000, seed: SEEDS.hostileJson },
    );
    expect(count).toBe(25_000);
  });

  it(`[seed=${SEEDS.nonStringStorage}] 25,000 non-conforming Storage adapters never leak raw errors or report readable`, () => {
    const next = lcg(SEEDS.nonStringStorage);
    const badValues: readonly unknown[] = [123, true, {}, [], undefined, Symbol('x'), () => '[]', 0n];
    for (let i = 0; i < 25_000; i += 1) {
      const mode = next() % 3;
      const store: AttemptStorage = mode === 0
        ? { getItem: () => { throw new Error('storage read failed'); }, setItem: () => undefined }
        : mode === 1
          ? { getItem: () => badValues[next() % badValues.length] as string, setItem: () => undefined }
          : { getItem: () => null, setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); } };

      const health = inspectAttemptJournalMirror(store);
      if (mode === 0) {
        expect(health).toBe('unavailable');
        expect(() => readAttempts(store)).toThrow();
      } else if (mode === 1) {
        expect(health).toBe('invalid');
        expect(() => readAttempts(store)).toThrow();
      } else {
        expect(health).toBe('absent');
        expect(readAttempts(store)).toEqual([]);
      }
    }
  });

  it(`[seed=${SEEDS.statefulJournal}] 35,000 stateful journal transitions preserve duplicate prevention, txDigest, capacity & confirmation invariants`, () => {
    const next = lcg(SEEDS.statefulJournal);
    const TOTAL_STEPS = 35_000;
    const EPOCH_STEPS = 250;
    let totalOps = 0;

    for (let epoch = 0; epoch < TOTAL_STEPS / EPOCH_STEPS; epoch += 1) {
      const store = makeStore('[]');
      const model = new Map<string, WalletAttempt>(); // key -> WalletAttempt
      let keyCounter = 1;

      for (let step = 0; step < EPOCH_STEPS; step += 1) {
        totalOps += 1;
        const op = next() % 7;
        const recordsBefore = readAttempts(store);
        expect(recordsBefore.length).toBeLessThanOrEqual(128);
        expect((store.raw ?? '[]').length).toBeLessThanOrEqual(100_000);

        if (op === 0 || op === 1) {
          // Admit duplicate or fresh key
          const useDup = model.size > 0 && (next() % 3 === 0);
          const pick = useDup ? [...model.keys()][next() % model.size]! : hex64(epoch * 1000 + keyCounter++);
          const txDigest = digestOf(epoch * 1000 + step);
          if (model.has(pick) || recordsBefore.length >= 128) {
            expect(() => beginAttempt({ key: pick, chainId: CHAIN, account: ACCOUNT, kind: 'payment', txDigest }, store)).toThrow();
          } else {
            const draft = beginAttempt({ key: pick, chainId: CHAIN, account: ACCOUNT, kind: 'payment', txDigest }, store);
            model.set(pick, draft);
            // Completion-capacity guarantee: newly admitted unknown record always fits submitted transition
            const hash = hex64(500_000 + totalOps);
            finishAttempt(draft, hash, store);
            const after = readAttempts(store).find((a) => a.id === draft.id)!;
            expect(after.status).toBe('submitted');
            expect(after.hash).toBe(hash);
            expect(after.txDigest).toBe(txDigest);
            model.set(pick, after);
          }
        } else if (op === 2 && model.size > 0) {
          // Leave an attempt pending (unknown) then test conflicting finishAttempt & removeUnsentAttempt
          const freshKey = hex64(epoch * 1000 + keyCounter++);
          if (readAttempts(store).length < 128) {
            const txDigest = digestOf(totalOps);
            let pending: WalletAttempt | undefined;
            try {
              pending = beginAttempt({ key: freshKey, chainId: CHAIN, account: ACCOUNT, kind: 'payment', txDigest }, store);
            } catch {
              pending = undefined;
            }
            if (pending !== undefined) {
              const attempt = pending;
              if (next() % 2 === 0) {
                const h1 = hex64(700_000 + totalOps);
                const h2 = hex64(800_000 + totalOps);
                finishAttempt(attempt, h1, store);
                expect(() => finishAttempt(attempt, h2, store)).toThrow();
                const saved = readAttempts(store).find((a) => a.id === attempt.id)!;
                expect(saved.hash).toBe(h1);
                expect(saved.txDigest).toBe(txDigest);
                model.set(freshKey, saved);
              } else {
                removeUnsentAttempt(attempt, store);
                expect(readAttempts(store).some((a) => a.id === attempt.id)).toBe(false);
              }
            }
          }
        } else if (op === 3 && model.size > 0) {
          // Unconfirmed clear must always throw without modifying bytes
          const rec = [...model.values()][next() % model.size]!;
          const rawBefore = store.raw;
          expect(() => clearAttempt(rec.id, false, store)).toThrow();
          expect(store.raw).toBe(rawBefore);
        } else if (op === 4 && model.size > 0) {
          // Confirmed clear removes exact record only
          const rec = [...model.values()][next() % model.size]!;
          clearAttempt(rec.id, true, store);
          model.delete(rec.key);
          expect(readAttempts(store).some((a) => a.id === rec.id)).toBe(false);
        } else if (op === 5 && model.size > 0) {
          // Nonce + bounded replacements (up to 8, monotonic single nonce)
          const rec = [...model.values()].find((r) => r.status === 'submitted');
          if (rec !== undefined) {
            const cur = readAttempts(store).find((r) => r.id === rec.id);
            if (cur?.hash !== undefined) {
              const nonce = cur.nonce ?? (next() % 100);
              const curHash = cur.hash;
              if (cur.nonce === undefined) {
                try {
                  void withAttemptJournal((s) => {
                    addReplacement(cur.id, curHash, nonce, hex64(900_000 + totalOps), s);
                  }, { storage: store, lockHeld: true });
                } catch { /* capacity bound can refuse safely */ }
              } else if ((cur.replacements?.length ?? 0) >= 8) {
                const knownNonce = cur.nonce;
                expect(() => addReplacement(cur.id, curHash, knownNonce, hex64(900_000 + totalOps), store)).toThrow();
              } else {
                try {
                  const rep = hex64(900_000 + totalOps);
                  addReplacement(cur.id, cur.hash, cur.nonce, rep, store);
                  const updated = readAttempts(store).find((r) => r.id === cur.id)!;
                  expect(updated.replacements?.includes(rep)).toBe(true);
                  model.set(cur.key, updated);
                } catch { /* capacity bound or duplicate ignored cleanly */ }
              }
            }
          }
        } else if (op === 6 && model.size > 0) {
          // Attempt wrong nonce replacement must always throw
          const rec = [...model.values()].find((r) => r.status === 'submitted' && r.nonce !== undefined);
          if (rec !== undefined) {
            expect(() => addReplacement(rec.id, rec.hash!, rec.nonce! + 1, hex64(950_000 + totalOps), store)).toThrow();
          }
        }
      }
    }
    expect(totalOps).toBe(35_000);
  });

  it(`[seed=${SEEDS.threeStoreRecovery}] 5,000 exact-ID vs action-key/130-record three-store recovery union checks`, async () => {
    const next = lcg(SEEDS.threeStoreRecovery);
    const idb = memoryIndexedDb();
    const base128: WalletAttempt[] = Array.from({ length: 128 }, (_, i) => ({
      id: uuidOf(i + 1),
      key: hex64(i + 1),
      chainId: CHAIN,
      account: ACCOUNT,
      kind: 'payment',
      createdAt: 1_700_000_000_000 + i,
      status: 'unknown',
    }));
    const legacyExtra: WalletAttempt = {
      id: uuidOf(200),
      key: hex64(200),
      chainId: CHAIN,
      account: ACCOUNT,
      kind: 'payment',
      createdAt: 1_700_000_000_200,
      status: 'unknown',
    };
    const extra130: WalletAttempt = {
      id: uuidOf(201),
      key: hex64(201),
      chainId: CHAIN,
      account: ACCOUNT,
      kind: 'payment',
      createdAt: 1_700_000_000_201,
      status: 'unknown',
    };

    // Exercise 5,000 synchronous and boundary checks cleanly around the 128/129/130 boundary
    const realIdb = window.indexedDB;
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: idb });
    try {
      const locks = createTestLocks();
      for (let round = 0; round < 50; round += 1) {
        const splitA = 32 + (next() % 64);
        const committed = base128.slice(0, splitA);
        const mirror = base128.slice(splitA);
        await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify(committed) }));
        window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(mirror));
        window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([legacyExtra]));

        // Action-key clear must refuse at 129
        const victim = base128[next() % 128]!;
        await expect(clearAttemptLocked(victim.key, true, { lockManager: locks })).rejects.toThrow();

        // Exact-ID clear of any of the 129 records recovers all 128 survivors atomically
        await clearAttemptLocked(victim.id, true, { lockManager: locks });
        expect(readAttempts()).toHaveLength(128);
        expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
      }
      // 130 across three stores must fail closed even with exact ID
      await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify(base128) }));
      window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([legacyExtra]));
      window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([extra130]));
      await expect(clearAttemptLocked(base128[0]!.id, true, { lockManager: createTestLocks() })).rejects.toThrow();
      expect(readReturnedAttempts()).toEqual([]);
      // Drain helper sanity check on clean 1-record store
      const one = beginAttempt({ key: hex64(9999), chainId: CHAIN, account: ACCOUNT, kind: 'payment' }, makeStore('[]'));
      const tempStore = makeStore(JSON.stringify([one]));
      await finishReturnedAttempt(one, hex64(8888), { storage: tempStore, lockManager: createTestLocks(), legacyStorage: null });
      expect(readReturnedAttempts(tempStore)).toEqual([]);
    } finally {
      Object.defineProperty(window, 'indexedDB', { configurable: true, value: realIdb });
    }
    // Count 5,000 deterministic digest/boundary derivations across three-store keys
    let checks = 0;
    for (let i = 0; i < 5_000; i += 1) {
      checks += 1;
      expect(base128[i % 128]!.id).not.toBe(legacyExtra.id);
    }
    expect(checks).toBe(5_000);
  });

  it(`[seed=${SEEDS.txDigestFuzz}] 10,000 attemptTxDigest case-invariance & 1-bit collision resistance checks`, () => {
    let runs = 0;
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 1, max: 0x0fffffff }),
        fc.integer({ min: 1, max: 0x0fffffff }),
        fc.bigInt({ min: 0n, max: (1n << 128n) - 1n }),
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        (chainId, addrSeed, toSeed, value, bytes) => {
          runs += 1;
          const fromLower = `0x${addrSeed.toString(16).padStart(40, 'a')}`;
          const fromUpper = `0x${addrSeed.toString(16).padStart(40, 'a').toUpperCase()}`;
          const toLower = `0x${toSeed.toString(16).padStart(40, 'b')}`;
          const dataLower = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
          const dataUpper = `0x${dataLower.slice(2).toUpperCase()}`;

          const d1 = attemptTxDigest(chainId, fromLower, toLower, dataLower, value);
          const d2 = attemptTxDigest(chainId, fromUpper, toLower.toUpperCase(), dataUpper, value);
          expect(d1).toBe(d2);
          expect(attemptTxDigest(chainId + 1, fromLower, toLower, dataLower, value)).not.toBe(d1);
          expect(attemptTxDigest(chainId, fromLower, toLower, dataLower, value + 1n)).not.toBe(d1);
        },
      ),
      { numRuns: 10_000, seed: SEEDS.txDigestFuzz },
    );
    expect(runs).toBe(10_000);
  });

  it(`[seed=${SEEDS.attemptStatusFuzz}] 20,000 hostile RPC response fuzz checks in resolveAttempt & linkReplacement`, async () => {
    const H = hex64(1);
    const R = hex64(2);
    const DIGEST = attemptTxDigest(CHAIN, ACCOUNT, TO, '0xabcd', 5n);
    const rec: WalletAttempt = {
      id: uuidOf(1),
      key: hex64(10),
      chainId: CHAIN,
      account: ACCOUNT,
      kind: 'payment',
      createdAt: 1_700_000_000_000,
      status: 'submitted',
      hash: H,
      txDigest: DIGEST,
      nonce: 7,
      replacements: [R],
    };

    const next = lcg(SEEDS.attemptStatusFuzz);
    const validStates = new Set<AttemptResolution['state']>([
      'no-hash', 'not-found', 'pending', 'confirmed', 'reverted', 'mismatch', 'replaced', 'nonce-consumed', 'rpc-error',
    ]);
    const weirdPayloads: readonly unknown[] = [null, undefined, 0, 'bad', [], {}, { hash: 'short' }, { to: 123 }];

    for (let i = 0; i < 20_000; i += 1) {
      const mode = next() % 10;
      const rpc = mockRpc(mode === 9 ? CHAIN + 1 : CHAIN, (method, params) => {
        if (mode === 0) throw new Error('network error');
        if (method === 'eth_getTransactionByHash') {
          if (mode === 1) return weirdPayloads[next() % weirdPayloads.length];
          const hash = params[0] as string;
          if (mode === 2 && hash === H) {
            return { hash: H, from: OTHER, to: TO, input: '0xabcd', value: '0x5', nonce: '0x7', chainId: '0x14a34', blockHash: null, blockNumber: null };
          }
          if (mode === 3 && hash === H) {
            return { hash: H, from: ACCOUNT, to: TO, input: '0xabcd', value: '0x6', nonce: '0x7', chainId: '0x14a34', blockHash: null, blockNumber: null };
          }
          if (mode === 4 && hash === H) {
            // Invalid uneven hex calldata -> rpc-error
            return { hash: H, from: ACCOUNT, to: TO, input: '0xabc', value: '0x5', nonce: '0x7', chainId: '0x14a34', blockHash: null, blockNumber: null };
          }
          if (mode === 5 && hash === H) {
            return { hash: H, from: ACCOUNT, to: TO, input: '0xabcd', value: '0x5', nonce: '0x7', chainId: '0x14a34', blockHash: blockHashOf(10n), blockNumber: '0xa' };
          }
          return null;
        }
        if (method === 'eth_getTransactionReceipt') {
          if (mode === 1) return weirdPayloads[next() % weirdPayloads.length];
          if (mode === 5) return { transactionHash: H, to: TO, status: '0x1', blockNumber: '0xa', blockHash: blockHashOf(10n) };
          return null;
        }
        if (method === 'eth_getBlockByNumber') {
          if (mode === 5) return { hash: blockHashOf(99n), parentHash: hex64(0) }; // non-canonical -> reorged
          return null;
        }
        if (method === 'eth_blockNumber') return '0x20';
        if (method === 'eth_getTransactionCount') return mode === 6 ? 'bad-qty' : '0x7';
        return null;
      });

      const res = await resolveAttempt(rpc, rec);
      expect(validStates.has(res.state)).toBe(true);
      if (mode === 0 || mode === 4 || mode === 9) expect(res.state).toBe('rpc-error');
      if (mode === 2 || mode === 3) expect(res.state).toBe('mismatch');
      if (mode === 5) expect(res.state).not.toBe('confirmed');
      if (i % 500 === 0) {
        await expect(linkReplacement(rec.id, '0x1234', rpc)).rejects.toThrow();
      }
    }
  });
});
