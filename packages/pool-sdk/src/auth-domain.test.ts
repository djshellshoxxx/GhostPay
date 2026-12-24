import { encodeAbiParameters, keccak256, zeroAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  PoolSdkError,
  SNARK_SCALAR_FIELD,
  contextOf,
  deriveNoteSecrets,
  noteCommitment,
  nullifierHash,
  prepareRagequit,
  prepareWithdrawal,
  type Note,
  type Withdrawal,
} from './index.js';
import { A1, A3, POOL, dep, synced, wd, withOther, withSeed } from './fixtures.testutil.js';

const POOL_OTHER = '0x2000000000000000000000000000000000000002' as Address;
const ASSET = '0x00000000000000000000000000000000000000b2' as Address;

function scopeFor(chainId: number, pool: Address, asset: Address): bigint {
  const digest = keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'address' }],
      [pool, BigInt(chainId), asset],
    ),
  );
  return BigInt(digest) % SNARK_SCALAR_FIELD;
}

describe('ZK05 authorization, domain separation, and replay protection', () => {
  it('domain-separates contextOf across SCOPE (chain/pool/asset) and every Withdrawal field', () => {
    const scope31337 = scopeFor(31337, POOL, ASSET);
    const baseW: Withdrawal = {
      recipient: A3,
      relayer: '0x00000000000000000000000000000000000000d4',
      relayerFee: 100n,
      feeTo: '0x00000000000000000000000000000000000000e5',
      deadline: 1_900_000_000n,
      aspPublisher: zeroAddress,
      announce: '0x',
    };
    const cBase = contextOf(baseW, scope31337);
    expect(cBase).toBeGreaterThan(0n);
    expect(cBase).toBeLessThan(SNARK_SCALAR_FIELD);

    // Cross-chain / cross-pool / cross-asset scopes differ
    expect(contextOf(baseW, scopeFor(11155111, POOL, ASSET))).not.toBe(cBase);
    expect(contextOf(baseW, scopeFor(31337, POOL_OTHER, ASSET))).not.toBe(cBase);
    expect(contextOf(baseW, scopeFor(31337, POOL, '0x00000000000000000000000000000000000000b3'))).not.toBe(cBase);

    // Every single Withdrawal field alters context
    expect(contextOf({ ...baseW, recipient: '0x00000000000000000000000000000000000000c4' }, scope31337)).not.toBe(cBase);
    expect(contextOf({ ...baseW, relayer: '0x00000000000000000000000000000000000000d5' }, scope31337)).not.toBe(cBase);
    expect(contextOf({ ...baseW, relayerFee: 101n }, scope31337)).not.toBe(cBase);
    expect(contextOf({ ...baseW, feeTo: '0x00000000000000000000000000000000000000e6' }, scope31337)).not.toBe(cBase);
    expect(contextOf({ ...baseW, deadline: 1_900_000_001n }, scope31337)).not.toBe(cBase);
    expect(contextOf({ ...baseW, aspPublisher: '0x00000000000000000000000000000000000000f6' }, scope31337)).not.toBe(cBase);
    expect(contextOf({ ...baseW, announce: '0x1234' }, scope31337)).not.toBe(cBase);
  });

  it('enforces chain/pool/seed ownership and blocks spent or ragequit note replay', () => {
    const d0 = dep(withSeed, 0, 500n, 77n, 2n);
    const sec0 = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    const note0: Note = {
      chainId: 31337,
      pool: POOL,
      index: 0,
      value: 500n,
      label: 77n,
      nullifier: sec0.nullifier,
      secret: sec0.secret,
      leafIndex: 0,
    };

    const rq = prepareRagequit(note0);
    expect(rq.expectedSignals).toEqual([
      noteCommitment(note0),
      nullifierHash(note0.nullifier),
      note0.value,
      note0.label,
    ]);
    expect(() => prepareRagequit({ ...note0, chainId: 1 })).toThrowError(
      expect.objectContaining({ code: 'WRONG_CHAIN' }),
    );

    const mirror = synced([d0], 2n);
    const baseArgs = {
      option: 'SP-EXIT' as const,
      withSeed,
      synced: mirror,
      note: note0,
      scope: scopeFor(31337, POOL, ASSET),
      withdrawnValue: 200n,
      recipient: A3,
      submitter: { kind: 'self' as const, submitter: A3 },
      asp: { kind: 'none' as const },
      deadline: 1_900_000_000n,
      newIndex: 1,
      crowdConfirmed: true,
    };

    // Wrong chain, wrong pool, and wrong seed fail closed
    expect(() => prepareWithdrawal({ ...baseArgs, note: { ...note0, chainId: 11155111 } })).toThrowError(
      expect.objectContaining({ code: 'WRONG_CHAIN' }),
    );
    expect(() => prepareWithdrawal({ ...baseArgs, note: { ...note0, pool: POOL_OTHER } })).toThrow(PoolSdkError);
    expect(() => prepareWithdrawal({ ...baseArgs, withSeed: withOther })).toThrow(PoolSdkError);

    // Spent nullifier blocks withdraw
    const spentMirror = synced([d0, wd(nullifierHash(note0.nullifier), 200n, 999n, 3n)], 3n);
    expect(() => prepareWithdrawal({ ...baseArgs, synced: spentMirror })).toThrowError(
      expect.objectContaining({ code: 'NOTE_SPENT' }),
    );

    // Ragequit commitment blocks withdraw
    const rqMirror = synced(
      [
        d0,
        {
          kind: 'ragequit',
          blockNumber: 3n,
          logIndex: 0,
          txHash: d0.txHash,
          depositor: A1,
          commitment: noteCommitment(note0),
          label: note0.label,
          value: note0.value,
        },
      ],
      3n,
    );
    expect(() => prepareWithdrawal({ ...baseArgs, synced: rqMirror })).toThrowError(
      expect.objectContaining({ code: 'NOTE_SPENT' }),
    );
  });
});
