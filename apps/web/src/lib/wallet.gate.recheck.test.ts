// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockWallet } from '../test/mockWallet';
import { attemptTxDigest, beginAttempt, readAttempts, withAttemptJournal } from './duplicateAttemptJournal';
import { UserFacingError } from './errors';
import { createBrowserPorts } from './journalBackup/browserPorts';
import { PAYMENT_GATE_FLAG } from './journalBackup/enforcement';
import { installPaymentBackupGate } from './journalBackup/installGate';
import { ACK_TTL_MS } from './journalBackup/policy';
import { createJournalBackupService, type JournalBackupService } from './journalBackup/service';
import { connectWallet, sendViaWallet, type TxRequest, type WalletInfo, type WalletSession } from './wallet';
import { WalletDisclosureController } from './walletDisclosure';

// Real wallet module, real browser journal and real browser ports in jsdom, with a fake clock injected into the backup
// service. jsdom is not Tor Browser: this proves ordering and fail-closed behaviour, nothing about a browser.
const PASS = 'correct horse battery staple 9';
const ON = { [PAYMENT_GATE_FLAG]: 'enforce' };
const START = 1_800_000_000_000;
const tx: TxRequest = { to: `0x${'1'.repeat(40)}`, data: '0x', value: 0n };
const info = (provider: WalletInfo['provider']): WalletInfo => ({ id: 'mock', name: 'Mock', kind: 'injected', provider });
const payment = { kind: 'payment', scope: 'invoice' } as const;

let clock = START;
let uninstall: (() => void) | undefined;
beforeAll(() => { vi.setConfig({ testTimeout: 90_000 }); });
beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); clock = START; });
afterEach(() => { uninstall?.(); uninstall = undefined; vi.restoreAllMocks(); });

const clockedService = (): JournalBackupService => createJournalBackupService({ ...createBrowserPorts(), now: () => clock });

interface Setup { readonly wallet: MockWallet; readonly session: WalletSession; readonly controller: WalletDisclosureController }
async function setup(): Promise<Setup> {
  const controller = new WalletDisclosureController();
  controller.mount();
  controller.allowPresentation(true);
  const wallet = new MockWallet();
  const session: WalletSession = { ...await connectWallet(info(wallet), 84532), disclosure: controller.request };
  wallet.calls.length = 0;
  return { wallet, session, controller };
}
/** Waits until the early safeguard has passed and the approval prompt is open: the window the finding is about. */
async function atApprovalPrompt(controller: WalletDisclosureController): Promise<void> {
  await vi.waitFor(() => { expect(controller.getSnapshot()).toBeDefined(); });
}
const refusalKey = (error: unknown): string | undefined => (error instanceof UserFacingError ? error.translation?.key : undefined);
const sentTransactions = (wallet: MockWallet): number => wallet.calls.filter((call) => call.method === 'eth_sendTransaction').length;

describe('the payment backup gate is checked again under the journal lock (F-W2-01)', () => {
  it('sends when nothing changes while the approval prompt is open (control: the early check alone passes here)', async () => {
    const service = clockedService();
    uninstall = installPaymentBackupGate({ env: ON, service });
    await service.acknowledge();
    const { wallet, session, controller } = await setup();
    const sending = sendViaWallet(session, tx, undefined, payment);
    await atApprovalPrompt(controller);
    clock += ACK_TTL_MS - 60_000;
    controller.approve(controller.getSnapshot()!);
    await expect(sending).resolves.toMatch(/^0x/);
    expect(sentTransactions(wallet)).toBe(1);
    expect(readAttempts()).toEqual([expect.objectContaining({ kind: 'payment', status: 'submitted' })]);
  });

  it('refuses a payment whose acknowledgement expired while the approval prompt was open', async () => {
    const service = clockedService();
    uninstall = installPaymentBackupGate({ env: ON, service });
    await service.acknowledge();
    const { wallet, session, controller } = await setup();
    const sending = sendViaWallet(session, tx, undefined, payment).catch((error: unknown) => error);
    await atApprovalPrompt(controller);
    clock += ACK_TTL_MS + 1;
    controller.approve(controller.getSnapshot()!);
    expect(refusalKey(await sending)).toBe('journalBackup.gate.backupRequired');
    expect(sentTransactions(wallet)).toBe(0);
    expect(wallet.sent).toBeUndefined();
    expect(readAttempts()).toEqual([]);
  });

  it('refuses when the journal changed in another tab after the backup, while the approval prompt was open', async () => {
    const service = clockedService();
    uninstall = installPaymentBackupGate({ env: ON, service });
    expect((await service.exportBackup(PASS)).ok).toBe(true);
    const { wallet, session, controller } = await setup();
    const sending = sendViaWallet(session, tx, undefined, payment).catch((error: unknown) => error);
    await atApprovalPrompt(controller);
    // Another tab starts a different payment: the backup no longer matches the journal.
    const payer = `0x${'2'.repeat(40)}`;
    await withAttemptJournal((store) => beginAttempt({ key: `0x${'b'.repeat(64)}`, chainId: 84532, account: payer, kind: 'payment', txDigest: attemptTxDigest(84532, payer, tx.to, '0x', 7n) }, store));
    controller.approve(controller.getSnapshot()!);
    expect(refusalKey(await sending)).toBe('journalBackup.gate.backupStale');
    expect(sentTransactions(wallet)).toBe(0);
    expect(readAttempts()).toHaveLength(1);
  });

  it('does not let a waiver outlive the window even when the lock is taken a moment later', async () => {
    const service = clockedService();
    uninstall = installPaymentBackupGate({ env: ON, service });
    await service.acknowledge();
    const { wallet, session, controller } = await setup();
    const sending = sendViaWallet(session, tx, undefined, payment).catch((error: unknown) => error);
    await atApprovalPrompt(controller);
    // The last millisecond of the window is still valid; the next one is not.
    clock += ACK_TTL_MS - 1;
    controller.approve(controller.getSnapshot()!);
    await expect(sending).resolves.toMatch(/^0x/);
    expect(sentTransactions(wallet)).toBe(1);
  });
});

describe('without an installed gate the payment path is unchanged', () => {
  it('sends and records exactly as before', async () => {
    const { wallet, session, controller } = await setup();
    const sending = sendViaWallet(session, tx, undefined, payment);
    await atApprovalPrompt(controller);
    clock += 10 * ACK_TTL_MS;
    controller.approve(controller.getSnapshot()!);
    await expect(sending).resolves.toMatch(/^0x/);
    expect(sentTransactions(wallet)).toBe(1);
  });
});
