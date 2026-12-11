/**
 * MR-01: Differential verification between pure specification-derived `resolveSubmittedModel`
 * and production `resolveAttempt` across the exhaustive `repl.length <= 2` observation domain.
 *
 * Pre-WP-5 `origin/main` pinning: `attemptStatus.ts:166` returns early `{ state: 'pending' }`
 * whenever the original tx is in mempool and `accountNonce <= nonce`, masking linked active
 * replacements (confirmed `INV-C03` / `FABLE-INV-05`). That exact known divergence is isolated
 * and asserted explicitly below while all remaining domain points must match identically.
 */

import type { RpcClient } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { resolveAttempt, type AttemptResolution } from '../../lib/attemptStatus';
import { attemptTxDigest, type WalletAttempt } from '../../lib/duplicateAttemptJournal';
import { FAKE_ROUTER } from '../fakeManifest';
import { createSyntheticRpc, deterministicHex32, SYNTHETIC_PAYER } from './harness';
import {
  resolveSubmittedModel,
  type ModelAccountNonceRelation,
  type ModelReplacementObservation,
  type ModelResolveSubmittedResult,
  type ModelTxRpcObservation,
} from './model';

const ORIG_HASH = deterministicHex32(301);
const REPL_HASH_1 = deterministicHex32(302);
const REPL_HASH_2 = deterministicHex32(303);
const BAD_BLOCK_HASH = deterministicHex32(399);
const TX_NONCE = 5;
const SAME_DIGEST = attemptTxDigest(84532, SYNTHETIC_PAYER, FAKE_ROUTER, '0x1234', 0n);

const ORIGINAL_STATES: readonly ModelTxRpcObservation[] = [
  'missing',
  'pending-same-digest',
  'pending-mismatch',
  'confirmed-canonical',
  'reverted-canonical',
  'confirmed-noncanonical',
  'reverted-noncanonical',
  'rpc-error',
];

const NONCE_RELATIONS: readonly ModelAccountNonceRelation[] = ['unknown', 'le-nonce', 'gt-nonce'];

const REPL_STATES: readonly ModelReplacementObservation[] = [
  'missing',
  'pending-same-call',
  'pending-different-call',
  'confirmed-same-call',
  'confirmed-different-call',
  'reverted-same-call',
  'reverted-different-call',
  'confirmed-noncanonical',
  'reverted-noncanonical',
  'rpc-error',
];

function summarizeActual(res: AttemptResolution): ModelResolveSubmittedResult {
  switch (res.state) {
    case 'no-hash':
      return { state: 'no-hash' };
    case 'confirmed':
      return { state: 'confirmed' };
    case 'reverted':
      return { state: 'reverted' };
    case 'mismatch':
      return { state: 'mismatch' };
    case 'not-found':
      return { state: 'not-found' };
    case 'rpc-error':
      return { state: 'rpc-error' };
    case 'nonce-consumed':
      return { state: 'nonce-consumed' };
    case 'pending':
      return { state: 'pending', reorged: res.reorged };
    case 'replaced':
      return {
        state: 'replaced',
        hash: res.hash.toLowerCase(),
        kind: res.kind,
        outcomeState: res.outcome.state,
      };
  }
}

