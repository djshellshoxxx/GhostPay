// @vitest-environment jsdom
import { ExternalPoolError, Vault } from '@ghostpay/external-pools';
import { PrivacyPoolsSession, decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toFunctionSelector } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../locales/en.json';
import inventory from '../../../../../docs/privacy/network-egress-inventory.json';
import { poolMessage } from './messages';
import { setup } from './view.testutil';
import {
  PASS, button, createVault, deposit, enabled, find, installBrowser, passBackup, removeBrowser, reviewDeposit, reviewRegion, signReview,
} from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);
afterEach(() => { vi.restoreAllMocks(); });

const text = (key: string): string => (en.messages as Record<string, string>)[key] ?? '';
const unresolved = '1 earlier action still has no result.';

describe('failures are named and can be retried', () => {
  it('drops the unresolved count when the user stops tracking', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await createVault(user);
    await passBackup(user);
    const region = await reviewDeposit(user, s);
    s.faults.fail = (method) => method === 'eth_sendRawTransaction';
    await signReview(user, region);
    await find(/It is not known whether the transaction was sent/);
    delete s.faults.fail;
    await user.click(await enabled('Check the chain again'));
    await find(unresolved);
    await user.click(await enabled('Stop tracking it'));
    await find('No pool notes yet.');
    await waitFor(() => { expect(screen.queryByText(unresolved)).toBeNull(); });
  }, 60_000);

  it('says the pool terms could not be read, does not blame the amount and reads them again', async () => {
    const user = userEvent.setup();
    const s = setup();
    const selector = toFunctionSelector('assetConfig(address)');
    s.faults.fail = (method, params) => method === 'eth_call' && (params[0] as { data: string }).data.startsWith(selector);
    s.view();
    await createVault(user);
    await passBackup(user);
    await find(/could not be read from your RPC/);
    await user.click(await enabled('Read balances'));
    await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
    await user.type(screen.getByLabelText('Amount (ETH)'), '0.5');
    expect(screen.queryByText(text('privacyPools.deposit.badAmount'))).toBeNull();
    delete s.faults.fail;
    await user.click(await enabled('Check again'));
    await find(/The pool keeps a vetting fee/);
    await user.click(await enabled('Review deposit'));
    await reviewRegion();
  }, 60_000);

  it('checks the deployment again without locking the vault', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.faults.fail = (method) => method === 'eth_getCode';
    s.view();
    await find(/could not be matched to the pinned record/);
    await createVault(user);
    delete s.faults.fail;
    await user.click(await button('Check again'));
    await waitFor(() => { expect(screen.queryByText(/could not be matched to the pinned record/)).toBeNull(); });
    await screen.findByRole('heading', { name: 'Deposit' });
    expect(screen.getByRole('heading', { name: 'Pool notes' })).toBeTruthy();
  }, 60_000);

  it('says a note is already spent instead of asking to stop tracking', async () => {
    const user = userEvent.setup();
    const s = setup();
    await deposit(user, s);
    // Spent elsewhere, for example by another copy of this vault.
    const vault = await Vault.open(s.storage, PASS);
    const [note] = await vault.listNotes();
    s.env.spent.add(decodeNoteData(note!.adapterData).nullifierHash);
    vault.lock();
    await user.click(await button('Prepare return'));
    await find('This note was already spent, so there is nothing to return.');
    await find(/Returned to the depositing address/);
    expect(screen.queryByRole('button', { name: 'Sign and send' })).toBeNull();
  }, 60_000);

  it('says what a search needs and what its fallback tells the RPC', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await createVault(user);
    expect(screen.getByText(/asks your RPC about every received one-time address/)).toBeTruthy();
    await user.click(await enabled('Search for notes'));
    await find(/no recovery seed yet/);
  }, 60_000);

  it('has its own message for an incomplete earlier search', () => {
    expect(poolMessage(new ExternalPoolError('SCOPE_INCOMPLETE', 'x')).key).toBe('privacyPools.error.scopeIncomplete');
    expect(poolMessage(new ExternalPoolError('KEY_REQUIRED_FOR_NOTE', 'x')).key).toBe('privacyPools.error.noSeed');
  });
});

describe('refusals that need their own words', () => {
  it('says which address to use when no deposit number is free', () => {
    expect(poolMessage(new ExternalPoolError('PRECOMMITMENT_EXHAUSTED', 'x')).key).toBe('privacyPools.error.noIndex');
  });

  it('asks for a new review when the reviewed deposit went stale before anything was sent', async () => {
    const user = userEvent.setup();
    const s = setup();
    vi.spyOn(PrivacyPoolsSession.prototype, 'deposit').mockRejectedValue(new ExternalPoolError('INVALID_INPUT', 'x'));
    s.view();
    await createVault(user);
    await passBackup(user);
    const region = await reviewDeposit(user, s);
    await signReview(user, region);
    await find(text('privacyPools.error.planStale'));
  }, 60_000);

  it('says the vault is too large when no backup file can be made', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await createVault(user);
    vi.spyOn(PrivacyPoolsSession.prototype, 'exportBackup').mockRejectedValue(new ExternalPoolError('NOT_SUPPORTED', 'x'));
    await user.type(await screen.findByLabelText('Backup password'), PASS);
    await user.click(screen.getByRole('button', { name: 'Save encrypted backup' }));
    await find(text('privacyPools.error.backupTooLarge'));
  }, 60_000);
});

describe('what is disclosed about the approval list', () => {
  it('says it is contacted on unlock, in the consent text and the egress inventory', () => {
    expect(text('privacyPools.privatePath.text')).toMatch(/approval list when you unlock/);
    expect(text('privacyPools.privatePath.text')).toMatch(/check an approval, deposit or withdraw/);
    const record = inventory.surfaces.find((r) => r.id === 'privacy-pools-v1-asp-and-relayer')!;
    expect(record.automatic).toBe(true);
    expect(record.trigger).toMatch(/unlock/i);
    expect(record.trigger).toMatch(/depositing/i);
    const rpc = inventory.surfaces.find((r) => r.id === 'privacy-pools-v1-rpc-and-artifacts')!;
    expect(rpc.automatic).toBe(true);
  });
});
