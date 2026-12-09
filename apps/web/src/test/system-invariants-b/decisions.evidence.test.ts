/**
 * GP-SYSTEM-INVARIANTS-B, second review: executable evidence for two facts that both reviews of the escalated
 * boundaries rely on (docs/handoffs/GP-SYSTEM-INVARIANTS/SECOND_REVIEW.md and FABLE_RESOLUTION.md). Test-only.
 *
 * Both tests pass on origin/main and describe behaviour that must stay, so neither flips with a fix:
 * - P2-A: the 60 s buffer-quote TTL (spec 13) is enforced AFTER the wallet disclosure wait, immediately before the send.
 * - P6 Q1: a finalized unverified record below a fresh scan's start is neither credited nor dropped, and the next
 *          resumed run asks to revisit its block.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routerNet } from '@ghostpay/chain-adapters';
import { buildFinal, createPayContext, quoteBuffer, reviewInvoice } from '../../lib/pay';
import { sendPayment } from '../../lib/payExec';
import type { ReconciliationRecord } from '../../lib/reconciliationLedger';
import { registrationFromInvoice } from '../../lib/reconciliationMatch';
import { NOW as LEDGER_NOW, testInvoice } from '../../lib/reconciliationMatch.testutil';
import { ReconciliationVault, type ReconciliationVaultStore } from '../../lib/reconciliationVault';
import { clearSession } from '../../lib/session';
import type { WalletSession } from '../../lib/wallet';
import { WalletDisclosureController } from '../../lib/walletDisclosure';
import { fakeManifest } from '../fakeManifest';
import { NOW, USDC_84532 } from '../invoiceFixtures';
import { stubJournalWindow } from '../locks';
import {
  createControllableWallet,
  createSyntheticRpc,
  createSyntheticSettlementFixture,
  flushMicrotasks,
  installDualClock,
  SYNTHETIC_PAYER,
} from '../system-invariants/harness';

describe('GP-SYSTEM-INVARIANTS-B second review: evidence', () => {
  let restoreClock: (() => void) | undefined;

  afterEach(() => {
    restoreClock?.();
    restoreClock = undefined;
    clearSession();
    vi.unstubAllGlobals();
  });

  it('P2-A: a disclosure wait that outlives the 60 s buffer-quote TTL sends nothing', async () => {
    const clk = installDualClock(NOW * 1000, 10_000);
    restoreClock = () => { clk.restore(); };
    stubJournalWindow(vi.stubGlobal);

    const fixture = await createSyntheticSettlementFixture({ token: USDC_84532, tokenAmount: '100', feePolicy: 'seller_pays' });
    const review = reviewInvoice(fixture.parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) });
    const synth = createSyntheticRpc({ chainId: 84532, gasPriceWei: 1_000_000_000n });
    const ctx = await createPayContext(review, synth.rpc, { nowSeconds: NOW });
    const built = buildFinal(ctx, { nowSeconds: NOW, buffer: await quoteBuffer(synth.rpc, NOW) });

    const wallet = createControllableWallet();
    const ctrl = new WalletDisclosureController();
    const unmount = ctrl.mount();
    ctrl.allowPresentation(true);
    const session: WalletSession = {
      wallet: { id: 'mock', name: 'Mock', kind: 'eip6963', provider: wallet },
      account: SYNTHETIC_PAYER,
      chainId: 84532,
      disclosure: ctrl.request,
    };

    const sendP = sendPayment(session, ctx, built, { rpc: synth.rpc, nowSeconds: () => clk.nowSeconds(), sleep: () => Promise.resolve() }, () => undefined);
    const outcome = sendP.then(() => 'sent', (e: unknown) => e);
    for (let i = 0; i < 20 && ctrl.getSnapshot() === undefined; i++) await flushMicrotasks(2);
    const pending = ctrl.getSnapshot();
    expect(pending).toBeDefined();

    // The user takes 60 s to approve: the quote's TTL (quotedAt + 60) has passed when the approval arrives.
    clk.advance(60_000, 60_000);
    ctrl.approve(pending!);

    const result = await outcome;
    expect(result).not.toBe('sent');
    expect((result as { translation?: { key?: string } }).translation?.key).toBe('error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent');
    expect(wallet.sendCount()).toBe(0);
    unmount();
  });

  it('P6 Q1: a finalized unverified record below a fresh scan start is kept uncredited and revisited by the next resumed run', async () => {
    class Store implements ReconciliationVaultStore {
      readonly data = new Map<string, string>();
      read(key: string): Promise<string | null> { return Promise.resolve(this.data.get(key) ?? null); }
      compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
        guard();
        if ((this.data.get(key) ?? null) !== expected) return Promise.resolve(false);
        this.data.set(key, next);
        return Promise.resolve(true);
      }
    }
    const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
    const blockHash = `0x${(300 + 0xa000).toString(16).padStart(64, '0')}`;
    const tx = `0x${(1).toString(16).padStart(64, '0')}`;
    const stealth = `0x${'d'.repeat(40)}`;
    const invoice = registrationFromInvoice(testInvoice(), 1);
    // A late payment awaiting the seller's decision: the kind of unlinked candidate the vault stores and replays (LATE-L1).
    const record: ReconciliationRecord = {
      version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, transactionHash: tx, blockHash, blockNumber: '300',
      blockTimestamp: String(invoice.expiresAt + 5), stealthAddress: stealth, logIndex: 0, asset: 'native',
      amountMinorUnits: routerNet(1_000_000n).toString(), viewTagMatched: true, recordedAt: (LEDGER_NOW + 60) * 1000,
      evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
      id: `${scope.sellerKeyId}:${String(scope.chainId)}:${tx}:${stealth}:${blockHash}:0`,
    };

    const vault = new ReconciliationVault(new Store(), scope, () => undefined, () => (LEDGER_NOW + 7200) * 1000);
    const statusOf = async (): Promise<string | undefined> => (await vault.read()).find((r) => r.id === record.id)?.evidenceStatus;
    await vault.unlock(new Uint8Array(32).fill(7));
    await vault.registerInvoice(invoice);
    await vault.observeInvoicePayments([record]);
    expect(await statusOf()).toBe('verified-at-scan');
    await vault.quarantineInvoicePayments(300n);

    const asks: number[] = [];
    const page = (from: number, resumed: boolean): Parameters<typeof vault.observeInvoicePayments>[2] => ({
      from: BigInt(from), through: BigInt(from + 50), finalizedThrough: BigInt(from + 45), resumed,
      canonicalHash: () => Promise.resolve(blockHash), retryFrom: (h) => { asks.push(Number(h)); },
    });

    // Fresh (non-resumed) scan that starts above the record: no retry is asked, so its checkpoint is not dragged back.
    await vault.observeInvoicePayments([], undefined, page(400, false));
    expect(asks).toEqual([]);
    expect(await statusOf()).toBe('unverified-at-scan');

    // The run that resumes from that checkpoint asks for block 300 again: the revisit is deferred by one run, not lost.
    await vault.observeInvoicePayments([], undefined, page(451, true));
    expect(asks).toEqual([300]);
    expect(await statusOf()).toBe('unverified-at-scan');
  }, 60_000);
});
