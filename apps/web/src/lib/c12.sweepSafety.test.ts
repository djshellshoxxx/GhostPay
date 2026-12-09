import { ChainAdapterError } from '@ghostpay/chain-adapters';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockRpc } from '../test/mockRpc';
import { watchDestinationWallet } from './destinationWalletScope';
import { sweepFeeFields, sweepFeeReserve, type SweepTxFields } from './opStackFee';
import type { DirectSweepAttempt, SweepLock } from './sweep';
import {
  inspectSweepJournal,
  isUnresolvedSweepLock,
  MAX_OTHER_HASHES,
  MAX_SWEEP_ATTEMPTS,
  readSweepAttempts,
  SWEEP_JOURNAL_KEY,
  SweepJournalUnavailableError,
  toSweepLock,
  writeSweepAttempt,
  type SweepJournalStorage,
} from './sweepAttemptJournal';

const OWNER = '0x1111111111111111111111111111111111111111' as const;
const RELAYER = '0x2222222222222222222222222222222222222222' as const;
const DEST = '0x6666666666666666666666666666666666666666' as const;
const HASH_A = `0x${'aa'.repeat(32)}` as const;
const HASH_B = `0x${'bb'.repeat(32)}` as const;
const HASH_C = `0x${'cc'.repeat(32)}` as const;
const MAX_UINT256 = (1n << 256n) - 1n;

const DIRECT_LOCK: SweepLock = {
  chainId: 84532,
  owner: OWNER,
  nonce: 0,
  expectedHash: HASH_A,
  status: 'unknown-after-handoff',
};

const OP_STACK_TX: SweepTxFields = {
  chainId: 84532,
  nonce: 3,
  maxFeePerGas: 2_000_000_000n,
  maxPriorityFeePerGas: 100_000_000n,
  gas: 21_000n,
  to: DEST,
  value: 1_000_000n,
  data: '0x',
};

