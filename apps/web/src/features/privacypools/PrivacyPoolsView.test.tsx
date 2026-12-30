// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parseTransaction, type TransactionSerialized } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from '../../lib/session';
import { notifyAppLock } from '../../lib/appLock';
import { SCAN_PRIVACY_KEY } from '../../lib/scanPrivacy';
import * as appState from '../../state';
import { decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { Vault, parseManifest } from '@ghostpay/external-pools';
import { ENTRYPOINT } from '../../../../../packages/external-pools-privacypools/src/fakes.testutil';
import { installTestLocks, removeTestLocks } from '../../test/locks';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';
import * as invoicesModule from './invoices';
import * as keyVault from '../../lib/keyVault';
import { UserFacingError } from '../../lib/errors';
import { setup } from './view.testutil';

const PASS = 'violet comet maple lantern';
let downloaded: Blob | undefined;

beforeEach(() => {
  installTestLocks();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  appState.resetSweepAttemptsForTests();
  downloaded = undefined;
  URL.createObjectURL = vi.fn((b: Blob) => { downloaded = b; return 'blob:x'; });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const find = (text: RegExp | string) => screen.findByText(text, {}, { timeout: 10_000 });
const button = (name: RegExp | string) => screen.findByRole('button', { name }, { timeout: 10_000 });
const fileText = (b: Blob) => new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => { resolve(r.result as string); }; r.readAsText(b); });

async function createVault(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Pool vault password'), PASS);
  await user.type(screen.getByLabelText('Repeat the password'), PASS);
  await user.click(screen.getByRole('button', { name: 'Create pool vault' }));
  await find('Pool notes');
}

async function passBackup(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Backup password'), PASS);
  await user.click(screen.getByRole('button', { name: 'Save encrypted backup' }));
  await waitFor(() => { expect(downloaded).toBeDefined(); }, { timeout: 10_000 });
  const file = new File([await fileText(downloaded!)], 'backup.json', { type: 'application/json' });
  await user.upload(screen.getByLabelText('Saved backup file'), file);
  await user.click(screen.getByRole('button', { name: 'Check saved backup' }));
  await find(/A saved backup was checked/);
}

describe('availability', () => {
  it('asks for an RPC instead of doing anything', async () => {
    setup({ rpc: false }).view();
    await find('Add an Ethereum Sepolia RPC in Settings first.');
  });

  it('turns deposits off when the Entrypoint implementation is not the pinned one', async () => {
    const user = userEvent.setup();
    const s = setup({ implementation: ENTRYPOINT });
    s.view();
    await find(/could not be matched to the pinned record/);
    await createVault(user);
    await passBackup(user);
    expect(screen.queryByRole('button', { name: 'Read balances' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review deposit' })).toBeNull();
  });

  it('contacts nothing before consent when the scan settings require the private path', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', endpoints: {}, requireProxy: true }));
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await find(/require the private path/);
    expect(s.rpc.calls).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Connect directly for this visit' }));
    await screen.findByLabelText('Pool vault password');
    expect(s.rpc.calls.length).toBeGreaterThan(0);
  });
});

describe('deposit and return', () => {
  it('requires a checked backup, signs exactly the reviewed calldata, then returns funds to the depositing address', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await createVault(user);
    await find('Save and check an encrypted backup first.');
    expect(screen.queryByRole('button', { name: 'Read balances' })).toBeNull();
    await passBackup(user);

    await find(/This does not hide everything/);
    await find(/The pool keeps a vetting fee of 1% of each deposit/);
    await user.click(await button('Read balances'));
    await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
    await find(/No invoice record/);
    await user.type(screen.getByLabelText(/Amount \(ETH\)/), '0.5');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    const review = await screen.findByRole('region', { name: 'These exact transactions will be signed' });
    const shownData = within(review).getByTestId('calldata-0').textContent;
    expect(within(review).getByTestId('to-0').textContent.toLowerCase()).toBe(ENTRYPOINT.toLowerCase());
    expect(s.raws).toEqual([]);
    const sign = within(review).getByRole('button', { name: 'Sign and send' });
    expect((sign as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(review).getByRole('checkbox'));
    await user.click(sign);

    await find('In the pool');
    const sent = parseTransaction(s.raws[0] as TransactionSerialized);
    expect(sent.data).toBe(shownData);
    expect(sent.value).toBe(5n * 10n ** 17n);
    await find(/Linked to payment/);

    await user.click(screen.getByRole('button', { name: 'Prepare return' }));
    const quit = await screen.findByRole('region', { name: 'These exact transactions will be signed' });
    const quitData = within(quit).getByTestId('calldata-0').textContent;
    await user.click(within(quit).getByRole('button', { name: 'Sign and send' }));
    await find('Returned to the depositing address');
    expect(parseTransaction(s.raws[1] as TransactionSerialized).data).toBe(quitData);
  }, 60_000);

  it('locks the pool vault on an app lock', async () => {
    const user = userEvent.setup();
    setup().view();
    await createVault(user);
    notifyAppLock('manual');
    await screen.findByRole('button', { name: 'Unlock' });
    expect(screen.queryByText('Pool notes')).toBeNull();
  });

  it('refuses a wrong password and restores from a backup into an empty browser', async () => {
    const user = userEvent.setup();
    const s = setup();
    s.view();
    await createVault(user);
    await passBackup(user);
    const file = new File([await fileText(downloaded!)], 'backup.json');
    await user.click(screen.getByRole('button', { name: 'Lock pool vault' }));
    await user.type(await screen.findByLabelText('Pool vault password'), 'wrong password here');
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await find('Wrong password.');
    cleanup();
    for (const key of await s.storage.keys()) await s.storage.delete(key);
    s.view();
    await user.upload(await screen.findByLabelText('Backup file'), file);
    await user.type(screen.getByLabelText('Backup password'), PASS);
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await find(/A saved backup was checked/);
  }, 60_000);
});

/** Deposits half an ETH and returns the note's commitment label, as the approval list would see it. */
async function deposit(user: ReturnType<typeof userEvent.setup>, s: ReturnType<typeof setup>) {
  s.view();
  await createVault(user);
  await passBackup(user);
  await user.click(await button('Read balances'));
  await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
  await user.type(screen.getByLabelText(/Amount \(ETH\)/), '0.5');
  await user.click(screen.getByRole('button', { name: 'Review deposit' }));
  const review = await screen.findByRole('region', { name: 'These exact transactions will be signed' });
  await user.click(within(review).getByRole('checkbox'));
  await user.click(within(review).getByRole('button', { name: 'Sign and send' }));
  await find('In the pool');
}

async function approve(s: ReturnType<typeof setup>) {
  const vault = await Vault.open(s.storage, PASS);
  const [note] = await vault.listNotes();
  s.env.aspLeaves.push(decodeNoteData(note!.adapterData).label);
  vault.lock();
}

const DESTINATION = '0x9999999999999999999999999999999999999999';

describe('backup file', () => {
  it('says the backup file is the problem, not the vault, when it cannot be used', async () => {
    const user = userEvent.setup();
    setup().view();
    await createVault(user);
    await user.type(screen.getByLabelText('Backup password'), PASS);
    await user.upload(screen.getByLabelText('Saved backup file'), new File(['{"nonsense":true}'], 'backup.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check saved backup' }));
    await find('This backup file could not be used. Check the file and its password.');
  }, 60_000);
});

describe('seller vault step-up', () => {
  it('signs nothing when the seller vault refuses the password', async () => {
    const user = userEvent.setup();
    vi.spyOn(keyVault, 'readEncryptedVault').mockResolvedValue('saved record');
    const authorize = vi.spyOn(keyVault, 'authorizeEncryptedVault').mockRejectedValue(new UserFacingError({ key: 'privacyPools.error.password' }));
    const s = setup();
    s.view();
    await createVault(user);
    await passBackup(user);
    await user.click(await button('Read balances'));
    await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
    await user.type(screen.getByLabelText(/Amount \(ETH\)/), '0.5');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    const review = await screen.findByRole('region', { name: 'These exact transactions will be signed' });
    await user.click(within(review).getByRole('checkbox'));
    await user.type(within(review).getByLabelText('Seller vault password'), 'not the password');
    await user.click(within(review).getByRole('button', { name: 'Sign and send' }));
    await find('Wrong password.');
    expect(authorize).toHaveBeenCalledWith('not the password');
    expect(s.raws).toEqual([]);
  }, 60_000);
});

describe('relayed withdrawal', () => {
  it('shows the quote, refuses a fee above the cap until the user raises it, and withdraws once', async () => {
    const user = userEvent.setup();
    const s = setup({ relayer: { quoteBps: '100', detailsBps: '100' } });
    vi.spyOn(invoicesModule, 'withLedgerInvoices').mockImplementation((p) => Promise.resolve(p.map((x) => ({ ...x, invoice: `0x${'cd'.repeat(32)}` }))));
    await deposit(user, s);
    await find(/Invoice 0xcdcdcd.*In the pool/);
    await approve(s);
    await user.click(screen.getByRole('button', { name: 'Check approval' }));
    await find('Approved for relayed withdrawal.');

    const destination = screen.getByLabelText('Destination address');
    await user.type(destination, s.owner);
    await find(/one of your one-time addresses/);
    await user.clear(destination);
    await user.type(destination, ENTRYPOINT);
    await find(/Enter a valid address that is not the depositing address/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Get quote' }).disabled).toBe(true);
    await user.clear(destination);
    await user.type(destination, DESTINATION);
    await user.click(screen.getByRole('button', { name: 'Get quote' }));
    await find(/Fee .* ETH \(1%\)/);
    expect(s.relayerCalls).not.toContain('/relayer/request');
    await user.click(screen.getByRole('button', { name: 'Withdraw' }));
    await find('Withdrawn');
    expect(s.relayerCalls.filter((p) => p === '/relayer/request')).toHaveLength(1);
    expect(s.env.balance(DESTINATION)).toBeGreaterThan(0n);
  }, 60_000);

  it('asks before accepting a fee above the cap', async () => {
    const user = userEvent.setup();
    const s = setup({ relayer: { quoteBps: '90', detailsBps: '90' } });
    s.env.config.maxRelay = 500n;
    await deposit(user, s);
    await approve(s);
    await user.type(screen.getByLabelText('Destination address'), DESTINATION);
    await user.click(screen.getByRole('button', { name: 'Get quote' }));
    await find(/Fee .* ETH/);
  }, 60_000);

  it('keeps an unanswered withdrawal open, offers no retry, and lets the user stop tracking it', async () => {
    const user = userEvent.setup();
    const s = setup({ relayer: { badRequestResult: { nonsense: true } } });
    await deposit(user, s);
    await approve(s);
    await user.type(screen.getByLabelText('Destination address'), DESTINATION);
    await user.click(screen.getByRole('button', { name: 'Get quote' }));
    await user.click(await button('Withdraw'));
    await find('An earlier action on this note has no known result yet.');
    await find(/The relayer did not confirm.*Do not retry/);
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(screen.queryByLabelText('Destination address')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Stop tracking it' }));
    await screen.findByLabelText('Destination address', {}, { timeout: 10_000 });
  }, 60_000);

  it('reports a recovery search and a fresh chain check', async () => {
    const user = userEvent.setup();
    const s = setup();
    await deposit(user, s);
    await user.click(screen.getByRole('button', { name: 'Check the chain again' }));
    // One operation at a time: the search is disabled until the chain check has finished.
    const search = screen.getByRole<HTMLButtonElement>('button', { name: 'Search for notes' });
    await waitFor(() => { expect(search.disabled).toBe(false); }, { timeout: 10_000 });
    await user.click(search);
    await find(/Found \d+ notes?\./);
  }, 60_000);
});

describe('vault and tab guards', () => {
  it('explains a short or mismatched password', async () => {
    const user = userEvent.setup();
    setup().view();
    await user.type(await screen.findByLabelText('Pool vault password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create pool vault' }));
    await find('Use at least 10 characters.');
    await user.type(screen.getByLabelText('Pool vault password'), ' but long enough');
    await user.click(screen.getByRole('button', { name: 'Create pool vault' }));
    await find('The passwords differ.');
  });

  it('stays off in a second tab and in a browser without tab locks', async () => {
    const locks = installTestLocks();
    void locks.request('ghostpay-privacy-pools-v1', () => new Promise<void>(() => undefined));
    setup().view();
    await find(/open in another tab/);
    cleanup();
    removeTestLocks();
    setup().view();
    await find(/cannot lock the pool vault across tabs/);
  });

  it('shows why it is blocked without a usable manifest', async () => {
    setup({ manifest: parseManifest({ schema: 1, retrieved: '2026-12-30', entries: [] }) }).view();
    await find(/no verified record of the Privacy Pools contracts/);
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
  });
});
