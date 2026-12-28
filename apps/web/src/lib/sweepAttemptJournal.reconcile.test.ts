import { describe, expect, it } from 'vitest';
import type { SweepLock } from './sweep';
import {
  encodeSweepJournal,
  MAX_SWEEP_ATTEMPTS,
  parseSweepJournal,
  reconcileSweepJournals,
  sameSweepAttempt,
} from './sweepAttemptJournal';

/* FABLE-P1 reconcile rules: one test per branch (Coordinator additions, coverage map). */

const OWNER = '0x5555555555555555555555555555555555555555' as const;
const OWNER2 = '0x6666666666666666666666666666666666666666' as const;
const RELAYER = '0x2222222222222222222222222222222222222222' as const;
const h = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const direct = (nonce: number, hash: number, status: SweepLock['status'] = 'unknown-after-handoff', owner: `0x${string}` = OWNER): SweepLock =>
  ({ chainId: 84532, owner, nonce, expectedHash: h(hash), status });
const relayed = (nonce: bigint, status: SweepLock['status'] = 'unknown-after-handoff'): SweepLock =>
  ({ chainId: 84532, owner: OWNER, order: { relayer: RELAYER, nonce, deadline: 1_800_000_000 }, status });
const INVALID = { translation: { key: 'error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr' } };

describe('sameSweepAttempt', () => {
  it('relayed: same contract, order nonce and deadline; never equal to a direct lock', () => {
    expect(sameSweepAttempt(relayed(1n), relayed(1n, 'submitted'))).toBe(true);
    expect(sameSweepAttempt(relayed(1n), relayed(2n))).toBe(false);
    expect(sameSweepAttempt(relayed(1n), { ...relayed(1n), order: { relayer: RELAYER, nonce: 1n, deadline: 1 } })).toBe(false);
    expect(sameSweepAttempt(direct(0, 1), relayed(0n))).toBe(false);
    expect(sameSweepAttempt(relayed(0n), direct(0, 1))).toBe(false);
  });

  it('direct: same nonce and the local hash among the authority hashes (a re-sign successor counts)', () => {
    expect(sameSweepAttempt(direct(3, 1), direct(3, 1, 'included'))).toBe(true);
    expect(sameSweepAttempt(direct(3, 1), { ...direct(3, 2), otherHashes: [h(1)] })).toBe(true);
    // The predecessor is not the same attempt as its successor seen from the successor's side.
    expect(sameSweepAttempt({ ...direct(3, 2), otherHashes: [h(1)] }, direct(3, 1))).toBe(false);
    expect(sameSweepAttempt(direct(3, 1), direct(4, 1))).toBe(false);
    // Legacy hash-only lock: both nonces absent.
    const legacy: SweepLock = { chainId: 84532, owner: OWNER, expectedHash: h(9), status: 'submitted' };
    expect(sameSweepAttempt(legacy, { ...legacy, status: 'included' })).toBe(true);
    expect(sameSweepAttempt(legacy, direct(0, 9))).toBe(false);
  });
});