function makeMemoryStorage(): SweepJournalStorage & {
  data: Map<string, string>;
  writes: number;
} {
  const data = new Map<string, string>();
  const store = {
    data,
    writes: 0,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.writes += 1;
      data.set(key, value);
    },
  };
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('C12 sweepAttemptJournal hardening', () => {
  it('rejects hybrid direct+relayed locks on read, write, and inspection', () => {
    const hybrid = {
      chainId: 84532,
      owner: OWNER,
      nonce: 1,
      expectedHash: HASH_A,
      order: { relayer: RELAYER, nonce: '7', deadline: 1_800_001_200 },
      status: 'submitted',
    };
    const store = makeMemoryStorage();
    const seeded = JSON.stringify([hybrid]);
    store.data.set(SWEEP_JOURNAL_KEY, seeded);

    expect(() => readSweepAttempts(store)).toThrow(SweepJournalUnavailableError);
    expect(inspectSweepJournal(store)).toEqual({ status: 'corrupt', reason: 'invalid-schema' });
    expect(store.writes).toBe(0);

    const runtimeHybrid = {
      chainId: 84532,
      owner: OWNER,
      nonce: 1,
      expectedHash: HASH_A,
      order: { relayer: RELAYER, nonce: 7n, deadline: 1_800_001_200 },
      status: 'submitted',
    } as unknown as SweepLock;

    const clean = makeMemoryStorage();
    expect(() => writeSweepAttempt(runtimeHybrid, clean)).toThrow(SweepJournalUnavailableError);
    expect(clean.writes).toBe(0);
    expect(clean.data.size).toBe(0);
  });

  it('fails closed when storage.getItem returns a non-string runtime value', () => {
    for (const weird of [undefined, 123, true, {}, []]) {
      let setCalls = 0;
      const store: SweepJournalStorage = {
        getItem: () => weird as unknown as string | null,
        setItem: () => { setCalls += 1; },
      };
      expect(() => readSweepAttempts(store)).toThrow(SweepJournalUnavailableError);
      expect(inspectSweepJournal(store)).toEqual({ status: 'corrupt', reason: 'non-string' });
      expect(() => writeSweepAttempt(DIRECT_LOCK, store)).toThrow(SweepJournalUnavailableError);
      expect(setCalls).toBe(0);
    }
  });

  it('enforces the 32,000-byte cap in UTF-8 bytes even when UTF-16 length is smaller', () => {
    // Each 3-byte UTF-8 CJK char takes 1 UTF-16 code unit; 15,000 chars = 45,000 UTF-8 bytes (> 32,000).
    const payload = 'あ'.repeat(15_000);
    expect(payload.length).toBeLessThan(32_000);
    expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(32_000);

    const store = makeMemoryStorage();
    store.data.set(SWEEP_JOURNAL_KEY, payload);
    expect(() => readSweepAttempts(store)).toThrow(SweepJournalUnavailableError);
    expect(inspectSweepJournal(store)).toEqual({ status: 'corrupt', reason: 'oversized' });
    expect(store.writes).toBe(0);
  });

  it('rejects hostile/malformed runtime attempts in toSweepLock and writeSweepAttempt without touching storage', () => {
    const customProto = Object.create({ chainId: 84532 }) as SweepLock;
    const hostiles: unknown[] = [
      null,
      undefined,
      'lock',
      123,
      [],
      customProto,
      { ...DIRECT_LOCK, expectedHash: 123 },
      { ...DIRECT_LOCK, otherHashes: 'not-array' },
      { ...DIRECT_LOCK, otherHashes: [123] },
      { chainId: 84532, owner: OWNER, order: { relayer: RELAYER, nonce: '7', deadline: 10 }, status: 'submitted' },
      { chainId: 84532, owner: OWNER, order: { relayer: RELAYER, nonce: -1n, deadline: 10 }, status: 'submitted' },
      { chainId: 84532, owner: OWNER, order: { relayer: RELAYER, nonce: MAX_UINT256 + 1n, deadline: 10 }, status: 'submitted' },
    ];

    const store = makeMemoryStorage();
    writeSweepAttempt(DIRECT_LOCK, store);
    const baseline = store.data.get(SWEEP_JOURNAL_KEY);
    const baselineWrites = store.writes;

    for (const hostile of hostiles) {
      expect(() => toSweepLock(hostile as SweepLock)).toThrow(SweepJournalUnavailableError);
      expect(() => writeSweepAttempt(hostile as SweepLock, store)).toThrow(SweepJournalUnavailableError);
      expect(store.writes).toBe(baselineWrites);
      expect(store.data.get(SWEEP_JOURNAL_KEY)).toBe(baseline);
    }

    const hybrid = {
      chainId: 84532,
      owner: OWNER,
      nonce: 1,
      expectedHash: HASH_A,
      order: { relayer: RELAYER, nonce: 1n, deadline: 10 },
      status: 'submitted',
    } as unknown as SweepLock;
    expect(() => writeSweepAttempt(hybrid, store)).toThrow(SweepJournalUnavailableError);
    expect(store.writes).toBe(baselineWrites);
    expect(store.data.get(SWEEP_JOURNAL_KEY)).toBe(baseline);
  });

  it('provides non-mutating inspectSweepJournal classification across all valid, empty, and corrupt states', () => {
    const empty = makeMemoryStorage();
    expect(inspectSweepJournal(empty)).toEqual({ status: 'empty' });
    expect(empty.writes).toBe(0);

    const populated = makeMemoryStorage();
    const relayedWithHash: SweepLock = {
      chainId: 84532,
      owner: '0x3333333333333333333333333333333333333333',
      expectedHash: HASH_B,
      order: { relayer: RELAYER, nonce: 9n, deadline: 1_800_001_500 },
      status: 'included',
    };
    writeSweepAttempt(DIRECT_LOCK, populated);
    writeSweepAttempt(relayedWithHash, populated);
    const writesAfterSetup = populated.writes;
    const rawValid = populated.data.get(SWEEP_JOURNAL_KEY) ?? '';

    expect(inspectSweepJournal(populated)).toEqual({
      status: 'valid',
      locks: [DIRECT_LOCK, relayedWithHash],
      unresolvedCount: 1,
      bytes: new TextEncoder().encode(rawValid).byteLength,
    });
    expect(populated.writes).toBe(writesAfterSetup);

    const corruptCases: Array<[SweepJournalStorage, string]> = [
      [{ getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('must not write'); } }, 'storage-error'],
      [{ getItem: () => 42 as unknown as string, setItem: () => { throw new Error('must not write'); } }, 'non-string'],
      [{ getItem: () => '"unavailable"', setItem: () => { throw new Error('must not write'); } }, 'tombstone'],
      [{ getItem: () => 'x'.repeat(33_000), setItem: () => { throw new Error('must not write'); } }, 'oversized'],
      [{ getItem: () => '{bad json', setItem: () => { throw new Error('must not write'); } }, 'invalid-json'],
      [{ getItem: () => JSON.stringify([{ ...DIRECT_LOCK, status: 'bogus' }]), setItem: () => { throw new Error('must not write'); } }, 'invalid-schema'],
      [{ getItem: () => JSON.stringify([DIRECT_LOCK, { ...DIRECT_LOCK, expectedHash: HASH_B }]), setItem: () => { throw new Error('must not write'); } }, 'duplicate-owner'],
    ];

    for (const [corruptStore, reason] of corruptCases) {
      expect(inspectSweepJournal(corruptStore)).toEqual({ status: 'corrupt', reason });
    }
  });

  it('distinguishes unresolved locks accurately via isUnresolvedSweepLock and preserves resolved-lock eviction and DirectSweepAttempt projection', () => {
    expect(isUnresolvedSweepLock({ status: 'submitted' })).toBe(true);
    expect(isUnresolvedSweepLock({ status: 'unknown-after-handoff' })).toBe(true);
    for (const status of ['included', 'reverted', 'expired', 'refused', 'replaced'] as const) {
      expect(isUnresolvedSweepLock({ status })).toBe(false);
    }

    const store = makeMemoryStorage();
    const attempt: DirectSweepAttempt = {
      chainId: 84532,
      owner: OWNER,
      nonce: 2,
      expectedHash: HASH_A.toUpperCase().replace('0X', '0x') as `0x${string}`,
      status: 'reverted',
      destination: DEST,
      asset: 'native',
      amount: 999n,
    };
    writeSweepAttempt(attempt, store);
    expect(readSweepAttempts(store)).toEqual([{
      chainId: 84532,
      owner: OWNER,
      nonce: 2,
      expectedHash: HASH_A,
      status: 'reverted',
    }]);

    const resigned: SweepLock = {
      chainId: 84532,
      owner: OWNER,
      nonce: 2,
      expectedHash: HASH_A,
      otherHashes: [HASH_B.toUpperCase().replace('0X', '0x') as `0x${string}`, HASH_C],
      status: 'reverted',
    };
    writeSweepAttempt(resigned, store);
    expect(readSweepAttempts(store)).toEqual([{
      chainId: 84532,
      owner: OWNER,
      nonce: 2,
      expectedHash: HASH_A,
      otherHashes: [HASH_B, HASH_C],
      status: 'reverted',
    }]);

    // Refuses adding > MAX_OTHER_HASHES.
    expect(() => writeSweepAttempt({
      ...DIRECT_LOCK,
      otherHashes: [HASH_B, HASH_C, `0x${'dd'.repeat(32)}`, `0x${'ee'.repeat(32)}`],
    }, store)).toThrow(SweepJournalUnavailableError);
    expect(MAX_OTHER_HASHES).toBe(3);

    // Fill to MAX_SWEEP_ATTEMPTS with one evictable reverted lock, then add one more.
    for (let i = 2; i <= MAX_SWEEP_ATTEMPTS; i += 1) {
      const owner = `0x${i.toString(16).padStart(40, '0')}` as const;
      writeSweepAttempt({ chainId: 84532, owner, nonce: i, expectedHash: HASH_A, status: 'submitted' }, store);
    }
    const extraOwner = `0x${(MAX_SWEEP_ATTEMPTS + 1).toString(16).padStart(40, '0')}` as const;
    writeSweepAttempt({ chainId: 84532, owner: extraOwner, nonce: 99, expectedHash: HASH_A, status: 'submitted' }, store);
    const remainingOwners = readSweepAttempts(store).map((l) => l.owner);
    expect(remainingOwners).not.toContain(OWNER);
    expect(remainingOwners).toContain(extraOwner);
  });
});

