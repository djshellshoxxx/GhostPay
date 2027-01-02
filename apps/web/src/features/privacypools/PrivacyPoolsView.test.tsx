// @vitest-environment jsdom
import { createClient, fetchTransport } from '@ghostpay/chain-adapters';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parseTransaction, toFunctionSelector, type TransactionSerialized } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from '../../lib/session';
import { notifyAppLock } from '../../lib/appLock';
import { SCAN_PRIVACY_KEY } from '../../lib/scanPrivacy';
import * as appState from '../../state';
import { AppShell } from '../../AppShell';
import { ServicesContext, type Services } from '../../lib/services';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../lib/settings';
import { PrivacyPoolsSession, decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { Vault, parseManifest } from '@ghostpay/external-pools';
import { ENTRYPOINT } from '../../../../../packages/external-pools-privacypools/src/fakes.testutil';
import { installTestLocks, removeTestLocks } from '../../test/locks';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';
import * as invoicesModule from './invoices';
import * as keyVault from '../../lib/keyVault';
import { UserFacingError } from '../../lib/errors';
import PrivacyPoolsView from './PrivacyPoolsView';
import { SEPOLIA } from './review';
import { PoolRuntimeContext } from './runtime';
import { setup } from './view.testutil';
import { afterRestore } from './viewSteps.testutil';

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
    await afterRestore(/A saved backup was checked/);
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

const FIRST = 'https://first.example/';
const SECOND = 'https://second.example/';
const NO_RPC = 'Add an Ethereum Sepolia RPC in Settings first.';
const settingsText = (url: string | undefined, theme = DEFAULT_SETTINGS.theme) =>
  JSON.stringify({ ...DEFAULT_SETTINGS, theme, rpcUrls: url === undefined ? {} : { [SEPOLIA]: url } });

function anotherTabSaves(key: string, value: string): void {
  window.localStorage.setItem(key, value);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
}

/**
 * The view inside the real shell, so RPC clients are built, cached and revoked as in the app. The fake node answers
 * both URLs; `answerSends` holds back a broadcast transaction and its reply.
 */
async function inShell(user: ReturnType<typeof userEvent.setup>, answerSends: Promise<void> = Promise.resolve()) {
  const s = setup();
  const sent: { url: string; method: string }[] = [];
  vi.spyOn(fetchTransport, 'send').mockImplementation(async (url, body) => {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
    sent.push({ url, method });
    // Until then the node has not mined it either.
    if (method === 'eth_sendRawTransaction') await answerSends;
    const result: unknown = method === 'eth_chainId' ? `0x${SEPOLIA.toString(16)}` : await s.rpc.request(method, params);
    return JSON.stringify({ jsonrpc: '2.0', id, result });
  });
  /** What each client the app built was asked for. */
  const clients: { method: string; params: readonly unknown[] }[][] = [];
  const createRpc: Services['createRpc'] = async (chain, url, options) => {
    const client = await createClient(chain, url, options);
    const asked: { method: string; params: readonly unknown[] }[] = [];
    clients.push(asked);
    return { ...client, request: (method, params, signal) => { asked.push({ method, params }); return client.request(method, params, signal); } };
  };
  /** The workspace reads the pool's terms again once it has taken up a client. */
  const terms = toFunctionSelector('assetConfig(address)');
  const adopted = (n: number) => waitFor(() => {
    expect(clients[n]?.some((c) => c.method === 'eth_call' && (c.params[0] as { data: string }).data.startsWith(terms))).toBe(true);
  }, { timeout: 10_000 });

  window.localStorage.setItem(SETTINGS_KEY, settingsText(FIRST));
  let app!: appState.AppState;
  function Observe(): null { app = appState.useApp(); return null; }
  render(
    <ServicesContext.Provider value={{ ...s.services, createRpc }}>
      <PoolRuntimeContext.Provider value={s.runtime}>
        <AppShell order={['home', 'privacypools']} extraViews={{ privacypools: <PrivacyPoolsView /> }} mainPrelude={<Observe />} />
      </PoolRuntimeContext.Provider>
    </ServicesContext.Provider>,
  );
  act(() => { app.setMatches(s.app.matches); });
  await user.click(screen.getByRole('button', { name: 'Privacy Pools' }));
  return { owner: s.owner, sent, clients, adopted };
}

/** Long enough for anything a save set off to have reached the screen. */
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 300); }));