describe('reconcileSweepJournals', () => {
  it('snapshot missing: adopts the mirror (never lose a lock)', () => {
    expect(reconcileSweepJournals(undefined, [direct(1, 1)], [])).toEqual([direct(1, 1)]);
  });

  it('snapshot present, key missing from the mirror: snapshot record kept unchanged', () => {
    expect(reconcileSweepJournals([direct(1, 1)], [], [])).toEqual([direct(1, 1)]);
  });

  it('snapshot lacks a key the mirror has: adopted', () => {
    expect(reconcileSweepJournals([direct(1, 1)], [direct(2, 2, 'submitted', OWNER2)], [])).toEqual([direct(1, 1), direct(2, 2, 'submitted', OWNER2)]);
  });

  it('same attempt (including a hash-only legacy lock): the snapshot wins', () => {
    expect(reconcileSweepJournals([direct(1, 1, 'included')], [direct(1, 1)], [])).toEqual([direct(1, 1, 'included')]);
    const legacy: SweepLock = { chainId: 84532, owner: OWNER, expectedHash: h(9), status: 'submitted' };
    expect(reconcileSweepJournals([{ ...legacy, status: 'included' }], [legacy], [])).toEqual([{ ...legacy, status: 'included' }]);
  });

  it('local resolved vs snapshot unresolved (different attempt): the snapshot wins', () => {
    expect(reconcileSweepJournals([direct(2, 2)], [direct(1, 1, 'included')], [])).toEqual([direct(2, 2)]);
  });

  it('local unresolved vs snapshot resolved (different attempt): the local lock is adopted and re-blocks', () => {
    expect(reconcileSweepJournals([direct(1, 1, 'included')], [direct(2, 2)], [])).toEqual([direct(2, 2)]);
  });

  it('both unresolved, different attempts: throws the invalid class', () => {
    expect(() => reconcileSweepJournals([direct(2, 2)], [direct(1, 1)], [])).toThrow(expect.objectContaining(INVALID) as Error);
  });

  it('legacy copy: merged by the migrate rules', () => {
    expect(reconcileSweepJournals([], [], [direct(1, 1)])).toEqual([direct(1, 1)]);
    expect(reconcileSweepJournals([direct(1, 1, 'included')], [], [direct(1, 1, 'expired')])).toEqual([direct(1, 1, 'included')]);
    expect(() => reconcileSweepJournals([direct(1, 1)], [], [direct(1, 2)])).toThrow(expect.objectContaining(INVALID) as Error);
  });

  it('legacy copy: accepts equivalent mixed-case addresses and reordered otherHashes', () => {
    const upperOwner = '0x5555555555555555555555555555555555555555'.replaceAll('5', 'A') as `0x${string}`;
    const upperRelayer = '0x2222222222222222222222222222222222222222'.replaceAll('2', 'B') as `0x${string}`;
    const snapDirect: SweepLock = { ...direct(1, 3, 'unknown-after-handoff', upperOwner.toLowerCase() as `0x${string}`), otherHashes: [h(1), h(2)] };
    const legacyDirect: SweepLock = { ...direct(1, 3, 'unknown-after-handoff', upperOwner), otherHashes: [h(2), h(1)] };
    expect(reconcileSweepJournals([snapDirect], [], [legacyDirect])).toEqual([snapDirect]);

    const snapRelayed: SweepLock = { chainId: 84532, owner: upperOwner.toLowerCase() as `0x${string}`, order: { relayer: upperRelayer.toLowerCase() as `0x${string}`, nonce: 1n, deadline: 1_800_000_000 }, status: 'submitted' };
    const legacyRelayed: SweepLock = { chainId: 84532, owner: upperOwner, order: { relayer: upperRelayer, nonce: 1n, deadline: 1_800_000_000 }, status: 'submitted' };
    expect(reconcileSweepJournals([snapRelayed], [], [legacyRelayed])).toEqual([snapRelayed]);
  });

  it('same unresolved direct attempt: unions local otherHashes into authority and fails closed past MAX_OTHER_HASHES', () => {
    const held: SweepLock = { ...direct(3, 2), otherHashes: [h(1)] };
    const local: SweepLock = { ...direct(3, 1), otherHashes: [h(4)] };
    expect(reconcileSweepJournals([held], [local], [])).toEqual([{ ...held, otherHashes: [h(1), h(4)] }]);

    const fullHeld: SweepLock = { ...direct(3, 2), otherHashes: [h(1), h(4), h(5)] };
    const extraLocal: SweepLock = { ...direct(3, 1), otherHashes: [h(6)] };
    expect(() => reconcileSweepJournals([fullHeld], [extraLocal], [])).toThrow(expect.objectContaining(INVALID) as Error);

    // A fully covered predecessor leaves the resolved snapshot alone.
    const resolvedHeld: SweepLock = { ...direct(3, 2, 'included'), otherHashes: [h(1)] };
    expect(reconcileSweepJournals([resolvedHeld], [direct(3, 1)], [])).toEqual([resolvedHeld]);
    expect(reconcileSweepJournals([resolvedHeld], [local], [])).toEqual([{ ...resolvedHeld, otherHashes: [h(1), h(4)] }]);
  });

  it('retains same-nonce history when a different pending primary re-blocks a resolved snapshot', () => {
    const settled: SweepLock = { ...direct(3, 2, 'included'), otherHashes: [h(1)] };
    const pending: SweepLock = { ...direct(3, 4, 'submitted'), otherHashes: [h(1)] };
    expect(reconcileSweepJournals([settled], [pending], [])).toEqual([{ ...pending, otherHashes: [h(1), h(2)] }]);
  });

  it('keeps same-nonce evidence from resolved mirrors and legacy rows without crossing chain or owner', () => {
    const settled: SweepLock = { ...direct(3, 2, 'included'), otherHashes: [h(1)] };
    const earlier = direct(3, 3, 'replaced');
    const otherChain = { ...earlier, chainId: 11155111 };
    const otherOwner = { ...earlier, owner: OWNER2 };
    expect(reconcileSweepJournals([settled], [earlier, otherChain, otherOwner], [direct(3, 4, 'included')])).toEqual([
      { ...settled, otherHashes: [h(1), h(3), h(4)] }, otherChain, otherOwner,
    ]);
  });
});

describe('encodeSweepJournal caps', () => {
  const owner = (i: number): `0x${string}` => `0x${(i + 1).toString(16).padStart(40, '0')}`;

  it('over the record cap drops the oldest resolved records first and never an unresolved one', () => {
    const records = Array.from({ length: MAX_SWEEP_ATTEMPTS + 2 }, (_, i) => direct(i, i + 1, i < 3 ? 'included' : 'unknown-after-handoff', owner(i)));
    const kept = parseSweepJournal(encodeSweepJournal(records));
    expect(kept).toHaveLength(MAX_SWEEP_ATTEMPTS);
    expect(kept.map((r) => r.owner)).toEqual(records.slice(2).map((r) => r.owner));
  });

  it('a journal that cannot fit without dropping an unresolved lock throws the invalid class', () => {
    const records = Array.from({ length: MAX_SWEEP_ATTEMPTS + 1 }, (_, i) => direct(i, i + 1, 'unknown-after-handoff', owner(i)));
    expect(() => encodeSweepJournal(records)).toThrow(expect.objectContaining(INVALID) as Error);
  });
});