describe('C12 opStackFee hardening', () => {
  it('enforces bigint non-negative uint256-safe bounds in sweepFeeFields', () => {
    expect(sweepFeeFields(0n)).toEqual({ maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });
    const maxSafeGas = (1n << 255n) - 1n;
    expect(sweepFeeFields(maxSafeGas)).toEqual({
      maxFeePerGas: maxSafeGas * 2n,
      maxPriorityFeePerGas: maxSafeGas / 10n,
    });

    expect(() => sweepFeeFields(-1n)).toThrow(RangeError);
    expect(() => sweepFeeFields(1n << 255n)).toThrow(RangeError);
    expect(() => sweepFeeFields(123 as unknown as bigint)).toThrow(RangeError);
    expect(() => sweepFeeFields(null as unknown as bigint)).toThrow(RangeError);
    expect(() => sweepFeeFields(Number.NaN as unknown as bigint)).toThrow(RangeError);
  });

  it('fails closed in sweepFeeReserve on malformed tx/rpc inputs with zero RPC calls', async () => {
    const rpc = mockRpc(84532, () => { throw new Error('must not contact oracle'); });

    const badTxs: unknown[] = [
      null,
      undefined,
      'tx',
      { ...OP_STACK_TX, nonce: -1 },
      { ...OP_STACK_TX, nonce: 1.5 },
      { ...OP_STACK_TX, nonce: Number.MAX_SAFE_INTEGER + 1 },
      { ...OP_STACK_TX, gas: 0n },
      { ...OP_STACK_TX, gas: -5n },
      { ...OP_STACK_TX, gas: MAX_UINT256 + 1n },
      { ...OP_STACK_TX, maxFeePerGas: -1n },
      { ...OP_STACK_TX, maxFeePerGas: MAX_UINT256 + 1n },
      { ...OP_STACK_TX, maxPriorityFeePerGas: -1n },
      { ...OP_STACK_TX, maxPriorityFeePerGas: OP_STACK_TX.maxFeePerGas + 1n },
      { ...OP_STACK_TX, value: -1n },
      { ...OP_STACK_TX, value: MAX_UINT256 + 1n },
      { ...OP_STACK_TX, to: '0x1234' },
      { ...OP_STACK_TX, to: 123 },
      { ...OP_STACK_TX, data: '0x123' },
      { ...OP_STACK_TX, data: 'not-hex' },
    ];

    for (const badTx of badTxs) {
      await expect(sweepFeeReserve(rpc, badTx as SweepTxFields)).rejects.toMatchObject({
        name: 'UserFacingError',
        translation: { key: 'error.sweep.couldNotReadTheL1DataFeeFromThisChain' },
      });
    }
    expect(rpc.calls).toHaveLength(0);

    await expect(sweepFeeReserve(null as unknown as typeof rpc, OP_STACK_TX)).rejects.toMatchObject({
      name: 'UserFacingError',
      translation: { key: 'error.sweep.couldNotReadTheL1DataFeeFromThisChain' },
    });
  });

  it('handles pre-Isthmus reverts vs non-revert oracle errors, malformed hex, and uint256 overflow', async () => {
    const preIsthmus = mockRpc(84532, () => {
      // Call 1 is getL1Fee(unsignedTx); call 2 is getOperatorFee(gas).
      if (preIsthmus.calls.length === 2) {
        throw new ChainAdapterError('RPC_FAILURE', 'reverted', { reverted: true, executionReverted: true });
      }
      return `0x${'0'.repeat(63)}7`;
    });
    expect(await sweepFeeReserve(preIsthmus, OP_STACK_TX)).toBe(14n);

    const nonRevertError = mockRpc(84532, () => {
      if (nonRevertError.calls.length === 2) {
        throw new ChainAdapterError('RPC_FAILURE', 'out of gas', { reverted: true, executionReverted: false });
      }
      return `0x${'0'.repeat(63)}7`;
    });
    await expect(sweepFeeReserve(nonRevertError, OP_STACK_TX)).rejects.toMatchObject({ name: 'UserFacingError' });

    const emptyHex = mockRpc(84532, () => '0x');
    await expect(sweepFeeReserve(emptyHex, OP_STACK_TX)).rejects.toMatchObject({ name: 'UserFacingError' });

    const overflowHex = mockRpc(84532, () => `0x${'f'.repeat(64)}`);
    await expect(sweepFeeReserve(overflowHex, OP_STACK_TX)).rejects.toMatchObject({ name: 'UserFacingError' });
  });
});

