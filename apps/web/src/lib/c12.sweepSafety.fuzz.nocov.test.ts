// @vitest-environment jsdom
import { ChainAdapterError, type RpcClient } from '@ghostpay/chain-adapters';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { watchDestinationWallet } from './destinationWalletScope';
import { UserFacingError } from './errors';
import { sweepFeeFields, sweepFeeReserve, type SweepTxFields } from './opStackFee';
import type { SweepLock, SweepLockStatus } from './sweep';
import {
  inspectSweepJournal,
  isUnresolvedSweepLock,
  MAX_OTHER_HASHES,
  MAX_SWEEP_ATTEMPTS,
  migrateLegacySweepJournal,
  readSweepAttempts,
  SWEEP_JOURNAL_KEY,
  SweepJournalUnavailableError,
  toSweepLock,
  writeSweepAttempt,
  type SweepJournalLegacyStorage,
  type SweepJournalStorage,
} from './sweepAttemptJournal';
import {
  beginSweepAttempt,
  getSweepAttempt,
  isSweepJournalBroken,
  recordSweepAttempt,
  refreshSweepAttemptsForTests,
  resetSweepAttemptsForTests,
  resolveSweepAttempt,
} from '../state';

const MAX_UINT256 = (1n << 256n) - 1n;
const DEST = '0x6666666666666666666666666666666666666666' as const;
const RELAYER = '0x4444444444444444444444444444444444444444' as const;
const STATUSES: readonly SweepLockStatus[] = ['submitted', 'unknown-after-handoff', 'included', 'reverted', 'expired', 'refused', 'replaced'];

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

