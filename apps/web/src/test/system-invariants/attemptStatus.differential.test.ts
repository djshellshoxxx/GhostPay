/**
 * MR-01 (#981). Compare the reference model to the wallet with all ordered pairs of
 * linked hashes. The no-hash, wrong-chain, malformed wire fields and legacy missing
 * digest cases are separate unit tests in attemptStatus.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { resolveAttempt, type AttemptResolution } from '../../lib/attemptStatus';
import { attemptTxDigest, type WalletAttempt } from '../../lib/duplicateAttemptJournal';
import { FAKE_ROUTER } from '../fakeManifest';
import { createTestLocks } from '../locks';
import { createSyntheticRpc, deterministicHex32, mapAttemptStorage, SYNTHETIC_PAYER } from './harness';
import { linked, nonceRelations, originals, resolveSubmittedModel, type ModelAttemptOutcome, type ModelAttemptView } from './model/attemptStatus';

const ORIGINAL = deterministicHex32(301);
const FIRST = deterministicHex32(302);
const SECOND = deterministicHex32(303);
const DIGEST = attemptTxDigest(84532, SYNTHETIC_PAYER, FAKE_ROUTER, '0x1234', 0n);

function summarize(result: AttemptResolution): ModelAttemptOutcome {
  switch (result.state) {
    case 'not-found':
    case 'pending':
      return { state: result.state, reorged: result.reorged };
    case 'replaced':
      return { state: 'replaced', hash: result.hash, kind: result.kind, outcomeState: result.outcome.state };
    default:
      return { state: result.state };
  }
}

async function readObservation(view: ModelAttemptView): Promise<ModelAttemptOutcome> {
  const { rpc, state } = createSyntheticRpc({ chainId: 84532, headBlock: 500n });
  if (view.accountNonceRelation === 'unknown') state.failMethods.add('eth_getTransactionCount');
  else state.nonces.set(SYNTHETIC_PAYER.toLowerCase(), view.accountNonceRelation === 'gt-nonce' ? 6n : 5n);

  const failed = new Set<string>();
  const observe = (hash: string, obs: typeof originals[number] | typeof linked[number]): void => {
    if (obs === 'missing') return;
    if (obs === 'rpc-error') { failed.add(hash); return; }
    const orphan = obs.includes('noncanonical') || obs.startsWith('orphan');
    const blockHash = deterministicHex32(orphan ? 399 : 200);
    const blockNumber = '0xc8';
    const inPool = obs.startsWith('pending') || obs.endsWith('pending-tx') || obs === 'mismatch';
    if (!obs.endsWith('without-tx')) {
      state.txs.set(hash, {
        hash, from: obs === 'mismatch' ? FAKE_ROUTER : SYNTHETIC_PAYER, to: FAKE_ROUTER, value: '0x0', chainId: '0x14a34',
        input: obs.endsWith('different-call') ? '0x9999' : '0x1234',
        nonce: '0x5',
        blockHash: inPool ? null : blockHash, blockNumber: inPool ? null : blockNumber,
      });
    }
    if (!obs.startsWith('pending') && obs !== 'mismatch' && obs !== 'mined-without-receipt') {
      state.receipts.set(hash, {
        transactionHash: hash, to: FAKE_ROUTER, blockHash, blockNumber, status: obs.startsWith('reverted') ? '0x0' : '0x1',
      });
    }
  };
  observe(ORIGINAL, view.original);
  for (const r of view.replacements) observe(r.hash, r.obs);
  const attempt: WalletAttempt = {
    id: '11111111-1111-4111-8111-111111111111', key: deterministicHex32(310),
    chainId: 84532, account: SYNTHETIC_PAYER.toLowerCase(), kind: 'payment',
    createdAt: 1_750_000_000_000, status: 'submitted', hash: ORIGINAL, txDigest: DIGEST,
    ...(view.nonceKnown ? { nonce: 5 } : {}),
    ...(view.replacements.length > 0 ? { replacements: view.replacements.map((r) => r.hash) } : {}),
  };
  return summarize(await resolveAttempt({
    ...rpc,
    request: (method, params) => {
      if (method === 'eth_getTransactionByHash' && failed.has(String(params[0]))) return Promise.reject(new Error('RPC unavailable'));
      return rpc.request(method, params);
    },
  }, attempt, { access: { storage: mapAttemptStorage(), lockManager: createTestLocks() } }));
}

describe('attempt resolution matches an independent model for up to two linked replacements', () => {
  const combinations: ModelAttemptView['replacements'][] = [[]];
  for (const obs of linked) {
    const first = { hash: FIRST, obs };
    combinations.push([first]);
    for (const next of linked) combinations.push([first, { hash: SECOND, obs: next }]);
  }
  it.each(originals)('classifies every competing observation for %s', async (original) => {
    let checked = 0;
    for (const nonceKnown of [false, true]) {
      // No links without a previously verified nonce. A visible original can still supply its nonce.
      for (const accountNonceRelation of nonceRelations) {
        for (const replacements of nonceKnown ? combinations : [[]]) {
          const view = { original, nonceKnown, accountNonceRelation, replacements };
          expect(await readObservation(view), JSON.stringify(view)).toEqual(resolveSubmittedModel(view));
          checked++;
        }
      }
    }
    expect(checked).toBe(822);
  });
});