describe('C12 destinationWalletScope hardening', () => {
  it('validates invalidate callback, prevents post-dispose notifications from buggy providers, and makes stop() idempotent', () => {
    expect(() => watchDestinationWallet({ request: vi.fn() }, null as unknown as () => void)).toThrow(TypeError);

    const listeners = new Map<string, () => void>();
    const removedEvents: string[] = [];
    const invalidate = vi.fn();
    const stop = watchDestinationWallet({
      request: vi.fn(),
      on: (event, fn) => { listeners.set(event, fn); },
      // Buggy provider records removal but forgets to actually unlink its map entry.
      removeListener: (event) => { removedEvents.push(event); },
    }, invalidate);

    listeners.get('accountsChanged')?.();
    expect(invalidate).toHaveBeenCalledTimes(1);

    stop();
    stop();
    expect(removedEvents).toEqual(['accountsChanged', 'chainChanged', 'disconnect']);

    // Even if buggy provider still invokes the wrapper, invalidate must never fire again.
    listeners.get('accountsChanged')?.();
    listeners.get('chainChanged')?.();
    listeners.get('disconnect')?.();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('rolls back only registered provider events on partial on() failure before falling back to browser events', () => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));

    const registered: Array<[string, () => void]> = [];
    const removed: Array<[string, () => void]> = [];
    const invalidate = vi.fn();

    const stop = watchDestinationWallet({
      request: vi.fn(),
      on: (event, fn) => {
        if (event === 'chainChanged') throw new Error('listener registration failed');
        registered.push([event, fn]);
      },
      removeListener: (event, fn) => { removed.push([event, fn]); },
    }, invalidate);

    expect(registered).toHaveLength(1);
    expect(removed).toEqual(registered);

    window.dispatchEvent(new Event('pagehide'));
    expect(invalidate).toHaveBeenCalledTimes(1);

    stop();
    stop();
    window.dispatchEvent(new Event('pagehide'));
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('handles non-function provider listeners and headless SSR without window/document safely', () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('document', undefined);

    const invalidate = vi.fn();
    const stop = watchDestinationWallet({
      request: vi.fn(),
      on: null as unknown as () => void,
      removeListener: null as unknown as () => void,
    }, invalidate);

    expect(() => stop()).not.toThrow();
    expect(() => stop()).not.toThrow();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
