import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPaymentTx, routerSplit, type Address, type Hex } from '@ghostpay/chain-adapters';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import type { ParsedInvoice } from '@ghostpay/invoice-schema';
import { summarizeInvoicePayments } from '@ghostpay/ux-vault/portable';
import { stubJournalWindow } from '../test/locks';
import { KEYS, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { approveRouter, finalize, newSeller, scanSeller, signedInvoice } from './erc20Flow.testutil';
import { recordFromObservedMatch, type ReconciliationRecord } from './reconciliationLedger';
import { registrationFromInvoice } from './reconciliationMatch';
import { ReconciliationVault } from './reconciliationVault';
import { checkpointKeyId, type ScanMatch } from './scanClient';
import { clearSession, getSessionPublic, revealViewingKey } from './session';

// REC-P1-04 on a real local chain: the seller-side late-payment and reorg journeys previously ran only against a simulated
// chain and mocked RPC. Here the router, announcer and token are the compiled contracts, block times are real anvil block
// times, and the scan is the app's own scanner. The router stores no invoice identity, so a payment for the same asset and
// net from a client that ignores the invoice expiry is the realistic "late payment": it must never be credited
// automatically, and only an explicit seller decision on verified evidence may link it.
it('needs anvil and the compiled contracts when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out (run forge build)').toBe(true);
});

const GROSS = 100_000_000n;
const keyOf = (e: unknown): string | undefined => (e as { translation?: { key?: string } } | undefined)?.translation?.key;
async function refusal(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (error) { return error; }
  throw new Error('expected a refusal');
}

