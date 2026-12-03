// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession, generateSession } from '../lib/session';
import { checkpointKeyId } from '../lib/scanClient';
import { ReconciliationVault, type ReconciliationVaultStore } from '../lib/reconciliationVault';
import type { RegisteredInvoice } from '../lib/reconciliationMatch';
import { ReconciliationLedger } from './ReconciliationLedger';
import { PrivacyProvider, usePrivacy } from '../lib/privacyMode';

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/reconciliationVault', async (original) => ({
  ...(await original<typeof import('../lib/reconciliationVault')>()),
  createCurrentReconciliationVault: factory.create,
}));
const CONSENT = 'Allow registration-time cleanup for this unlocked vault';
const PREVIEW = 'Preview registration-time cleanup';
const CONFIRM = 'Remove registration timestamps';
let sellerKeyId: string;
let vault: ReconciliationVault;
let data: Map<string, string>;
let beforeWrite: (() => void | Promise<void>) | undefined;
let writes: number;
function invoice(n = 1): RegisteredInvoice {
  return { version: 1, invoiceDigest: `0x${n.toString(16).padStart(64, '0')}`, nonce: n.toString(16).padStart(32, '0'),
    chainId: 84532, asset: 'native', expectedNetMinorUnits: '100', createdAt: 1_000, expiresAt: 2_000, registeredAt: 1_500_000 + n };
}
function panel() { return <ReconciliationLedger chainId={84532} sellerKeyId={sellerKeyId} matches={[]} scanMatchesCurrentScope />; }
async function open() {
  const user = userEvent.setup();
  render(panel());
  await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
  await screen.findByRole('checkbox', { name: CONSENT });
  return user;
}
async function preview(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('checkbox', { name: CONSENT }));
  await user.click(screen.getByRole('button', { name: PREVIEW }));
  await screen.findByRole('group', { name: 'Confirm removal of local registration times' });
}
beforeEach(async () => {
  clearSession(); localStorage.clear(); beforeWrite = undefined; writes = 0;
  const session = generateSession(); sellerKeyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
  data = new Map();
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: async (key, expected, next, guard) => {
      await beforeWrite?.(); guard();
      if ((data.get(key) ?? null) !== expected) return false;
      writes++; data.set(key, next); return true;
    },
  };
  vault = new ReconciliationVault(store, { chainId: 84532, sellerKeyId }, () => undefined);
  await vault.unlock(new Uint8Array(32).fill(7));
  await vault.registerInvoice(invoice());
  factory.create.mockImplementation(async () => { await vault.unlock(new Uint8Array(32).fill(7)); return vault; });
});
afterEach(() => { cleanup(); clearSession(); localStorage.clear(); vi.restoreAllMocks(); });

