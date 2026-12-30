import { ChainAdapterError, createClient, type ScanCursor } from '@ghostpay/chain-adapters';
import { unsafeRevealSecret } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { expect, it, vi } from 'vitest';
import { SyntheticChain } from '../test/disclosureChain';
import { CHAIN, KEY_ID, MANIFEST, memoryCheckpoints, newSeller, sellerLog } from '../test/disclosureHarness';
import { InlineWorker } from '../test/inlineWorker';
import { handlerTransport } from '../test/rpcDisclosure';
import { runScan, type ScanProgress } from './scanClient';

function isAnchor(method: string, args: readonly unknown[]): boolean {
  return method === 'eth_getBlockByNumber' && Number(args[0]) === 500 - CHAIN.finalityDepth;
}

async function fixture(dual = true) {
  const seller = newSeller();
  const options = { chainId: CHAIN.chainId, head: 500, logs: [sellerLog(seller, { block: 120, index: 0 }).log] };
  const primary = new SyntheticChain(options);
  const secondary = new SyntheticChain(options);
  // Both handshakes succeed. Keep the real client's normal chain recheck interval.
  const connect = (role: string, chain: SyntheticChain) => createClient(CHAIN, `https://${role}.invalid/`, {
    transport: handlerTransport(chain.handler, () => new Error('offline')), retries: 0,
  });
  const client = await connect('primary', primary);
  const providers = dual ? { secondaryClient: await connect('secondary', secondary) } : {};
  const controller = new AbortController();
  const cursor: ScanCursor = { nextBlock: 100n };
  const checkpoints = memoryCheckpoints();
  const onMatch = vi.fn();
  const onPageMatches = vi.fn(() => Promise.resolve(true));
  const onCheckpoint = vi.fn(() => Promise.resolve());
  const onUnresolvedEvidence = vi.fn(() => Promise.resolve());
  const progress: ScanProgress[] = [];
  const run = () => runScan({
    chain: CHAIN, manifest: MANIFEST, cursor, client, ...providers, checkpoints,
    spendingPublicKeyHex: bytesToHex(seller.keys.spendingPublicKey), keyId: KEY_ID,
    viewingKey: unsafeRevealSecret(seller.keys.viewingSecret).slice(),
    createWorker: () => new InlineWorker(), signal: controller.signal,
    onProgress: (p) => progress.push(p), onMatch, onPageMatches, onCheckpoint, onUnresolvedEvidence,
  });
  const expectHeld = () => {
    expect(onMatch).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
    expect(checkpoints.saved).toEqual([]);
    expect(checkpoints.clears).toBe(0);
    expect(progress.some((p) => p.caughtUp)).toBe(false);
  };
  return { primary, secondary, controller, cursor, run, expectHeld, onPageMatches, onUnresolvedEvidence, checkpoints };
}

it.each([
  ['secondary', 'eth_getLogs'],
  ['primary', 'eth_getTransactionReceipt'],
] as const)('refuses a %s switch during %s despite identical payment evidence, then accepts a clean retry', async (role, stage) => {
  const f = await fixture();
  let switched = false;
  f[role].intercept = (method) => {
    if (method === stage) switched = true;
    if (switched && method === 'eth_chainId') return '0x1';
    return undefined;
  };
  await expect(f.run()).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(switched).toBe(true);
  f.expectHeld();
  expect(f.onPageMatches).not.toHaveBeenCalled();
  expect(f.onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(f.cursor.nextBlock);

  f[role].intercept = undefined;
  const retry = await f.run();
  expect(retry.matches).toMatchObject([{ receipt: 'verified' }]);
  expect(retry.cursor.nextBlock).toBe(501n);
  expect(f.checkpoints.saved).toHaveLength(1);
});

it.each(['primary', 'secondary'] as const)('holds the page if the %s changes network while reading the final checkpoint anchor', async (role) => {
  const f = await fixture();
  let switched = false;
  f[role].intercept = (method, args) => {
    if (isAnchor(method, args)) switched = true;
    if (switched && method === 'eth_chainId') return '0x1';
    return undefined;
  };
  await expect(f.run()).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(switched).toBe(true);
  f.expectHeld();
  expect(f.onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(f.cursor.nextBlock);
});

it.each(['logs', 'anchor'])('cancels the secondary identity check after %s without publishing or quarantining', async (step) => {
  const f = await fixture();
  let compared = false;
  f.secondary.intercept = (method, args) => {
    if (step === 'logs' ? method === 'eth_getLogs' : isAnchor(method, args)) compared = true;
    if (compared && method === 'eth_chainId') f.controller.abort();
    return undefined;
  };
  await expect(f.run()).resolves.toMatchObject({ cursor: f.cursor, matches: [] });
  expect(f.controller.signal.aborted).toBe(true);
  f.expectHeld();
  if (step === 'logs') expect(f.onPageMatches).not.toHaveBeenCalled();
  expect(f.onUnresolvedEvidence).not.toHaveBeenCalled();
});

it('refuses an unavailable secondary identity before disclosing receipt lookups', async () => {
  const f = await fixture();
  const methods: string[] = [];
  f.secondary.intercept = (method) => {
    methods.push(method);
    if (method === 'eth_chainId') throw new Error('offline');
    return undefined;
  };
  await expect(f.run()).rejects.toMatchObject({ code: 'RPC_FAILURE' });
  expect(methods).not.toContain('eth_getTransactionReceipt');
  f.expectHeld();
  expect(f.onPageMatches).not.toHaveBeenCalled();
  expect(f.onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(f.cursor.nextBlock);
});

it('does not downgrade an explicit chain mismatch during anchor corroboration to a temporary discrepancy', async () => {
  const f = await fixture();
  f.secondary.intercept = (method, args) => {
    if (isAnchor(method, args)) {
      throw new ChainAdapterError('CHAIN_MISMATCH', 'secondary changed chain');
    }
    return undefined;
  };
  await expect(f.run()).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  f.expectHeld();
  expect(f.onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(f.cursor.nextBlock);
});

it.each(['missing', 'aborted'])('quarantines observed payments if a single provider switches chain and the anchor is %s', async (mode) => {
  const f = await fixture(false);
  let switched = false;
  f.primary.intercept = (method, args) => {
    if (isAnchor(method, args)) {
      switched = true;
      if (mode === 'missing') return null;
      throw new ChainAdapterError('ABORTED', 'anchor interrupted');
    }
    if (switched && method === 'eth_chainId') return '0x1';
    return undefined;
  };
  await expect(f.run()).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
  expect(f.onPageMatches).toHaveBeenCalledOnce();
  f.expectHeld();
  expect(f.onUnresolvedEvidence).toHaveBeenCalledExactlyOnceWith(f.cursor.nextBlock);
});