function buildScenario(
  origObs: ModelTxRpcObservation,
  nonceKnown: boolean,
  nonceRel: ModelAccountNonceRelation,
  repls: readonly { readonly hash: `0x${string}`; readonly obs: ModelReplacementObservation }[],
): { readonly rpc: RpcClient; readonly attempt: WalletAttempt } {
  const synth = createSyntheticRpc({ chainId: 84532, headBlock: 500n });
  const failByMethodHash = new Map<string, Error>();

  if (nonceRel === 'unknown') {
    failByMethodHash.set('eth_getTransactionCount:', new Error('nonce lookup failed'));
  } else {
    synth.state.nonces.set(
      SYNTHETIC_PAYER.toLowerCase(),
      nonceRel === 'gt-nonce' ? BigInt(TX_NONCE + 1) : BigInt(TX_NONCE),
    );
  }

  const blockNumHex = '0xc8'; // block 200
  const canonicalBlockHash = `0x${(200n).toString(16).padStart(64, '0')}`;

  const populateTxAndReceipt = (
    hash: `0x${string}`,
    to: string,
    input: string,
    kind:
      | 'missing'
      | 'pending'
      | 'confirmed-canonical'
      | 'reverted-canonical'
      | 'confirmed-noncanonical'
      | 'reverted-noncanonical'
      | 'rpc-error',
  ): void => {
    const h = hash.toLowerCase();
    if (kind === 'missing') return;
    if (kind === 'rpc-error') {
      failByMethodHash.set(`eth_getTransactionByHash:${h}`, new Error('rpc-error'));
      return;
    }
    const mined = kind !== 'pending';
    const canonical = kind === 'confirmed-canonical' || kind === 'reverted-canonical';
    const bHash = mined ? (canonical ? canonicalBlockHash : BAD_BLOCK_HASH) : null;
    const bNum = mined ? blockNumHex : null;
    synth.state.txs.set(h, {
      hash: h,
      from: SYNTHETIC_PAYER,
      to,
      input,
      value: '0x0',
      chainId: '0x14a34',
      nonce: `0x${TX_NONCE.toString(16)}`,
      blockNumber: bNum,
      blockHash: bHash,
    });
    if (mined) {
      const ok = kind === 'confirmed-canonical' || kind === 'confirmed-noncanonical';
      synth.state.receipts.set(h, {
        transactionHash: h,
        to,
        blockNumber: bNum,
        blockHash: bHash,
        status: ok ? '0x1' : '0x0',
      });
    }
  };

  if (origObs === 'pending-mismatch') {
    populateTxAndReceipt(ORIG_HASH, FAKE_ROUTER, '0xdeadbeef', 'pending');
  } else {
    const mapKind: Record<
      Exclude<ModelTxRpcObservation, 'pending-mismatch'>,
      Parameters<typeof populateTxAndReceipt>[3]
    > = {
      missing: 'missing',
      'pending-same-digest': 'pending',
      'confirmed-canonical': 'confirmed-canonical',
      'reverted-canonical': 'reverted-canonical',
      'confirmed-noncanonical': 'confirmed-noncanonical',
      'reverted-noncanonical': 'reverted-noncanonical',
      'rpc-error': 'rpc-error',
    };
    populateTxAndReceipt(ORIG_HASH, FAKE_ROUTER, '0x1234', mapKind[origObs]);
  }

  for (const r of repls) {
    const isDiff = r.obs.endsWith('different-call');
    const input = isDiff ? '0x9999' : '0x1234';
    const mapRepl: Record<ModelReplacementObservation, Parameters<typeof populateTxAndReceipt>[3]> = {
      missing: 'missing',
      'pending-same-call': 'pending',
      'pending-different-call': 'pending',
      'confirmed-same-call': 'confirmed-canonical',
      'confirmed-different-call': 'confirmed-canonical',
      'reverted-same-call': 'reverted-canonical',
      'reverted-different-call': 'reverted-canonical',
      'confirmed-noncanonical': 'confirmed-noncanonical',
      'reverted-noncanonical': 'reverted-noncanonical',
      'rpc-error': 'rpc-error',
    };
    populateTxAndReceipt(r.hash, FAKE_ROUTER, input, mapRepl[r.obs]);
  }

  const rpc: RpcClient = {
    chainId: synth.rpc.chainId,
    blockNumber: () => synth.rpc.blockNumber(),
    getBlock: (n) => synth.rpc.getBlock(n),
    getLogs: (f) => synth.rpc.getLogs(f),
    request: async (method: string, params: readonly unknown[] = []) => {
      if (method === 'eth_getTransactionCount') {
        const err = failByMethodHash.get('eth_getTransactionCount:');
        if (err !== undefined) throw err;
      }
      if (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt') {
        const h = typeof params[0] === 'string' ? params[0].toLowerCase() : '';
        const err = failByMethodHash.get(`eth_getTransactionByHash:${h}`);
        if (err !== undefined) throw err;
      }
      return synth.rpc.request(method, params);
    },
  };

  const attempt: WalletAttempt = {
    id: '11111111-1111-4111-8111-111111111111',
    key: deterministicHex32(310),
    chainId: 84532,
    account: SYNTHETIC_PAYER.toLowerCase(),
    kind: 'payment',
    createdAt: 1_750_000_000_000,
    status: 'submitted',
    hash: ORIG_HASH,
    txDigest: SAME_DIGEST,
    ...(nonceKnown ? { nonce: TX_NONCE } : {}),
    ...(repls.length > 0 ? { replacements: repls.map((r) => r.hash) } : {}),
  };

  return { rpc, attempt };
}

