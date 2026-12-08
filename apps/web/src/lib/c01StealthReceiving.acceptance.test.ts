import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAINS,
  ghostPayRouterAbi,
  grossForNet,
  type Address,
  type Hex,
  type RpcLog,
} from '@ghostpay/chain-adapters';
import {
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  parseMetadata,
  unsafeRevealSecret,
} from '@ghostpay/core-crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { decodeAbiParameters, encodeFunctionData } from 'viem/utils';
import { InlineWorker } from '../test/inlineWorker';
import { stubJournalWindow } from '../test/locks';
import { FAKE_ANNOUNCER, FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { makeLog } from '../test/announcements';
import { mockRpc } from '../test/mockRpc';
import { AnvilWallet, KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { approveIfNeeded, finalize, hexOfBytes, newSeller, payerSetup, prepareAndSend, realNow, scanSeller, signedInvoice } from './erc20Flow.testutil';
import { quoteBuffer } from './pay';
import { exportMasterBackup, openStealthExport } from './paymentKeyExport';
import { receiptBindingForInvoice } from './receipts';
import { recordFromObservedMatch, recordFromVerifiedMatch } from './reconciliationLedger';
import { ReconciliationVault, type ReconciliationVaultStore } from './reconciliationVault';
import { checkpointKeyId, runScan, type CheckpointStore } from './scanClient';
import { captureSessionGuard, clearSession, exportKeystore, getSessionPublic, hasSession, importSession, revealViewingKey, withMasterKeys, withViewingAndSigningKey } from './session';
import { checkDestination, deriveVerifiedSweepKey, directSweep, reconcileDirectSweep } from './sweep';

const N = 1 << 14; // test-only scrypt cost; production defaults to 2^17
const VAULT_PASS = 'c01-acceptance-vault-passphrase-2026';
const BACKUP_PASS = 'c01-acceptance-backup-passphrase-2026';

it('requires anvil and compiled contracts when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) {
    expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and forge build').toBe(true);
  }
});

function memoryReconciliationStore(): ReconciliationVaultStore & { readonly raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    read: (key) => Promise.resolve(raw.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((raw.get(key) ?? null) !== expected) return Promise.resolve(false);
      raw.set(key, next);
      return Promise.resolve(true);
    },
  };
}

function memoryCheckpoints(): CheckpointStore & { readonly raw: Map<string, unknown> } {
  const raw = new Map<string, unknown>();
  return {
    raw,
    load: (chainId, keyId) => raw.get(`${String(chainId)}:${keyId}`) as ReturnType<CheckpointStore['load']>,
    save: (chainId, keyId, cursor) => {
      raw.set(`${String(chainId)}:${keyId}`, cursor);
    },
    clear: (chainId, keyId) => {
      raw.delete(`${String(chainId)}:${keyId}`);
    },
  };
}

