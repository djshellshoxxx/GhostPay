import { checkAnnouncement, encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { decodeAbiParameters, decodeFunctionData, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { poolAbi } from './abi.js';
import { buildSpPayAnnounce } from './announce.js';
import { estimatePoolCrowd } from './crowd.js';
import { PoolSdkError } from './errors.js';
import { A1, A2, A3, POOL, dep, foreignDeposit, synced, withSeed } from './fixtures.testutil.js';
import { commitmentOf, encodeRagequitCall, prepareRagequit, prepareWithdrawal, type PrepareWithdrawArgs } from './flows.js';
import { deriveNoteSecrets, nullifierHash, type Note } from './notes.js';
import { BANNED_COPY, LIMIT_COPY, LIMIT_IDS, SP_OPTION_INFO, TEST_POOL_LINE, type SpOption } from './options.js';

function errCode(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof PoolSdkError) return e.code;
    throw e;
  }
}

describe('ZK12 supported flows and leakage disclosures', () => {
  const s0 = deriveNoteSecrets(withSeed, 31337, POOL, 0);
  const note0: Note = { chainId: 31337, pool: POOL, index: 0, value: 1000n, label: 77n, ...s0 };
  const evts = [foreignDeposit(1, 1n), dep(withSeed, 0, 1000n, 77n, 2n, 0, A1)];
  const mirror = synced(evts, 2n);

  const baseExit = (over: Partial<PrepareWithdrawArgs> = {}): PrepareWithdrawArgs => ({
    option: 'SP-EXIT',
    withSeed,
    synced: mirror,
    note: note0,
    scope: 123n,
    withdrawnValue: 400n,
    recipient: '0x00000000000000000000000000000000000000d1',
    submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 10n },
    asp: { kind: 'none' },
    deadline: 9999n,
    newIndex: 1,
    minCrowd: 0,
    ...over,
  });

  it('SP-EXIT enforces destination hygiene, crowd gate, and self/relayer/ASP flows', () => {
    expect(errCode(() => prepareWithdrawal(baseExit({ recipient: A1 })))).toBe('BAD_RECIPIENT');
    expect(errCode(() => prepareWithdrawal(baseExit({ forbiddenRecipients: ['0x00000000000000000000000000000000000000D1'] })))).toBe('BAD_RECIPIENT');
    expect(errCode(() => prepareWithdrawal(baseExit({ recipient: zeroAddress })))).toBe('BAD_RECIPIENT');
    expect(errCode(() => prepareWithdrawal(baseExit({ recipient: POOL })))).toBe('BAD_RECIPIENT');
    expect(errCode(() => prepareWithdrawal(baseExit({ announce: '0x1234' })))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal(baseExit({ minCrowd: 50 })))).toBe('CROWD_TOO_SMALL');
    expect(prepareWithdrawal(baseExit({ minCrowd: 50, crowdConfirmed: true })).crowd.deposits).toBe(1);

    // GPZK-10: the depositor (A1) can no longer self-submit an SP-EXIT; a fresh submitter can.
    expect(errCode(() => prepareWithdrawal(baseExit({ submitter: { kind: 'self', submitter: A1 } })))).toBe('BAD_SUBMITTER');
    const selfExit = prepareWithdrawal(baseExit({ submitter: { kind: 'self', submitter: A3 }, asp: { kind: 'publisher', publisher: A2, labels: [77n] } }));
    expect(selfExit.withdrawal.relayer).toBe(A3);
    expect(selfExit.withdrawal.relayerFee).toBe(0n);
    expect(selfExit.withdrawal.feeTo).toBe(zeroAddress);
    expect(selfExit.withdrawal.aspPublisher).toBe(A2);
    expect(selfExit.inputs.aspEnabled).toBe('1');
  });

  it('SP-PAY delivers discoverable ERC-20 and native announcements and tolerates depositor recipient S1', () => {
    const seller = generateKeySet();
    const other = generateKeySet();
    const meta = encodeMetaAddress(seller);
    const token = '0x00000000000000000000000000000000000000c1';

    for (const [asset, net] of [[token, 390n], [zeroAddress, 390n]] as const) {
      const built = buildSpPayAnnounce(meta, undefined, asset, net);
      const [ephemeralPublicKey, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], built.announce);
      expect(checkAnnouncement({ stealthAddress: built.recipient, ephemeralPublicKey, metadata }, seller.viewingSecret, seller.spendingPublicKey).matches).toBe(true);
      expect(checkAnnouncement({ stealthAddress: built.recipient, ephemeralPublicKey, metadata }, other.viewingSecret, seller.spendingPublicKey).matches).toBe(false);

      const p = prepareWithdrawal(baseExit({ option: 'SP-PAY', recipient: A1, announce: built.announce }));
      expect(p.withdrawal.announce).toBe(built.announce);
      expect(p.withdrawal.recipient).toBe(A1);
    }

    const wrongNet = buildSpPayAnnounce(meta, undefined, token, 400n).announce;
    expect(errCode(() => prepareWithdrawal(baseExit({ option: 'SP-PAY', announce: wrongNet })))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal(baseExit({ option: 'SP-PAY' })))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal(baseExit({ option: 'SP-PAY', announce: '0x' })))).toBe('INVALID_INPUT');
  });

  it('SP-RQ builds canonical 4-signal witness and ragequit calldata', () => {
    const rq = prepareRagequit(note0);
    expect(rq.expectedSignals).toEqual([commitmentOf(note0), nullifierHash(note0.nullifier), 1000n, 77n]);
    const cd = encodeRagequitCall({
      pA: [1n, 2n],
      pB: [[3n, 4n], [5n, 6n]],
      pC: [7n, 8n],
      pubSignals: [...rq.expectedSignals],
    });
    expect(decodeFunctionData({ abi: poolAbi, data: cd }).functionName).toBe('ragequit');
    expect(errCode(() => prepareRagequit({ ...note0, spent: true }))).toBe('NOTE_SPENT');
    expect(errCode(() => prepareRagequit({ ...note0, chainId: 1 }))).toBe('WRONG_CHAIN');
  });

  it('disclosure table enforces N1-N9 completeness, testnetOnly, empty SP-RQ.hides, and zero banned copy', () => {
    const options: SpOption[] = ['SP-EXIT', 'SP-PAY', 'SP-RQ'];
    expect(LIMIT_IDS).toEqual(['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'N9']);
    expect(BANNED_COPY.test(TEST_POOL_LINE)).toBe(false);

    for (const id of LIMIT_IDS) {
      expect(LIMIT_COPY[id].length).toBeGreaterThan(20);
      expect(BANNED_COPY.test(LIMIT_COPY[id])).toBe(false);
    }
    for (const opt of options) {
      const info = SP_OPTION_INFO[opt];
      expect(info.testnetOnly).toBe(true);
      expect(info.doesNotHide).toEqual(LIMIT_IDS);
      for (const s of [...info.hides, ...Object.values(info.whoSees).flat()]) {
        expect(BANNED_COPY.test(s)).toBe(false);
      }
    }
    expect(SP_OPTION_INFO['SP-RQ'].hides).toEqual([]);
    expect(errCode(() => estimatePoolCrowd(mirror, 100n, Number.POSITIVE_INFINITY))).toBe('INVALID_INPUT');
    expect(errCode(() => estimatePoolCrowd(mirror, 100n, Number.NaN))).toBe('INVALID_INPUT');
    expect(errCode(() => estimatePoolCrowd(mirror, 100n, 100, { blockTimeSec: 0 }))).toBe('INVALID_INPUT');
  });
});