const makeOwner = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const makeHash = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, 'a')}`;

function makeMemStorage(): SweepJournalLegacyStorage & { data: Map<string, string>; writes: number } {
  const data = new Map<string, string>();
  const s = {
    data,
    writes: 0,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      s.writes += 1;
      data.set(k, v);
    },
    removeItem: (k: string) => {
      s.writes += 1;
      data.delete(k);
    },
  };
  return s;
}

describe('C12 110,000-case seeded sweep safety fuzz & stress suite', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSweepAttemptsForTests();
  });

  it('[seed=2026120840] 25,000 hostile journal payloads & storage adapters classify fail-closed with zero writes', () => {
    const rng = createRng(2026120840);
    let corruptCount = 0;
    let validCount = 0;
    let emptyCount = 0;
    let multibyteRejected = 0;

    for (let i = 0; i < 25_000; i += 1) {
      let writes = 0;
      const mode = nextInt(rng, 10);
      const validRec = {
        chainId: 84532,
        owner: makeOwner((i % 200) + 1),
        nonce: i % 10,
        expectedHash: makeHash(i + 1),
        status: STATUSES[i % STATUSES.length]!,
      };
      let store: SweepJournalStorage;

      if (mode === 0) {
        store = { getItem: () => null, setItem: () => { writes += 1; } };
      } else if (mode === 1) {
        store = { getItem: () => { throw new Error('storage denied'); }, setItem: () => { writes += 1; } };
      } else if (mode === 2) {
        const weird = [undefined, 42, false, {}, []][nextInt(rng, 5)];
        store = { getItem: () => weird as unknown as string, setItem: () => { writes += 1; } };
      } else if (mode === 3) {
        store = { getItem: () => '"unavailable"', setItem: () => { writes += 1; } };
      } else if (mode === 4) {
        // UTF-8 multibyte string under 32,000 UTF-16 chars but over 32,000 UTF-8 bytes
        const payload = 'あ'.repeat(11_000 + nextInt(rng, 4_000));
        store = { getItem: () => payload, setItem: () => { writes += 1; } };
        multibyteRejected += 1;
      } else if (mode === 5) {
        const badJson = ['{', '[', '{"a":1,"a":2}', `[{"chainId":84532,"status":"submitted","status":"included"}]`, '[{"__proto__":{}}]'][nextInt(rng, 5)]!;
        store = { getItem: () => badJson, setItem: () => { writes += 1; } };
      } else if (mode === 6) {
        const hybrid = { ...validRec, order: { relayer: RELAYER, nonce: '7', deadline: 1_800_001_200 } };
        const badSchema = [hybrid, { ...validRec, status: 'bogus' }, { ...validRec, owner: '0x123' }, {}][nextInt(rng, 4)]!;
        store = { getItem: () => JSON.stringify([badSchema]), setItem: () => { writes += 1; } };
      } else if (mode === 7) {
        store = { getItem: () => JSON.stringify([validRec, { ...validRec, status: 'included' }]), setItem: () => { writes += 1; } };
      } else if (mode === 8) {
        const asciiOverflow = 'x'.repeat(32_001 + nextInt(rng, 1_000));
        store = { getItem: () => asciiOverflow, setItem: () => { writes += 1; } };
      } else {
        store = { getItem: () => JSON.stringify([validRec]), setItem: () => { writes += 1; } };
      }

      const inspection = inspectSweepJournal(store);
      expect(writes).toBe(0);
      if (inspection.status === 'empty') {
        emptyCount += 1;
        expect(readSweepAttempts(store)).toEqual([]);
      } else if (inspection.status === 'valid') {
        validCount += 1;
        expect(inspection.locks).toHaveLength(1);
        expect(readSweepAttempts(store)).toEqual(inspection.locks);
      } else {
        corruptCount += 1;
        expect(() => readSweepAttempts(store)).toThrow(SweepJournalUnavailableError);
      }
      expect(writes).toBe(0);
    }

    expect(emptyCount).toBeGreaterThan(1500);
    expect(validCount).toBeGreaterThan(1500);
    expect(corruptCount).toBeGreaterThan(15000);
    expect(multibyteRejected).toBeGreaterThan(1500);
  });

  it('[seed=2026120841] 20,000 stateful journal write/readback/evict/migrate/fault rounds preserve unresolved locks & atomicity', () => {
    const rng = createRng(2026120841);
    const durable = makeMemStorage();
    let expected = new Map<string, SweepLock>();

    for (let i = 0; i < 20_000; i += 1) {
      const op = nextInt(rng, 6);
      const chainId = rng() < 0.5 ? 84532 : 11155111;
      const ownerIdx = (i % (MAX_SWEEP_ATTEMPTS + 10)) + 1;
      const owner = makeOwner(ownerIdx);

      if (op <= 2) {
        const isRelayed = rng() < 0.35;
        const status = STATUSES[nextInt(rng, STATUSES.length)]!;
        const candidate: SweepLock = isRelayed
          ? {
              chainId,
              owner,
              order: { relayer: RELAYER, nonce: BigInt(i + 1), deadline: 1_800_000_000 + i },
              ...(rng() < 0.5 ? { expectedHash: makeHash(i + 1) } : {}),
              status,
            }
          : {
              chainId,
              owner,
              nonce: i % 100,
              expectedHash: makeHash(i + 1),
              ...(rng() < 0.3 ? { otherHashes: [makeHash(i + 10_001), makeHash(i + 20_001)] } : {}),
              status,
            };

        const key = `${chainId}:${owner}`;
        const hasKey = expected.has(key);
        const allResolved = [...expected.values()].some((l) => !isUnresolvedSweepLock(l));

        if (!hasKey && expected.size >= MAX_SWEEP_ATTEMPTS && !allResolved) {
          expect(() => writeSweepAttempt(candidate, durable)).toThrow(UserFacingError);
        } else {
          writeSweepAttempt(candidate, durable);
          if (!hasKey && expected.size >= MAX_SWEEP_ATTEMPTS) {
            const firstResolved = [...expected.entries()].find(([, l]) => !isUnresolvedSweepLock(l));
            if (firstResolved !== undefined) expected.delete(firstResolved[0]);
          }
          expected.set(key, candidate);
        }
        const readBack = readSweepAttempts(durable);
        expect(readBack.length).toBe(expected.size);
      } else if (op === 3) {
        // Hostile runtime attempt must never mutate durable storage.
        const before = durable.data.get(SWEEP_JOURNAL_KEY);
        const beforeWrites = durable.writes;
        const hybrid = {
          chainId,
          owner,
          nonce: 1,
          expectedHash: makeHash(1),
          order: { relayer: RELAYER, nonce: 1n, deadline: 10 },
          status: 'submitted',
        } as unknown as SweepLock;
        const hostile = [null, [], hybrid, { ...hybrid, expectedHash: 42 }][nextInt(rng, 4)]!;
        expect(() => writeSweepAttempt(hostile as SweepLock, durable)).toThrow(SweepJournalUnavailableError);
        if (hostile !== hybrid) {
          expect(() => toSweepLock(hostile as SweepLock)).toThrow(SweepJournalUnavailableError);
        }
        expect(durable.data.get(SWEEP_JOURNAL_KEY)).toBe(before);
        expect(durable.writes).toBe(beforeWrites);
      } else if (op === 4) {
        // Quota failure leaves durable storage untouched.
        const before = durable.data.get(SWEEP_JOURNAL_KEY);
        const quota: SweepJournalStorage = {
          getItem: (k) => durable.getItem(k),
          setItem: () => { throw new Error('quota exceeded'); },
        };
        expect(() => writeSweepAttempt({ chainId, owner, nonce: 0, expectedHash: makeHash(i + 50_000), status: 'submitted' }, quota)).toThrow(SweepJournalUnavailableError);
        expect(durable.data.get(SWEEP_JOURNAL_KEY)).toBe(before);
      } else {
        // Legacy migration test when below capacity
        const legacy = makeMemStorage();
        if (expected.size < MAX_SWEEP_ATTEMPTS - 2) {
          const legOwner = makeOwner(500 + (i % 5));
          writeSweepAttempt({ chainId, owner: legOwner, nonce: 1, expectedHash: makeHash(i + 90_000), status: 'included' }, legacy);
          const beforeRead = new Map(expected);
          const legKey = `${chainId}:${legOwner}`;
          const existing = beforeRead.get(legKey);
          if (existing !== undefined && isUnresolvedSweepLock(existing)) {
            expect(() => migrateLegacySweepJournal(durable, legacy)).toThrow(SweepJournalUnavailableError);
            expect(legacy.data.has(SWEEP_JOURNAL_KEY)).toBe(true);
          } else {
            migrateLegacySweepJournal(durable, legacy);
            expect(legacy.data.has(SWEEP_JOURNAL_KEY)).toBe(false);
            const after = readSweepAttempts(durable);
            expected = new Map(after.map((l) => [`${l.chainId}:${l.owner.toLowerCase()}`, l]));
          }
        }
      }

      if (i % 500 === 0) {
        const inspect = inspectSweepJournal(durable);
        expect(inspect.status === 'empty' || inspect.status === 'valid').toBe(true);
      }
    }

    expect(expected.size).toBeGreaterThan(0);
  });

  it('[seed=2026120842] 20,000 sweepFeeFields arithmetic & uint256/type/negative checks hold', () => {
    const rng = createRng(2026120842);
    const maxSafeInput = (MAX_UINT256) / 2n;

    for (let i = 0; i < 20_000; i += 1) {
      const mode = nextInt(rng, 10);
      if (mode < 7) {
        const shift = BigInt(nextInt(rng, 255));
        const val = ((BigInt(nextInt(rng, 0x7fffffff)) << shift) + BigInt(i)) & maxSafeInput;
        const { maxFeePerGas, maxPriorityFeePerGas } = sweepFeeFields(val);
        expect(maxFeePerGas).toBe(val * 2n);
        expect(maxPriorityFeePerGas).toBe(val / 10n);
        expect(maxPriorityFeePerGas).toBeLessThanOrEqual(maxFeePerGas);
      } else if (mode === 7) {
        const neg = -BigInt(nextInt(rng, 1_000_000) + 1);
        expect(() => sweepFeeFields(neg)).toThrow(RangeError);
      } else if (mode === 8) {
        const over = maxSafeInput + 1n + BigInt(nextInt(rng, 10_000));
        expect(() => sweepFeeFields(over)).toThrow(RangeError);
      } else {
        const badType = [null, undefined, 123, '100', Number.NaN][nextInt(rng, 5)];
        expect(() => sweepFeeFields(badType as unknown as bigint)).toThrow(RangeError);
      }
    }
  });

  it('[seed=2026120843] 15,000 sweepFeeReserve tx/oracle failure & fee conservation cases', async () => {
    const rng = createRng(2026120843);
    const baseTx: SweepTxFields = {
      chainId: 84532,
      nonce: 1,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 100_000_000n,
      gas: 21_000n,
      to: DEST,
      value: 1_000_000n,
      data: '0x',
    };

    for (let i = 0; i < 15_000; i += 1) {
      const mode = nextInt(rng, 8);
      if (mode === 0) {
        // Non-OP Stack chain always returns 0n without touching RPC
        let rpcCalls = 0;
        const rpc: Pick<RpcClient, 'request'> = {
          request: () => {
            rpcCalls += 1;
            return Promise.reject(new Error('must not call'));
          },
        };
        const out = await sweepFeeReserve(rpc, { ...baseTx, chainId: 11155111 });
        expect(out).toBe(0n);
        expect(rpcCalls).toBe(0);
      } else if (mode <= 3) {
        const l1 = BigInt(nextInt(rng, 1_000_000));
        const op = BigInt(nextInt(rng, 1_000_000));
        const preIsthmus = mode === 3;
        let count = 0;
        const rpc: Pick<RpcClient, 'request'> = {
          request: () => {
            count += 1;
            if (count === 2 && preIsthmus) {
              return Promise.reject(new ChainAdapterError('RPC_FAILURE', 'reverted', { reverted: true, executionReverted: true }));
            }
            const val = count === 1 ? l1 : op;
            return Promise.resolve(`0x${val.toString(16).padStart(64, '0')}`);
          },
        };
        const out = await sweepFeeReserve(rpc, { ...baseTx, nonce: i % 100, value: BigInt(i) });
        const expectedRes = (l1 + (preIsthmus ? 0n : op)) * 2n;
        if (out !== expectedRes) throw new Error(`expected ${expectedRes}, got ${out}`);
      } else if (mode <= 5) {
        let rpcCalls = 0;
        const rpc: Pick<RpcClient, 'request'> = {
          request: () => {
            rpcCalls += 1;
            return Promise.resolve(`0x${'0'.repeat(64)}`);
          },
        };
        const badTxs: unknown[] = [
          null,
          undefined,
          { ...baseTx, nonce: -1 },
          { ...baseTx, gas: 0n },
          { ...baseTx, gas: MAX_UINT256 + 1n },
          { ...baseTx, maxPriorityFeePerGas: baseTx.maxFeePerGas + 1n },
          { ...baseTx, value: -1n },
          { ...baseTx, to: '0x123' },
          { ...baseTx, data: '0x123' },
        ];
        const bad = badTxs[nextInt(rng, badTxs.length)] as SweepTxFields;
        let caught: unknown;
        try {
          await sweepFeeReserve(rpc, bad);
        } catch (err) {
          caught = err;
        }
        if (!(caught instanceof UserFacingError) || rpcCalls !== 0) {
          throw new Error('Expected fail-closed UserFacingError with zero RPC calls');
        }
      } else {
        // Hostile oracle response or overflow
        let count = 0;
        const overflowHex = `0x${'f'.repeat(64)}`;
        const rpc: Pick<RpcClient, 'request'> = {
          request: () => {
            count += 1;
            if (mode === 6 && count === 2) {
              return Promise.reject(new ChainAdapterError('RPC_FAILURE', 'halt', { reverted: true, executionReverted: false }));
            }
            return Promise.resolve(mode === 6 ? `0x${'0'.repeat(64)}` : [overflowHex, '0x', '0x12', 'bad'][nextInt(rng, 4)]!);
          },
        };
        let caught: unknown;
        try {
          await sweepFeeReserve(rpc, baseTx);
        } catch (err) {
          caught = err;
        }
        if (!(caught instanceof UserFacingError)) {
          throw new Error('Expected fail-closed UserFacingError on oracle failure');
        }
      }
    }
  });

  it('[seed=2026120844] 15,000 watchDestinationWallet rounds guarantee post-dispose silence and partial rollback', () => {
    const rng = createRng(2026120844);
    const noopRequest = (): Promise<unknown> => Promise.resolve(null);
    let totalTriggered = 0;

    for (let i = 0; i < 15_000; i += 1) {
      let calls = 0;
      const invalidate = (): void => {
        calls += 1;
        totalTriggered += 1;
      };
      const kind = nextInt(rng, 5);

      if (kind === 0) {
        // Non-function invalidate always rejected
        expect(() => watchDestinationWallet({ request: noopRequest }, null as unknown as () => void)).toThrow(TypeError);
      } else if (kind === 1) {
        // Buggy provider ignoring removeListener
        const listeners = new Map<string, () => void>();
        const removed: string[] = [];
        const stop = watchDestinationWallet({
          request: noopRequest,
          on: (e, fn) => { listeners.set(e, fn); },
          removeListener: (e) => { removed.push(e); },
        }, invalidate);
        listeners.get('accountsChanged')?.();
        expect(calls).toBe(1);
        stop();
        stop();
        expect(removed).toEqual(['accountsChanged', 'chainChanged', 'disconnect']);
        listeners.get('accountsChanged')?.();
        listeners.get('chainChanged')?.();
        listeners.get('disconnect')?.();
        expect(calls).toBe(1);
      } else if (kind === 2) {
        // Mid-registration throw at index 0, 1, or 2
        const failAt = nextInt(rng, 3);
        const reg: Array<[string, () => void]> = [];
        const rem: Array<[string, () => void]> = [];
        let seen = 0;
        const stop = watchDestinationWallet({
          request: noopRequest,
          on: (e, fn) => {
            if (seen === failAt) throw new Error('boom');
            seen += 1;
            reg.push([e, fn]);
          },
          removeListener: (e, fn) => { rem.push([e, fn]); },
        }, invalidate);
        expect(rem).toEqual(reg);
        window.dispatchEvent(new Event('pagehide'));
        expect(calls).toBe(1);
        stop();
        stop();
        window.dispatchEvent(new Event('pagehide'));
        expect(calls).toBe(1);
      } else if (kind === 3) {
        // Sync emit inside provider.on
        const stop = watchDestinationWallet({
          request: noopRequest,
          on: (_e, fn) => { fn(); },
          removeListener: () => undefined,
        }, invalidate);
        expect(calls).toBe(3);
        stop();
      } else {
        // Request-only fallback + visibilitychange
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        const stop = watchDestinationWallet({ request: noopRequest }, invalidate);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(calls).toBe(0);
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(calls).toBe(1);
        stop();
        document.dispatchEvent(new Event('visibilitychange'));
        expect(calls).toBe(1);
      }
    }

    expect(totalTriggered).toBeGreaterThan(5000);
  });

  it('[seed=2026120845] 15,000 state sweep-lock CAS, replacement, and reload hydration rounds preserve mutual exclusion', async () => {
    const rng = createRng(2026120845);
    // Same rounds and assertions; a faster in-memory IndexedDB scheduler keeps the awaited transactions affordable.
    vi.stubGlobal('indexedDB', memoryIndexedDb({ schedule: (run) => { setImmediate(run); } }));
    resetSweepAttemptsForTests();
    await refreshSweepAttemptsForTests();

    for (let i = 0; i < 15_000; i += 1) {
      if (i % 50 === 0) {
        resetSweepAttemptsForTests();
        await refreshSweepAttemptsForTests();
      }
      const owner = makeOwner((i % 12) + 1);
      const chainId = 84532;
      const op = nextInt(rng, 5);
      const existing = getSweepAttempt(chainId, owner);

      if (op === 0) {
        const next: SweepLock = {
          chainId,
          owner,
          nonce: i % 5,
          expectedHash: makeHash(i + 1),
          status: rng() < 0.5 ? 'unknown-after-handoff' : 'submitted',
        };
        if (existing !== undefined && isUnresolvedSweepLock(existing)) {
          await expect(beginSweepAttempt(next)).rejects.toThrow(/pending/);
        } else {
          const stored = await beginSweepAttempt(next);
          expect(stored.expectedHash).toBe(next.expectedHash);
        }
      } else if (op === 1 && existing !== undefined) {
        const hash = makeHash(i + 20_000);
        const replacement: SweepLock = {
          chainId,
          owner,
          nonce: existing.nonce ?? 0,
          expectedHash: hash,
          status: 'unknown-after-handoff',
        };
        const eligible = existing.status === 'unknown-after-handoff' && existing.order === undefined && existing.nonce !== undefined;
        const hashCount = existing.otherHashes?.length ?? 0;
        const addsNewHash = existing.expectedHash !== hash && !(existing.otherHashes ?? []).includes(hash);
        if (!eligible) {
          await expect(beginSweepAttempt(replacement, existing)).rejects.toThrow(/changed/);
        } else if (addsNewHash && hashCount >= MAX_OTHER_HASHES) {
          await expect(beginSweepAttempt(replacement, existing)).rejects.toThrow(/replaced too many times/);
        } else {
          const updated = await beginSweepAttempt(replacement, existing);
          expect(updated.expectedHash).toBe(hash);
          expect((updated.otherHashes ?? []).length).toBeLessThanOrEqual(MAX_OTHER_HASHES);
        }
      } else if (op === 2 && existing !== undefined) {
        // Stale CAS must fail without changing stored lock
        const stale: SweepLock = { ...existing, expectedHash: makeHash(999_999) };
        if (stale.expectedHash !== existing.expectedHash) {
          expect(await resolveSweepAttempt(stale, { ...existing, status: 'included' })).toBe('changed');
        } else {
          expect(await resolveSweepAttempt(existing, { ...existing, status: 'included' })).toBe('recorded');
        }
      } else if (op === 3) {
        // Reload simulation preserves persisted locks
        const snap = getSweepAttempt(chainId, owner);
        resetSweepAttemptsForTests({ keepStorage: true });
        expect(getSweepAttempt(chainId, owner)).toEqual(snap);
        expect(isSweepJournalBroken()).toBe(false);
        // The hydrating authoritative refresh must confirm the mirror's view without latching.
        await refreshSweepAttemptsForTests();
        expect(getSweepAttempt(chainId, owner)).toEqual(snap);
        expect(isSweepJournalBroken()).toBe(false);
      } else {
        // Resolve current lock cleanly when unresolved
        if (existing !== undefined && isUnresolvedSweepLock(existing)) {
          const nextStatus: SweepLockStatus = rng() < 0.5 ? 'included' : 'reverted';
          expect(await resolveSweepAttempt(existing, { ...existing, status: nextStatus })).toBe('recorded');
          expect(getSweepAttempt(chainId, owner)?.status).toBe(nextStatus);
        } else if (existing !== undefined) {
          await recordSweepAttempt({ ...existing, status: 'replaced' });
        }
      }
    }
    // Every operation is now an awaited Web Lock + IndexedDB transaction (FABLE-P1); allow more than the 60 s default.
  }, 600_000);
});
