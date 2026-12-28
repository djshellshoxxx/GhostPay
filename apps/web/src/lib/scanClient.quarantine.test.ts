import { CHAINS, ChainAdapterError, type Hex, type ScanCursor } from '@ghostpay/chain-adapters';
import { encodeMetaAddress, generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { expect, it, vi } from 'vitest';
import { makeLog, TOKEN_84532 } from '../test/announcements';
import { SyntheticChain } from '../test/disclosureChain';
import { fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { blockHash, chainWithLogs } from '../test/mockChain';
import { mockRpc } from '../test/mockRpc';
import { recordFromObservedMatch } from './reconciliationLedger';
import { ReconciliationVault } from './reconciliationVault';
import { checkpointKeyId, runScan } from './scanClient';

const chain = { ...CHAINS.find((c) => c.chainId === 84532)!, finalityDepth: 4 };
const chainHex = `0x${chain.chainId.toString(16)}`;

function fixture(fork = false) {
  const keys = generateKeySet();
  const spendingPublicKeyHex = bytesToHex(keys.spendingPublicKey);
  const keyId = checkpointKeyId(spendingPublicKeyHex, bytesToHex(keys.viewingPublicKey));
  const cursor: ScanCursor = { nextBlock: 90n, last: { number: 89n, hash: blockHash(fork ? 999 : 89) as Hex } };
  const controller = new AbortController();
  const params = {
    chain, manifest: fakeManifest(chain.chainId), cursor, spendingPublicKeyHex, keyId,
    viewingKey: unsafeRevealSecret(keys.viewingSecret).slice(),
    createWorker: () => new InlineWorker(), signal: controller.signal,
    checkpoints: { load: () => cursor, clear: vi.fn(), save: vi.fn() },
    onCheckpoint: vi.fn(), onPageMatches: vi.fn(), onReorg: vi.fn(), onQuarantine: vi.fn(),
    onDiscrepancy: vi.fn(), onProgress: vi.fn(),
  };
  return { params, controller, keys };
}

async function rollbackFixture() {
  const { params, keys } = fixture(true);
  const data = new Map<string, string>();
  const scope = { chainId: chain.chainId, sellerKeyId: params.keyId };
  const vault = new ReconciliationVault({
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  }, scope, () => undefined);
  const unlock = () => vault.unlock(unsafeRevealSecret(keys.viewingSecret).slice());
  await unlock();
  return { params, keys, vault, scope, unlock };
}

it.each(['anchor read', 'chain check'])('quarantines linked evidence when the secondary switches chain during rollback %s', async (step) => {
  const { params, scope, vault, unlock } = await rollbackFixture();
  const transactionHash = blockHash(123);
  const stealthAddress = `0x${'a'.repeat(40)}`;
  const invoiceDigest = blockHash(456);
  const id = `${params.keyId}:${chain.chainId}:${transactionHash}:${stealthAddress}:${blockHash(70)}:1`;
  await vault.save({
    version: 1, ...scope, id, transactionHash, stealthAddress, invoiceDigest,
    blockHash: blockHash(70), blockNumber: '70', logIndex: 1, asset: 'native', amountMinorUnits: '42',
    viewTagMatched: true, recordedAt: 1800000000000, evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
  });
  expect(await vault.read()).toMatchObject([{ id, invoiceDigest, evidenceStatus: 'verified-at-scan' }]);

  // The replacement page agrees. Only the fresh rollback checks lose the secondary's chain identity.
  const client = chainWithLogs(chain.chainId, 100, [], (method) => method === 'eth_chainId' ? chainHex : undefined);
  const secondaryClient = chainWithLogs(chain.chainId, 100, [], (method, args) => {
    if (step === 'anchor read' && method === 'eth_getBlockByNumber' && args[0] === 89n) {
      throw new ChainAdapterError('CHAIN_MISMATCH', 'secondary changed chain');
    }
    if (method === 'eth_chainId') return step === 'chain check' ? '0x1' : chainHex;
    return undefined;
  });
  const onUnresolvedEvidence = vi.fn((from: bigint) => vault.quarantineInvoicePayments(from));
  await expect(runScan({ ...params, client, secondaryClient, onUnresolvedEvidence })).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(params.onQuarantine).toHaveBeenCalledExactlyOnceWith(0n);
  expect(onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(0n);
  expect(params.onReorg).not.toHaveBeenCalled();
  expect(params.onDiscrepancy).not.toHaveBeenCalled();
  expect(params.onPageMatches).not.toHaveBeenCalled();
  expect(params.onCheckpoint).not.toHaveBeenCalled();
  expect(params.checkpoints.save).not.toHaveBeenCalled();
  expect(params.checkpoints.clear).not.toHaveBeenCalled();
  expect(params.onProgress).not.toHaveBeenCalled();
  vault.lock();
  await unlock();
  expect(await vault.read()).toMatchObject([{ id, invoiceDigest, evidenceStatus: 'unverified-at-scan' }]);
  vault.lock();
});

it.each(['anchor read', 'identity check'])('withdraws a confirmed replacement below the old cursor on failed final %s', async (step) => {
  const { params, keys, vault, unlock } = await rollbackFixture();
  const { log } = makeLog({
    announcer: params.manifest.announcer, caller: params.manifest.router, metaAddress: encodeMetaAddress(keys), block: 70, index: 1,
  });
  await vault.registerInvoice({
    version: 1, invoiceDigest: blockHash(456), nonce: 'c'.repeat(32), chainId: chain.chainId, asset: TOKEN_84532.toLowerCase(),
    expectedNetMinorUnits: '1000000', createdAt: 1_699_999_000, expiresAt: 1_700_000_100, registeredAt: 1_699_999_000_000,
  });
  const rpc = new SyntheticChain({ chainId: chain.chainId, head: 100, logs: [log] });
  const client = mockRpc(chain.chainId, rpc.handler);
  let observed = false;
  const secondaryClient = mockRpc(chain.chainId, (method, args) => {
    // Depth four at head 100 gives checkpoint 97, anchored at 96. Both RPCs agree through observation.
    if (observed && step === 'anchor read' && method === 'eth_getBlockByNumber' && args[0] === 96n) {
      throw new ChainAdapterError('CHAIN_MISMATCH', 'secondary changed chain at checkpoint');
    }
    if (observed && step === 'identity check' && method === 'eth_chainId') return '0x1';
    return rpc.handler(method, args);
  });
  const onMatch = vi.fn();
  const onUnresolvedEvidence = vi.fn((from: bigint) => vault.quarantineInvoicePayments(from));
  await expect(runScan({
    ...params, client, secondaryClient, onMatch, onUnresolvedEvidence,
    onPageMatches: async (matches, page) => {
      expect(params.onReorg).toHaveBeenCalledOnce();
      expect(page.from).toBe(0n);
      expect(matches).toMatchObject([{ receipt: 'verified', announcement: { blockNumber: 70n } }]);
      await vault.observeInvoicePayments(matches.map((m) => recordFromObservedMatch(m, params.keyId)), undefined, page);
      expect(await vault.read()).toMatchObject([{ blockNumber: '70', evidenceStatus: 'verified-at-scan' }]);
      observed = true;
      return true;
    },
  })).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(observed).toBe(true);
  expect(onMatch).not.toHaveBeenCalled();
  expect(params.onCheckpoint).not.toHaveBeenCalled();
  expect(params.checkpoints.save).not.toHaveBeenCalled();
  expect(params.checkpoints.clear).not.toHaveBeenCalled();
  expect.soft(onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(0n);
  vault.lock();
  await unlock();
  expect(await vault.read()).toMatchObject([{ transactionHash: log.transactionHash, blockNumber: '70', evidenceStatus: 'unverified-at-scan' }]);
  vault.lock();
});

it.each([
  { head: 100, secondary: undefined, from: 90n },
  // With four confirmations required, a tip at 90 also puts blocks 88 and 89 behind the cursor in doubt.
  { head: 90, secondary: 100, from: 88n },
  { head: 100, secondary: 90, from: 88n },
])('quarantines from $from on a failed chain check at tips $head/$secondary without another RPC read', async ({ head, secondary, from }) => {
  const { params } = fixture();
  const client = chainWithLogs(chain.chainId, head, [], (method) => method === 'eth_chainId' ? '0x1' : undefined);
  const providers = secondary === undefined ? {} : {
    secondaryClient: chainWithLogs(chain.chainId, secondary, [], (method) => method === 'eth_chainId' ? chainHex : undefined),
  };
  const onUnresolvedEvidence = vi.fn(() => Promise.resolve());
  await expect(runScan({ ...params, client, ...providers, onUnresolvedEvidence })).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(from);
  expect(client.calls.at(-1)?.method).toBe('eth_chainId');
  expect(params.onQuarantine).not.toHaveBeenCalled();
  expect(params.onReorg).not.toHaveBeenCalled();
  expect(params.onPageMatches).not.toHaveBeenCalled();
  expect(params.onCheckpoint).not.toHaveBeenCalled();
  expect(params.checkpoints.save).not.toHaveBeenCalled();
  expect(params.checkpoints.clear).not.toHaveBeenCalled();
});

it.each(['cancel', 'replay'])('leaves persisted evidence untouched on a post-page failure during %s', async (mode) => {
  const { params, controller } = fixture();
  const client = chainWithLogs(chain.chainId, 100, [], (method) => {
    if (method !== 'eth_chainId') return undefined;
    if (mode === 'cancel') controller.abort();
    return '0x1';
  });
  const onUnresolvedEvidence = vi.fn();
  const scan = runScan({ ...params, client, onUnresolvedEvidence, replayBlocks: mode === 'replay' ? [70n] : [] });
  if (mode === 'cancel') await expect(scan).resolves.toMatchObject({ cursor: params.cursor });
  else await expect(scan).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(onUnresolvedEvidence).not.toHaveBeenCalled();
  expect(params.onCheckpoint).not.toHaveBeenCalled();
});