describe('persistent invoice timestamp cleanup in the actual ledger', () => {
  it('clears cleanup consent and preview on quick hide without changing saved data', async () => {
    function Controls() {
      const privacy = usePrivacy();
      return <><button onClick={privacy.reveal}>Reveal test details</button><button onClick={privacy.hide}>Hide test details</button></>;
    }
    const user = userEvent.setup();
    render(<PrivacyProvider enabled scope={sellerKeyId}><Controls />{panel()}</PrivacyProvider>);
    await user.click(screen.getByRole('button', { name: 'Reveal test details' }));
    await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
    await screen.findByRole('checkbox', { name: CONSENT });
    await preview(user); const before = [...data];
    await user.click(screen.getByRole('button', { name: 'Hide test details' }));
    await waitFor(() => expect(screen.queryByText('Registration timestamps to remove: 1.')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Reveal test details' }));
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: CONSENT })).checked).toBe(false);
    expect([...data]).toEqual(before);
  });

  it('starts off and preserves ciphertext on preview/cancel before explicitly removing only local save times', async () => {
    const user = await open();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: CONSENT }).checked).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: PREVIEW }).disabled).toBe(true);
    const before = [...data]; const priorWrites = writes;
    await preview(user);
    expect(screen.getByText('Registration timestamps to remove: 1.')).toBeTruthy();
    expect(screen.getByText(/older GhostPay versions cannot open/)).toBeTruthy();
    expect([...data]).toEqual(before); expect(writes).toBe(priorWrites);
    await user.click(screen.getByRole('button', { name: 'Cancel cleanup' }));
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull(); expect([...data]).toEqual(before);
    await user.click(screen.getByRole('button', { name: PREVIEW }));
    await user.click(await screen.findByRole('button', { name: CONFIRM }));
    await screen.findByText(/Registration times were removed from the current encrypted vault. Earlier encrypted copies may still contain them./);
    expect((await vault.readState()).invoices).toEqual([{ ...invoice(), version: 2, registeredAt: null }]);
    expect((await vault.readState()).records).toEqual([]);
    expect(writes).toBe(priorWrites + 1);
    await user.click(screen.getByRole('button', { name: PREVIEW }));
    await screen.findByText('Registration timestamps to remove: 0.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: CONFIRM }).disabled).toBe(true);
  });

  it('revokes approval when consent is unchecked and starts off again after locking and unlocking', async () => {
    const user = await open(); await preview(user); const before = [...data];
    await user.click(screen.getByRole('checkbox', { name: CONSENT }));
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull(); expect([...data]).toEqual(before);
    await preview(user);
    await user.click(screen.getByRole('button', { name: 'Lock reconciliation vault' }));
    expect(screen.queryByRole('checkbox', { name: CONSENT })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: CONSENT })).checked).toBe(false);
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull(); expect([...data]).toEqual(before);
  });

  it('rejects stale approval after another write without removing any newly registered timestamps', async () => {
    const user = await open(); await preview(user);
    await vault.registerInvoice(invoice(2)); const concurrent = [...data]; const priorWrites = writes;
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await screen.findByText(/changed in another tab/);
    expect([...data]).toEqual(concurrent); expect(writes).toBe(priorWrites);
    expect((await vault.readState()).invoices).toEqual([invoice(), invoice(2)]);
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
  });

  it.each(['consent', 'lock', 'session'] as const)('revokes a pending write at the %s boundary', async (boundary) => {
    const user = await open(); await preview(user); const before = [...data]; const priorWrites = writes;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    beforeWrite = () => { reached = true; return held; };
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await waitFor(() => expect(reached).toBe(true));
    if (boundary === 'consent') await user.click(screen.getByRole('checkbox', { name: CONSENT }));
    else if (boundary === 'lock') await user.click(screen.getByRole('button', { name: 'Lock reconciliation vault' }));
    else { clearSession(); generateSession(); }
    release?.();
    await waitFor(() => {
      if (boundary === 'consent') expect(screen.getByRole('alert').textContent).toMatch(/stale/i);
      else expect(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' })).toBeTruthy();
    });
    expect([...data]).toEqual(before); expect(writes).toBe(priorWrites);
  });

  it('hides Cancel while a confirmed write is in flight and reports the committed result', async () => {
    const user = await open(); await preview(user); const priorWrites = writes;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    beforeWrite = () => { reached = true; return held; };
    await user.click(screen.getByRole('button', { name: CONFIRM }));
    await waitFor(() => expect(reached).toBe(true));
    expect(screen.queryByRole('button', { name: 'Cancel cleanup' })).toBeNull();
    release?.();
    await screen.findByText(/removed from the current encrypted vault/);
    expect(writes).toBe(priorWrites + 1);
    expect((await vault.readState()).invoices.every((i) => i.registeredAt === null)).toBe(true);
  });

  it('requires a separate acknowledgement before an import upgrades this vault to the newer format', async () => {
    // A backup from another copy of this seller/chain vault whose registration times were removed.
    const otherData = new Map<string, string>();
    const other = new ReconciliationVault({
      read: (key) => Promise.resolve(otherData.get(key) ?? null),
      compareAndSwap: (key, expected, next) => {
        if ((otherData.get(key) ?? null) !== expected) return Promise.resolve(false);
        otherData.set(key, next); return Promise.resolve(true);
      },
    }, { chainId: 84532, sellerKeyId }, () => undefined);
    await other.unlock(new Uint8Array(32).fill(7));
    await other.registerInvoice(invoice(5));
    await other.confirmInvoiceTimestampCleanup(await other.previewInvoiceTimestampCleanup());
    const backup = await other.exportEncrypted();
    const user = await open(); const priorWrites = writes;
    await user.upload(screen.getByLabelText('Encrypted reconciliation backup file'), new File([backup], 'b.json', { type: 'application/json' }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Preview encrypted backup' }).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: 'Preview encrypted backup' }));
    const ack = await screen.findByRole<HTMLInputElement>('checkbox', { name: /older GhostPay versions cannot open this encrypted vault/ });
    const activate = screen.getByRole<HTMLButtonElement>('button', { name: 'Activate previewed historical records' });
    expect(ack.checked).toBe(false);
    expect(activate.disabled).toBe(true);
    await user.click(activate);
    expect(writes).toBe(priorWrites);
    await user.click(ack);
    expect(activate.disabled).toBe(false);
    await user.click(activate);
    await waitFor(() => expect(writes).toBe(priorWrites + 1));
    expect((await vault.readState()).invoices.map((i) => i.version)).toEqual([1, 2]);
  });
});