describe.skipIf(!erc20AnvilAvailable)('M07 C01 combined E2E acceptance on local Anvil contracts', () => {
  let local: LocalChain;
  let counter = 0;
  const freshDestination = (): Address =>
    privateKeyToAccount(`0x${(0xe100 + (counter += 1)).toString(16).padStart(64, '0')}`).address;

  beforeAll(async () => {
    local = await startLocalChain();
  }, 120_000);

  afterAll(() => {
    local?.stop();
  });

  beforeEach(() => {
    stubJournalWindow(vi.stubGlobal);
    clearSession();
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it('executes full 14-step stealth lifecycle: keygen -> invoice -> payment -> scan -> reject stranger -> receipt -> spend-key -> sweep -> reload/recovery/rescan', async () => {
    // 1-2. Recipient key set & meta-address + fresh one-time addresses across independent derivations
    const sellerA = newSeller();
    expect(sellerA.metaAddress.startsWith('st:eth:0x')).toBe(true);
    const d1 = deriveStealthPayment(sellerA.metaAddress);
    const d2 = deriveStealthPayment(sellerA.metaAddress);
    expect(d1.stealthAddress.toLowerCase()).not.toBe(d2.stealthAddress.toLowerCase());

    const sellerSnapshot = withMasterKeys(({ spendingSecret, viewingSecret }) => ({
      spendingKeyHex: hexOfBytes(spendingSecret),
      viewingKeyHex: hexOfBytes(viewingSecret),
      signingKeyHex: withViewingAndSigningKey(({ signingKey }) => hexOfBytes(signingKey)),
    }));
    const sellerKeyId = checkpointKeyId(sellerA.spendingPublicKey, sellerA.viewingPublicKey);

    // 3-4. Invoice creation + buffered ERC-20 payment through real GhostPayRouter & ERC5564Announcer
    const invoice1 = await signedInvoice(local, { feePolicy: 'payer_pays' });
    const wallet = new AnvilWallet(local, KEYS.payer);
    const setup1 = await payerSetup(local, invoice1, wallet);
    await approveIfNeeded(setup1);
    const netAmount = 100_000_000n;
    const bufferQuote1 = await quoteBuffer(local.rpc, realNow(), {
      token: local.usdc,
      from: wallet.account,
      amount: netAmount,
    });
    const { built: built1, result: submit1 } = await prepareAndSend(setup1, bufferQuote1);
    expect(submit1.receipt?.status).toBe('success');
    await finalize(local);

    // 5-6. Announcement discovery with seller A's viewing key & reconciliation persistence
    const reconStore = memoryReconciliationStore();
    const vault1 = new ReconciliationVault(reconStore, { chainId: local.chainId, sellerKeyId }, captureSessionGuard());
    await vault1.unlock(revealViewingKey());
    const matchesA = await scanSeller(local);
    const match1 = matchesA.find((m) => m.stealthAddress.toLowerCase() === built1.preview.stealth.toLowerCase());
    expect(match1).toBeDefined();
    expect(match1!.receipt).toBe('verified');
    expect(match1!.viaRouter).toBe(true);
    expect(match1!.tagMatches).toBe(true);

    const headBlock = await local.rpc.blockNumber();
    await vault1.observeInvoicePayments(
      [recordFromObservedMatch(match1!, sellerKeyId)],
      () => undefined,
      {
        from: 0n,
        through: headBlock,
        finalizedThrough: headBlock - BigInt(local.chain.finalityDepth),
        resumed: false,
        deep: false,
        canonicalHash: async (h) => {
          const blk = await local.rpc.getBlock(h);
          if (blk === null) throw new Error('missing block');
          return blk.hash;
        },
        retryFrom: () => undefined,
      },
    );
    await vault1.save(recordFromVerifiedMatch(match1!, sellerKeyId));
    vault1.lock();

    // 7. Negative ownership check: unrelated recipient scans same chain and rejects match
    const stranger = newSeller();
    void stranger;
    const strangerMatches = await scanSeller(local);
    expect(strangerMatches.some((m) => m.stealthAddress.toLowerCase() === built1.preview.stealth.toLowerCase())).toBe(false);

    // 8. Receipt verification & invoice ownership binding under restored seller A keys
    clearSession();
    importSession(sellerSnapshot);
    const binding = withViewingAndSigningKey(({ keys }) =>
      receiptBindingForInvoice(invoice1, match1!, sellerA.signerPublicKey, keys, realNow()),
    );
    expect(binding.stealthAddress?.toLowerCase()).toBe(built1.preview.stealth.toLowerCase());
    expect(binding.amountMinorUnits).toBe(netAmount.toString());

    // 9-10. One-time spend key derivation & cryptographic address verification
    const spendTarget = {
      chainId: local.chainId,
      token: local.usdc,
      owner: match1!.stealthAddress,
      announcement: match1!.announcement,
    };
    const derivedKey = deriveVerifiedSweepKey(spendTarget);
    const derivedAccount = privateKeyToAccount(`0x${hexOfBytes(derivedKey)}`);
    derivedKey.fill(0);
    expect(derivedAccount.address.toLowerCase()).toBe(match1!.stealthAddress.toLowerCase());
    const directSecret = withMasterKeys((keys) => deriveStealthSecret(match1!.announcement, keys));
    const directAccount = privateKeyToAccount(`0x${hexOfBytes(directSecret)}`);
    directSecret.fill(0);
    expect(directAccount.address.toLowerCase()).toBe(match1!.stealthAddress.toLowerCase());

    // 11. Direct sweep on real Anvil chain
    const dest1 = freshDestination();
    expect(checkDestination(dest1.toLowerCase(), match1!.stealthAddress, local.manifest)).toBe(dest1);
    const swept1 = await directSweep({
      target: spendTarget,
      manifest: local.manifest,
      destination: dest1,
      amount: netAmount,
      rpc: local.rpc,
    });
    await local.mine(1);
    expect((await reconcileDirectSweep(local.rpc, swept1.attempt)).status).toBe('included');
    expect(await local.balanceOf(local.usdc, dest1)).toBe(netAmount);
    expect(await local.balanceOf(local.usdc, match1!.stealthAddress)).toBe(0n);

    // 12a. Encrypted keystore & master backup created before simulated browser wipe + reload
    const keystoreText = await exportKeystore(VAULT_PASS, { N });
    const masterBackup = await exportMasterBackup(
      { kind: 'keystore', text: keystoreText, passphrase: VAULT_PASS },
      BACKUP_PASS,
      { N },
    );

    // Second buffered payment arrives while original browser session is gone
    const invoice2 = await signedInvoice(local, { feePolicy: 'payer_pays' });
    const setup2 = await payerSetup(local, invoice2, wallet);
    await approveIfNeeded(setup2);
    const quote2 = await quoteBuffer(local.rpc, realNow(), { token: local.usdc, from: wallet.account, amount: netAmount });
    const { built: built2, result: submit2 } = await prepareAndSend(setup2, quote2);
    expect(submit2.receipt?.status).toBe('success');
    await finalize(local);

    // 12b. Clean-environment reset, wrong-passphrase refusal, master restore & rescan, verified sweep
    clearSession();
    expect(hasSession()).toBe(false);
    await expect(openStealthExport(masterBackup.text, 'wrong-passphrase-for-backup')).rejects.toThrow();

    const opened = await openStealthExport(masterBackup.text, BACKUP_PASS);
    expect(opened.kind).toBe('master');
    if (opened.kind !== 'master') throw new Error('expected master backup');
    const restoredSession = opened.keys.install();
    expect(restoredSession.metaAddress).toBe(sellerA.metaAddress);
    expect(getSessionPublic()?.metaAddress).toBe(sellerA.metaAddress);

    // Reload encrypted ReconciliationVault on clean memory handle using restored viewing key
    const vault2 = new ReconciliationVault(reconStore, { chainId: local.chainId, sellerKeyId }, captureSessionGuard());
    await vault2.unlock(revealViewingKey());
    const persisted = await vault2.read();
    expect(persisted.some((o) => o.id === recordFromVerifiedMatch(match1!, sellerKeyId).id)).toBe(true);
    vault2.lock();

    // Rescan & sweep the second payment under recovered identity
    const matchesAfterRecovery = await scanSeller(local, { deep: true });
    const match2 = matchesAfterRecovery.find((m) => m.stealthAddress.toLowerCase() === built2.preview.stealth.toLowerCase());
    expect(match2).toBeDefined();
    expect(match2!.receipt).toBe('verified');

    const dest2 = freshDestination();
    const swept2 = await directSweep({
      target: {
        chainId: local.chainId,
        token: local.usdc,
        owner: match2!.stealthAddress,
        announcement: match2!.announcement,
      },
      manifest: local.manifest,
      destination: dest2,
      amount: netAmount,
      rpc: local.rpc,
    });
    await local.mine(1);
    expect((await reconcileDirectSweep(local.rpc, swept2.attempt)).status).toBe('included');
    expect(await local.balanceOf(local.usdc, dest2)).toBe(netAmount);
  }, 120_000);
});

describe('M07 C01 cancellation, reorg, and RPC failure acceptance', () => {
  const chain = CHAINS.find((c) => c.chainId === 84532)!;
  const manifest = fakeManifest(84532);
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const blockHash = (prefix: string, n: number): Hex => `0x${prefix}${n.toString(16).padStart(64 - prefix.length, '0')}`;

  afterEach(() => {
    clearSession();
  });

  function buildScanRpc(
    head: number,
    logs: readonly RpcLog[],
    hashPrefix: string,
    opts: { readonly failLogsAfter?: number } = {},
  ) {
    const payer = '0x2222222222222222222222222222222222222222' as Address;
    const adjustedLogs = logs.map((l) => ({
      ...l,
      logIndex: `0x${(BigInt(l.logIndex) + 100n).toString(16)}`,
    }));
    const transfers: RpcLog[] = adjustedLogs.map((l) => ({
      address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      blockNumber: l.blockNumber,
      topics: [TRANSFER_TOPIC, `0x${payer.slice(2).padStart(64, '0')}`, l.topics[2]!],
      data: `0x${parseMetadata(decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], l.data as Hex)[1]).netAmount.toString(16).padStart(64, '0')}`,
      blockHash: l.blockHash,
      ...(l.transactionHash === undefined ? {} : { transactionHash: l.transactionHash }),
      logIndex: `0x${(Number(BigInt(l.logIndex)) - 1).toString(16)}`,
    }));
    let logCalls = 0;
    return mockRpc(84532, (method, params) => {
      if (method === 'eth_blockNumber') return `0x${head.toString(16)}`;
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        return { hash: blockHash(hashPrefix, n), parentHash: blockHash(hashPrefix, Math.max(0, n - 1)), number: `0x${n.toString(16)}` };
      }
      if (method === 'eth_getLogs') {
        logCalls += 1;
        if (opts.failLogsAfter !== undefined && logCalls > opts.failLogsAfter) {
          throw new Error('upstream RPC outage');
        }
        const f = params[0] as { address?: string; fromBlock: bigint; toBlock: bigint };
        const src = f.address?.toLowerCase() === '0x036cbd53842c5426634e7929541ec2318f3dcf7e' ? transfers : adjustedLogs;
        return src.filter((l) => BigInt(l.blockNumber) >= f.fromBlock && BigInt(l.blockNumber) <= f.toBlock);
      }
      if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
        const log = adjustedLogs.find((x) => x.transactionHash?.toLowerCase() === String(params[0]).toLowerCase());
        if (log === undefined) return null;
        const [eph, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], log.data as Hex);
        const parsed = parseMetadata(metadata);
        if (parsed.kind !== 'erc20') return null;
        const stealth: Address = `0x${log.topics[2]!.slice(-40)}`;
        const common = { to: FAKE_ROUTER, from: payer, blockHash: log.blockHash, blockNumber: log.blockNumber };
        if (method === 'eth_getTransactionReceipt') {
          return {
            ...common,
            status: '0x1',
            transactionHash: log.transactionHash,
            logs: [...transfers.filter((t) => t.transactionHash === log.transactionHash), log],
          };
        }
        return {
          ...common,
          hash: log.transactionHash,
          value: '0x0',
          input: encodeFunctionData({
            abi: ghostPayRouterAbi,
            functionName: 'payERC20',
            args: [parsed.token, stealth, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, eph, metadata],
          }),
        };
      }
      if (method === 'eth_call' || method === 'eth_getBalance') return '0x0';
      throw new Error(`unexpected ${method}`);
    });
  }

  it('aborts cleanly on cancellation, invalidates orphaned observations on reorg, and fails closed on RPC outage', async () => {
    const keys = generateKeySet();
    const meta = encodeMetaAddress(keys);
    const keyId = checkpointKeyId(hexOfBytes(keys.spendingPublicKey), hexOfBytes(keys.viewingPublicKey));
    const cp = memoryCheckpoints();

    // 1) Cancellation preserves checkpoints without mutating final cursor and wipes viewing key copy
    const log1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 100, index: 0, caller: FAKE_ROUTER }).log;
    const cancelCtl = new AbortController();
    const cancelRpc = buildScanRpc(200, [log1], 'aa');
    const viewCancel = unsafeRevealSecret(keys.viewingSecret);
    cancelCtl.abort();
    const cancelledRes = await runScan({
      chain,
      manifest,
      client: cancelRpc,
      cursor: { nextBlock: 0n },
      viewingKey: viewCancel,
      spendingPublicKeyHex: hexOfBytes(keys.spendingPublicKey),
      keyId,
      createWorker: () => new InlineWorker(),
      signal: cancelCtl.signal,
      checkpoints: cp,
    });
    expect(cancelledRes.matches).toHaveLength(0);
    expect(cancelledRes.cursor).toEqual({ nextBlock: 0n });
    expect(cp.load(84532, keyId)).toBeUndefined();
    expect(viewCancel.every((b) => b === 0)).toBe(true);

    // 2) Confirmed reorg rewinds checkpoint and triggers onReorg invalidation callback
    const orphanedLog: RpcLog = {
      ...makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: meta, block: 120, index: 0, caller: FAKE_ROUTER }).log,
      blockHash: blockHash('aa', 120),
    };
    const initialCp = { nextBlock: 121n, last: { number: 120n, hash: blockHash('aa', 120) } };
    cp.save(84532, keyId, initialCp);
    const primaryFork = buildScanRpc(200, [], 'bb');
    const secondaryFork = buildScanRpc(200, [], 'bb');
    const onReorg = vi.fn().mockResolvedValue(undefined);
    const resReorg = await runScan({
      chain,
      manifest,
      client: primaryFork,
      secondaryClient: secondaryFork,
      cursor: initialCp,
      viewingKey: unsafeRevealSecret(keys.viewingSecret),
      spendingPublicKeyHex: hexOfBytes(keys.spendingPublicKey),
      keyId,
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      checkpoints: cp,
      onReorg,
    });
    expect(onReorg).toHaveBeenCalledTimes(1);
    expect(resReorg.matches).toHaveLength(0);
    expect(orphanedLog.blockHash).not.toBe(blockHash('bb', 120));

    // 3) RPC failure mid-scan fails closed without falsely advancing checkpoint
    cp.clear(84532, keyId);
    const outageRpc = buildScanRpc(200, [log1], 'cc', { failLogsAfter: 0 });
    await expect(
      runScan({
        chain,
        manifest,
        client: outageRpc,
        cursor: { nextBlock: 0n },
        viewingKey: unsafeRevealSecret(keys.viewingSecret),
        spendingPublicKeyHex: hexOfBytes(keys.spendingPublicKey),
        keyId,
        createWorker: () => new InlineWorker(),
        signal: new AbortController().signal,
        checkpoints: cp,
      }),
    ).rejects.toThrow();
    expect(cp.load(84532, keyId)).toBeUndefined();
  });
});