function replListCases(): (readonly { readonly hash: `0x${string}`; readonly obs: ModelReplacementObservation }[])[] {
  const cases: (readonly { readonly hash: `0x${string}`; readonly obs: ModelReplacementObservation }[])[] = [[]];
  for (const r1 of REPL_STATES) {
    cases.push([{ hash: REPL_HASH_1, obs: r1 }]);
    for (const r2 of REPL_STATES) {
      cases.push([
        { hash: REPL_HASH_1, obs: r1 },
        { hash: REPL_HASH_2, obs: r2 },
      ]);
    }
  }
  return cases;
}

describe('MR-01: resolveSubmittedModel vs resolveAttempt exhaustive (repl.length <= 2) differential test', () => {
  it('matches across all non-divergent states and isolates ONLY known pre-WP-5 attemptStatus.ts:166 masking', async () => {
    const replCombos = replListCases();
    const unexpectedDivergences: string[] = [];
    const knownWp5MaskingCases: string[] = [];
    let totalChecked = 0;

    for (const origObs of ORIGINAL_STATES) {
      for (const nonceKnown of [false, true] as const) {
        const nonceRels = nonceKnown ? NONCE_RELATIONS : (['unknown'] as const);
        // Without a nonce, production cannot check replacements; keep Domain exact at repl.length <= 2 when nonceKnown
        const combos = nonceKnown ? replCombos : [[]];
        for (const nonceRel of nonceRels) {
          for (const repls of combos) {
            totalChecked++;
            const expected = resolveSubmittedModel({
              original: origObs,
              nonceKnown,
              accountNonceRelation: nonceRel,
              replacements: repls,
            });
            const { rpc, attempt } = buildScenario(origObs, nonceKnown, nonceRel, repls);
            const actual = summarizeActual(await resolveAttempt(rpc, attempt));

            if (JSON.stringify(actual) !== JSON.stringify(expected)) {
              const summary = `orig=${origObs} nonceKnown=${nonceKnown} rel=${nonceRel} repls=[${repls.map((r) => r.obs).join(',')}] expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`;
              const origReturnedUnfinalizedTx =
                origObs === 'pending-same-digest' ||
                origObs === 'confirmed-noncanonical' ||
                origObs === 'reverted-noncanonical';
              const expectedReorged =
                origObs === 'confirmed-noncanonical' || origObs === 'reverted-noncanonical';
              // Pre-WP-5 attemptStatus.ts:166 queries eth_getTransactionCount and returns early before
              // resolveReplacements whenever RPC still returns a non-canonical/pending original tx.
              const isExpectedEarlyMask =
                origReturnedUnfinalizedTx &&
                nonceKnown &&
                repls.length > 0 &&
                ((nonceRel === 'le-nonce' &&
                  actual.state === 'pending' &&
                  actual.reorged === expectedReorged) ||
                  (nonceRel === 'unknown' && actual.state === 'rpc-error'));
              if (isExpectedEarlyMask) {
                knownWp5MaskingCases.push(summary);
              } else {
                unexpectedDivergences.push(summary);
              }
            }
          }
        }
      }
    }

    expect(totalChecked).toBeGreaterThan(2_500);
    expect(knownWp5MaskingCases.length).toBeGreaterThan(0);
    expect(unexpectedDivergences).toEqual([]);
  });
});
