// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockWallet } from '../test/mockWallet';
import { readAttempts } from './duplicateAttemptJournal';
import { UserFacingError } from './errors';
import { installPaymentSafeguard } from './journalBackup/gateSeam';
import type { SafeguardDecision } from './journalBackup/policy';
import { connectWallet, sendViaWallet, type TxRequest, type WalletInfo } from './wallet';

const tx: TxRequest = { to: `0x${'1'.repeat(40)}`, data: '0x', value: 0n };
const info = (provider: WalletInfo['provider']): WalletInfo => ({ id: 'mock', name: 'Mock', kind: 'injected', provider });
const denied: SafeguardDecision = { allow: false, reason: 'backup-required', waivable: true };
let uninstall: (() => void) | undefined;
beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => { uninstall?.(); uninstall = undefined; vi.restoreAllMocks(); });

describe('sendViaWallet payment safeguard seam', () => {
  it('makes no wallet request and writes no journal record when the safeguard refuses', async () => {
    const wallet = new MockWallet();
    const session = await connectWallet(info(wallet), 84532);
    const before = wallet.calls.length;
    uninstall = installPaymentSafeguard(() => Promise.resolve(denied));
    const error: unknown = await sendViaWallet(session, tx, undefined, { kind: 'payment', scope: 'invoice' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UserFacingError);
    expect((error as UserFacingError).translation?.key).toBe('journalBackup.gate.backupRequired');
    expect(wallet.calls).toHaveLength(before);
    expect(wallet.sent).toBeUndefined();
    expect(readAttempts()).toEqual([]);
  });

  it('refuses before the disclosure and approval prompt is shown', async () => {
    const wallet = new MockWallet();
    const session = await connectWallet(info(wallet), 84532);
    const disclosure = vi.fn(() => Promise.resolve({ approved: true as const }));
    uninstall = installPaymentSafeguard(() => Promise.resolve(denied));
    await expect(sendViaWallet({ ...session, disclosure: disclosure as never }, tx, undefined, { kind: 'payment', scope: 'invoice' })).rejects.toBeInstanceOf(UserFacingError);
    expect(disclosure).not.toHaveBeenCalled();
  });

  it('fails closed when the safeguard itself breaks', async () => {
    const wallet = new MockWallet();
    const session = await connectWallet(info(wallet), 84532);
    uninstall = installPaymentSafeguard(() => Promise.reject(new Error('broken')));
    await expect(sendViaWallet(session, tx, undefined, { kind: 'payment', scope: 'invoice' })).rejects.toBeInstanceOf(UserFacingError);
    expect(wallet.sent).toBeUndefined();
  });

  it('describes the attempt to the safeguard and sends normally when it allows', async () => {
    const wallet = new MockWallet();
    const session = await connectWallet(info(wallet), 84532);
    const seen: unknown[] = [];
    uninstall = installPaymentSafeguard((request) => { seen.push(request); return Promise.resolve({ allow: true, via: 'verified-backup' }); });
    const hash = await sendViaWallet(session, tx, undefined, { kind: 'payment', scope: 'invoice' });
    await sendViaWallet(session, tx);
    expect(seen).toEqual([{ kind: 'payment', lockHeld: false }, { kind: 'transaction', lockHeld: false }]);
    expect(readAttempts()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'payment', status: 'submitted', hash })]));
  });

  it('is not consulted at all when nothing is installed', async () => {
    const wallet = new MockWallet();
    const session = await connectWallet(info(wallet), 84532);
    await expect(sendViaWallet(session, tx, undefined, { kind: 'payment', scope: 'invoice' })).resolves.toMatch(/^0x/);
  });
});