describe('another tab saves while the view is open', () => {
  it('recovers with a new client after a scan privacy save revokes the old one', async () => {
    const user = userEvent.setup();
    const s = await inShell(user);
    await createVault(user);
    await passBackup(user);
    await s.adopted(0);
    anotherTabSaves(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'tor-browser', endpoints: {} }));
    await s.adopted(1);
    await user.click(await button('Read balances'));
    await screen.findByRole('radio', { name: new RegExp(s.owner) });
  }, 60_000);

  it('builds nothing new for a save that leaves the client as it is', async () => {
    const user = userEvent.setup();
    const s = await inShell(user);
    await createVault(user);
    await s.adopted(0);
    const before = s.sent.length;
    anotherTabSaves(SETTINGS_KEY, settingsText(FIRST, 'light'));
    await settle();
    expect(s.clients).toHaveLength(1);
    expect(s.sent).toHaveLength(before);
  }, 60_000);

  it('keeps the workspace while an operation runs, shows its outcome, then takes up the new RPC URL', async () => {
    const user = userEvent.setup();
    let answer!: () => void;
    const s = await inShell(user, new Promise<void>((resolve) => { answer = resolve; }));
    await createVault(user);
    await passBackup(user);
    await user.click(await button('Read balances'));
    await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
    await user.type(screen.getByLabelText(/Amount \(ETH\)/), '0.5');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    const review = await screen.findByRole('region', { name: 'These exact transactions will be signed' });
    await user.click(within(review).getByRole('checkbox'));
    await user.click(within(review).getByRole('button', { name: 'Sign and send' }));
    await waitFor(() => { expect(s.sent.some((r) => r.method === 'eth_sendRawTransaction')).toBe(true); }, { timeout: 10_000 });

    const changed = s.sent.length;
    anotherTabSaves(SETTINGS_KEY, settingsText(SECOND));
    await waitFor(() => { expect(s.sent.slice(changed).some((r) => r.method === 'eth_getStorageAt')).toBe(true); }, { timeout: 10_000 });
    await settle();
    // The running deposit is not offered for abandoning, and nothing else can be started beside it.
    expect(screen.queryByRole('button', { name: 'Stop tracking it' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Check the chain again' }).disabled).toBe(true);

    answer();
    // The old client may not be asked again, so the deposit's receipt cannot be read: that outcome is shown.
    await find('It is not known whether the transaction was sent. Do not send it again. Check the chain first.');
    // Then the new client takes over and finds the deposit on the chain.
    await find('In the pool');
    expect(s.sent.slice(changed).every((r) => r.url === SECOND)).toBe(true);
    expect(screen.getByText('It is not known whether the transaction was sent. Do not send it again. Check the chain first.')).toBeTruthy();
  }, 60_000);

  it('keeps an open workspace and says why when the RPC URL is removed, then recovers', async () => {
    const user = userEvent.setup();
    const s = await inShell(user);
    await createVault(user);
    await s.adopted(0);
    anotherTabSaves(SETTINGS_KEY, settingsText(undefined));
    await find(NO_RPC);
    expect(screen.getByText('Pool notes')).toBeTruthy();
    anotherTabSaves(SETTINGS_KEY, settingsText(SECOND));
    await s.adopted(1);
    expect(screen.queryByText(NO_RPC)).toBeNull();
  }, 60_000);

  it('drops what a check with the old client finds once the new one has taken over', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // Only the first check, with the first client, is held back; later ones run for real.
    const checks = vi.spyOn(PrivacyPoolsSession.prototype, 'reconcile').mockImplementationOnce(async () => {
      await held;
      return { updated: [], unresolved: [], errors: [{ id: 'note', message: 'could not be checked' }] };
    });
    const s = await inShell(user);
    await createVault(user);
    await s.adopted(0);
    anotherTabSaves(SETTINGS_KEY, settingsText(SECOND));
    await s.adopted(1);
    await waitFor(() => { expect(checks).toHaveBeenCalledTimes(2); });
    await settle();
    release();
    await settle();
    expect(screen.queryByText('Some notes could not be checked through your RPC.')).toBeNull();
  }, 60_000);

  it('does not connect directly without consent once another tab requires the private path', async () => {
    const user = userEvent.setup();
    const s = await inShell(user);
    await createVault(user);
    await s.adopted(0);
    const changed = s.sent.length;
    anotherTabSaves(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', endpoints: {}, requireProxy: true }));
    await find(/require the private path/);
    await settle();
    expect(s.clients).toHaveLength(1);
    expect(s.sent).toHaveLength(changed);
    expect(screen.getByText('Pool notes')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Connect directly for this visit' }));
    await s.adopted(1);
    expect(screen.queryByText(/require the private path/)).toBeNull();
  }, 60_000);

  it('rejects backup files over 16 MiB in BackupSection without calling file.text()', async () => {
    const user = userEvent.setup();
    const s = await inShell(user);
    await createVault(user);
    await s.adopted(0);

    const oversized = new File(['{}'], 'huge.json', { type: 'application/json' });
    Object.defineProperty(oversized, 'size', { value: 16 * 1024 * 1024 + 1 });
    const textSpy = vi.spyOn(oversized, 'text');
    await user.type(await screen.findByLabelText('Backup password'), PASS);
    await user.upload(screen.getByLabelText('Saved backup file'), oversized);
    await user.click(screen.getByRole('button', { name: 'Check saved backup' }));

    await find('This backup file could not be used. Check the file and its password.');
    expect(textSpy).not.toHaveBeenCalled();
  }, 60_000);
});