describe.skipIf(!erc20AnvilAvailable)('REC-P1-04 invoice expiry and late payments on a real local chain', () => {
  let local: LocalChain;
  beforeAll(async () => { local = await startLocalChain(); await approveRouter(local, KEYS.payer2, local.usdc, 10n ** 12n); }, 120_000);
  afterAll(() => { local?.stop(); });
  beforeEach(() => { stubJournalWindow(vi.stubGlobal); newSeller(); });
  afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

  const sellerKeyId = (): string => {
    const pub = getSessionPublic();
    if (pub === undefined) throw new Error('no seller session');
    return checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
  };
  async function openVault(): Promise<{ vault: ReconciliationVault; keyId: string; scope: { chainId: number; sellerKeyId: string } }> {
    const keyId = sellerKeyId();
    const data = new Map<string, string>();
    const vault = new ReconciliationVault({
      read: (key) => Promise.resolve(data.get(key) ?? null),
      compareAndSwap: (key, expected, next, guard) => { guard(); if ((data.get(key) ?? null) !== expected) return Promise.resolve(false); data.set(key, next); return Promise.resolve(true); },
    }, { chainId: local.chainId, sellerKeyId: keyId }, () => undefined);
    await vault.unlock(revealViewingKey());
    return { vault, keyId, scope: { chainId: local.chainId, sellerKeyId: keyId } };
  }
  /** Registers the invoice and feeds router matches through the vault exactly as the Scan view does. */
  async function observe(vault: ReconciliationVault, keyId: string, parsed: ParsedInvoice, matches: readonly ScanMatch[]): Promise<ReconciliationRecord[]> {
    await vault.registerInvoice(registrationFromInvoice(parsed.invoice));
    const records = matches.filter((m) => m.viaRouter && m.metadata !== undefined && m.announcement.transactionHash !== undefined).map((m) => recordFromObservedMatch(m, keyId));
    await vault.observeInvoicePayments(records);
    return records;
  }
  /** An invoice created at the chain's current time that expires one hour later (block-time terms). */
  async function freshInvoice(): Promise<{ parsed: ParsedInvoice; createdAt: number; expiresAt: number }> {
    const createdAt = await local.timestamp();
    const parsed = await signedInvoice(local, { expiryHours: 1 }, createdAt);
    expect(parsed.invoice.expiresAt).toBe(createdAt + 3600);
    return { parsed, createdAt, expiresAt: parsed.invoice.expiresAt };
  }
  /**
   * A router payment to the loaded seller with an explicit router deadline, mined in a block with timestamp `blockTime`.
   * Gas is fixed so no estimate (at an earlier timestamp) decides anything: the mined block alone is the evidence.
   */
  async function routerPaymentAt(blockTime: number, deadline: bigint): Promise<{ hash: Hex; status: string; blockNumber: bigint; stealth: Address }> {
    const built = buildPaymentTx({
      chain: local.chain, deployment: local.manifest, invoice: { chainId: local.chainId, token: local.usdc.toLowerCase() },
      payment: deriveStealthPayment(getSessionPublic()!.metaAddress), grossAmount: GROSS, deadline,
      findTokenFn: (_c, address) => ({ chainId: local.chainId, address, symbol: 'USDC', decimals: 6, permit: false }) as never,
    });
    await local.raw('evm_setNextBlockTimestamp', [blockTime]);
    const hash = await local.send(KEYS.payer2, { to: built.tx.to, data: built.tx.data, value: built.tx.value, gas: 1_000_000n });
    let receipt: { status: string; blockNumber: string } | null = null;
    for (let i = 0; i < 100 && receipt === null; i += 1) {
      receipt = await local.raw('eth_getTransactionReceipt', [hash]) as { status: string; blockNumber: string } | null;
      if (receipt === null) await new Promise((r) => setTimeout(r, 20));
    }
    if (receipt === null) throw new Error('the payment was not mined');
    const block = await local.raw('eth_getBlockByNumber', [receipt.blockNumber, false]) as { timestamp: string };
    expect(Number(BigInt(block.timestamp))).toBe(blockTime);
    return { hash, status: receipt.status, blockNumber: BigInt(receipt.blockNumber), stealth: built.preview.stealth };
  }

  it('the app-bounded router deadline cannot be mined at expiresAt: the payment reverts, moves nothing and leaves the invoice unpaid', async () => {
    const { parsed, expiresAt } = await freshInvoice();
    const registered = registrationFromInvoice(parsed.invoice);
    // The latest deadline the app ever names is expiresAt - 1 (pay.ts lastPayableSecond); the block lands at expiresAt.
    const before = await local.balanceOf(local.usdc, local.router);
    const paid = await routerPaymentAt(expiresAt, BigInt(expiresAt - 1));
    expect(paid.status).toBe('0x0');
    expect(await local.balanceOf(local.usdc, paid.stealth)).toBe(0n);
    expect(await local.balanceOf(local.usdc, local.router)).toBe(before);
    await finalize(local);
    const matches = (await scanSeller(local)).filter((m) => m.announcement.transactionHash?.toLowerCase() === paid.hash.toLowerCase());
    expect(matches).toEqual([]);
    const { vault, keyId, scope } = await openVault();
    await observe(vault, keyId, parsed, matches);
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('unlinked');
  });

  it('the last payable second (expiresAt - 1) is still on time: one exact proposal from real block time', async () => {
    const { parsed, expiresAt } = await freshInvoice();
    const registered = registrationFromInvoice(parsed.invoice);
    const paid = await routerPaymentAt(expiresAt - 1, BigInt(expiresAt - 1));
    expect(paid.status).toBe('0x1');
    expect(await local.balanceOf(local.usdc, paid.stealth)).toBe(routerSplit(GROSS).net);
    await finalize(local);
    const matches = (await scanSeller(local)).filter((m) => m.announcement.transactionHash?.toLowerCase() === paid.hash.toLowerCase());
    expect(matches).toHaveLength(1);
    expect(matches[0]?.receipt).toBe('verified');
    expect(matches[0]?.announcement.blockTimestamp).toBe(String(expiresAt - 1));
    const { vault, keyId, scope } = await openVault();
    const records = await observe(vault, keyId, parsed, matches);
    expect([...(await vault.proposals(records)).values()].map((p) => p.kind)).toEqual(['exact']);
    await vault.confirmProposal(records[0]!, registered.invoiceDigest, { current: records });
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('equal');
  });

  /** A client that ignores the invoice expiry pays the exact net in a block at `expiresAt`; returns the scan records. */
  async function latePayment(): Promise<{ parsed: ParsedInvoice; registered: ReturnType<typeof registrationFromInvoice>; paid: Awaited<ReturnType<typeof routerPaymentAt>>; expiresAt: number }> {
    const { parsed, expiresAt } = await freshInvoice();
    const paid = await routerPaymentAt(expiresAt, BigInt(expiresAt + 600));
    expect(paid.status).toBe('0x1');
    expect(await local.balanceOf(local.usdc, paid.stealth)).toBe(routerSplit(GROSS).net);
    return { parsed, registered: registrationFromInvoice(parsed.invoice), paid, expiresAt };
  }
  const only = async (hash: Hex): Promise<ScanMatch[]> => (await scanSeller(local)).filter((m) => m.announcement.transactionHash?.toLowerCase() === hash.toLowerCase());

  it('a payment mined at expiresAt is a late observation: never exact, never auto-saved, linked only by an explicit late acceptance on verified evidence', async () => {
    const { parsed, registered, paid, expiresAt } = await latePayment();
    const { vault, keyId, scope } = await openVault();

    // Pending evidence: recorded, never proposed, and a late acceptance on it is refused.
    const early = await only(paid.hash);
    expect(early.map((m) => m.receipt)).toEqual(['pending']);
    const pending = await observe(vault, keyId, parsed, early);
    expect([...(await vault.proposals(pending)).values()].map((p) => p.kind)).toEqual(['none']);
    expect(await refusal(vault.confirmProposal(pending[0]!, registered.invoiceDigest, { current: pending, acceptLate: true }))).toBeDefined();
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('unlinked');

    await finalize(local);
    const matches = await only(paid.hash);
    expect(matches[0]).toMatchObject({ receipt: 'verified', viaRouter: true });
    expect(matches[0]?.announcement.blockTimestamp).toBe(String(expiresAt));
    const records = await observe(vault, keyId, parsed, matches);
    const proposal = [...(await vault.proposals(records)).values()];
    expect(proposal).toHaveLength(1);
    expect(proposal[0]).toMatchObject({ kind: 'ambiguous', reason: 'late-observation' });
    expect((proposal[0] as { candidates: readonly { invoiceDigest: string }[] }).candidates.map((c) => c.invoiceDigest)).toEqual([registered.invoiceDigest]);
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('unlinked');

    // Neither a direct save with the digest nor an ordinary confirmation may link it.
    expect(keyOf(await refusal(vault.save({ ...records[0]!, invoiceDigest: registered.invoiceDigest }))))
      .toBe('error.reconciliationVault.thisPaymentNoLongerHasASingleExactInvoiceMatch');
    expect(await refusal(vault.confirmProposal(records[0]!, registered.invoiceDigest, { current: records }))).toBeDefined();
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('unlinked');

    // The explicit seller decision on fresh, verified evidence links it and records when the decision was made.
    await vault.confirmProposal(records[0]!, registered.invoiceDigest, { current: records, acceptLate: true });
    const saved = (await vault.read()).filter((r) => r.transactionHash.toLowerCase() === paid.hash.toLowerCase());
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ invoiceDigest: registered.invoiceDigest, blockTimestamp: String(expiresAt) });
    expect(typeof (saved[0] as { lateAcceptedAt?: number }).lateAcceptedAt).toBe('number');
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('equal');

    // A rescan of the same chain evidence does not credit the invoice twice.
    await vault.observeInvoicePayments((await only(paid.hash)).map((m) => recordFromObservedMatch(m, keyId)));
    expect(summarizeInvoicePayments(registered, await vault.read(), scope)).toMatchObject({ kind: 'equal', observationCount: 1 });
  });

  it('a reorg that removes an accepted late payment invalidates it: the invoice is unpaid again and the original decision stays as history', async () => {
    const snapshot = await local.raw('evm_snapshot', []) as string;
    const { parsed, registered, paid } = await latePayment();
    await finalize(local);
    const matches = await only(paid.hash);
    const { vault, keyId, scope } = await openVault();
    const records = await observe(vault, keyId, parsed, matches);
    await vault.confirmProposal(records[0]!, registered.invoiceDigest, { current: records, acceptLate: true });
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('equal');
    const replacedHash = (await local.raw('eth_getBlockByNumber', [`0x${paid.blockNumber.toString(16)}`, false]) as { hash: string }).hash;

    // Replace the payment block and its descendants with a longer chain that does not contain the payment.
    expect(await local.raw('evm_revert', [snapshot])).toBe(true);
    await local.mine(local.chain.finalityDepth + 3);
    const canonicalHash = async (height: bigint): Promise<string> =>
      (await local.raw('eth_getBlockByNumber', [`0x${height.toString(16)}`, false]) as { hash: string }).hash;
    expect(await canonicalHash(paid.blockNumber)).not.toBe(replacedHash);
    expect(await local.raw('eth_getTransactionReceipt', [paid.hash])).toBeNull();
    expect(await only(paid.hash)).toEqual([]);

    // The Scan view's reorg path: tombstone this run's observations from the replaced height against canonical hashes.
    await vault.invalidateFrom(paid.blockNumber, records, canonicalHash);
    const after = (await vault.read()).filter((r) => r.transactionHash.toLowerCase() === paid.hash.toLowerCase());
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((r) => r.evidenceStatus === 'invalidated-after-reorg')).toBe(true);
    expect(after.some((r) => (r as { lateAcceptedAt?: number }).lateAcceptedAt !== undefined)).toBe(true);
    expect(summarizeInvoicePayments(registered, await vault.read(), scope).kind).toBe('unlinked');
    expect([...(await vault.proposals([])).values()].every((p) => p.kind !== 'exact')).toBe(true);
  });
});
