// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_KEY, clearRpcSessionOnly, isRpcSessionOnly, loadSettings, saveSettings } from '../lib/settings';
import { exportSettingsExchange } from '../lib/settingsExchange';
import { SCAN_LANES_KEY } from '../lib/scanSpam';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp } from '../test/render';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('data-theme');
  clearRpcSessionOnly();
});

async function open(services = makeServices()): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' }));
  return user;
}

const stored = (): Record<string, unknown> => JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? '{}') as Record<string, unknown>;

function expectFieldError(label: string | RegExp): void {
  const input = screen.getByLabelText(label);
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  const error = screen.getByRole('alert');
  expect(error.id).not.toBe('');
  expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(error.id);
}

describe('Settings', () => {
  it('warns that settings are plaintext and that no RPC is built in', async () => {
    await open();
    expect(screen.getByText(/kept in this browser in plain text/)).toBeTruthy();
    expect(screen.getByText(/No default RPC is built in/)).toBeTruthy();
  });

  it('L1-01: says what the idle lock does to seller keys', async () => {
    await open();
    const hint = screen.getByLabelText(/Idle lock after minutes/).getAttribute('aria-describedby') ?? '';
    const text = document.getElementById(hint)?.textContent ?? '';
    expect(text).toMatch(/local tags lock/);
    expect(text).toMatch(/Seller keys are wiped from memory at the same time only when a verified external copy exists/);
    expect(text).toMatch(/A saved browser vault is not an external backup and does not cause a wipe/);
    expect(text).toMatch(/Without a verified external copy, keys stay loaded, with a warning/);
    expect(text).toMatch(/downloaded keystore you verified/);
    expect(document.body.textContent).not.toMatch(/Keys stay in memory until you wipe them or close the tab/);
  });

  it('keeps an erased timeout blank, identifies the error on save, and accepts a corrected value', async () => {
    const user = await open();
    const timeout = screen.getByLabelText<HTMLInputElement>(/Idle lock after minutes/);
    const save = screen.getByRole('button', { name: 'Save settings' });
    const originalHint = timeout.getAttribute('aria-describedby');
    await user.clear(timeout);
    expect(timeout.value).toBe('');
    await user.click(save);
    const reason = await screen.findByRole('alert');
    expect(reason.textContent).toContain('Lock timeout must be 1 to 240 minutes.');
    expect(document.activeElement).toBe(timeout);
    expect(timeout.getAttribute('aria-invalid')).toBe('true');
    const descriptions = timeout.getAttribute('aria-describedby')?.split(' ');
    expect(descriptions).toContain(originalHint);
    expect(descriptions).toContain(reason.id);
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();

    await user.type(timeout, '27');
    expect(timeout.hasAttribute('aria-invalid')).toBe(false);
    await user.click(save);
    const confirm = screen.getByRole('alertdialog', { name: 'Confirm weaker privacy settings' });
    expect(within(confirm).getByText('The idle lock changes from 15 to 27 minutes, so the app stays unlocked longer.')).toBeTruthy();
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
    expect(screen.getByText('Unsaved changes.')).toBeTruthy();
    expect(screen.queryByText('Settings saved.')).toBeNull();

    await user.click(within(confirm).getByRole('button', { name: 'Save the weaker settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(stored()['lockTimeoutMin']).toBe(27);
    expect(screen.queryByText('Unsaved changes.')).toBeNull();
  });

  it('validates and saves RPC URL, relayer, delay, lock timeout, theme, pins; applies the theme', async () => {
    const user = await open();
    const pin = `02${'ab'.repeat(32)}`;
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), 'https://rpc.example/v1');
    await user.type(screen.getByLabelText('Relayer URL (optional)'), 'https://relay.example');
    await user.clear(screen.getByLabelText('Minimum delay (seconds)'));
    await user.type(screen.getByLabelText('Minimum delay (seconds)'), '30');
    await user.clear(screen.getByLabelText('Maximum delay (seconds)'));
    await user.type(screen.getByLabelText('Maximum delay (seconds)'), '90');
    await user.clear(screen.getByLabelText(/Idle lock after minutes/));
    await user.type(screen.getByLabelText(/Idle lock after minutes/), '5');
    await user.selectOptions(screen.getByLabelText('Theme'), 'dark');
    await user.click(screen.getByLabelText('Remove the invoice from the address bar after reading it'));
    await user.type(screen.getByLabelText(/Pinned seller signing keys/), pin);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    // Shorter delays and leaving invoices in the address bar lower protection: saved only after an explicit confirmation.
    const weaker = screen.getByRole('alertdialog', { name: 'Confirm weaker privacy settings' });
    expect(within(weaker).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'The invoice would remain in the address bar and could stay in browser history.',
      'Payment delays change from 120–900 seconds to 30–90 seconds. Shorter delays can make payments easier to link.',
    ]);
    await user.click(within(weaker).getByRole('button', { name: 'Save the weaker settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(stored()).toMatchObject({
      rpcUrls: { '84532': 'https://rpc.example/v1' },
      relayerUrl: 'https://relay.example',
      delayMinSec: 30,
      delayMaxSec: 90,
      lockTimeoutMin: 5,
      theme: 'dark',
      autoClearFragment: false,
      pinnedSigners: [pin],
    });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(JSON.stringify(stored())).not.toMatch(/secret|private|seed/i);
  });

  it('shows unsaved edits, removes the stale save confirmation, and recognizes a reverted edit', async () => {
    const user = await open();
    const timeout = screen.getByLabelText<HTMLInputElement>(/Idle lock after minutes/);
    const save = screen.getByRole('button', { name: 'Save settings' });
    await user.click(save);
    expect(screen.getByText('Settings saved.')).toBeTruthy();

    fireEvent.change(timeout, { target: { value: '27' } });
    expect(screen.queryByText('Settings saved.')).toBeNull();
    expect(screen.getByText('Unsaved changes.')).toBeTruthy();
    expect(stored()['lockTimeoutMin']).toBe(15);

    fireEvent.change(timeout, { target: { value: '15' } });
    expect(screen.queryByText('Unsaved changes.')).toBeNull();
    expect(screen.getByText('Settings saved.')).toBeTruthy();
  });

  it('tracks a session-only change even when the normalized second RPC has not changed', async () => {
    const user = await open();
    const input = screen.getByLabelText<HTMLInputElement>('Base Sepolia second RPC URL (optional)');
    const save = screen.getByRole('button', { name: 'Save settings' });
    fireEvent.change(input, { target: { value: 'https://second.example' } });
    await user.click(save);
    expect(input.value).toBe('https://second.example/');
    expect(screen.queryByText('Unsaved changes.')).toBeNull();

    const toggle = screen.getByLabelText(/Keep the second Base Sepolia endpoint for this session only/);
    await user.click(toggle);
    expect(screen.getByText('Unsaved changes.')).toBeTruthy();
    expect(screen.queryByText('Settings saved.')).toBeNull();
    await user.click(save);
    expect(screen.queryByText('Unsaved changes.')).toBeNull();
    expect(screen.getByText('Settings saved.')).toBeTruthy();
    expect(window.localStorage.getItem(SETTINGS_KEY)).not.toContain('second.example');
    await user.click(toggle);
    expect(screen.getByText('Unsaved changes.')).toBeTruthy();
    expect(isRpcSessionOnly('secondary', '84532', input.value)).toBe(true);
  });

  it('rejects excess signer keys before changing any setting and keeps the editable list', async () => {
    const previous = { ...DEFAULT_SETTINGS, pinnedSigners: [`03${'ab'.repeat(32)}`] };
    saveSettings(previous);
    const user = await open();
    const input = screen.getByLabelText<HTMLTextAreaElement>(/Pinned seller signing keys/);
    const keys = Array.from({ length: 51 }, (_, i) => `02${i.toString(16).padStart(64, '0')}`).join('\n');
    fireEvent.change(input, { target: { value: keys } });
    await user.selectOptions(screen.getByLabelText('Theme'), 'light');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/at most 50 distinct/);
    expectFieldError(/Pinned seller signing keys/);
    expect(input.value).toBe(keys);
    expect(screen.queryByText('Settings saved.')).toBeNull();
    expect(document.documentElement.getAttribute('data-theme')).toBe(previous.theme);
    expect(loadSettings()).toEqual(previous);
  });

  it('counts distinct signer keys and keeps all 50 after reload despite duplicate lines', async () => {
    const user = await open();
    const input = screen.getByLabelText<HTMLTextAreaElement>(/Pinned seller signing keys/);
    const keys = Array.from({ length: 50 }, (_, i) => `02${i.toString(16).padStart(64, 'a')}`);
    fireEvent.change(input, { target: { value: [` ${keys[0]!.toUpperCase()} `, '', ...keys].join('\n') } });
    expect(screen.getByText('50 pinned signer keys')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(input.value).toBe(keys.join('\n'));
    expect(loadSettings().pinnedSigners).toEqual(keys);
  });

  it('saves a validated second RPC per chain (WEB-APP-04)', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia second RPC URL (optional)'), 'https://rpc2.example');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(stored()).toMatchObject({ rpcUrlsSecondary: { '84532': 'https://rpc2.example/' } });
    await user.clear(screen.getByLabelText('Base Sepolia second RPC URL (optional)'));
    await user.type(screen.getByLabelText('Base Sepolia second RPC URL (optional)'), 'http://insecure.example');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/RPC URL rejected/);
    expectFieldError('Base Sepolia second RPC URL (optional)');
    expect(stored()).toMatchObject({ rpcUrlsSecondary: { '84532': 'https://rpc2.example/' } });
  });

  it.each([
    ['Base Sepolia RPC URL', 'http://insecure.example', /RPC URL rejected/],
    ['Base Sepolia RPC URL', 'https://user:pw@rpc.example', /RPC URL rejected/],
    ['Relayer URL (optional)', 'http://relay.example', /must be https/],
  ])('rejects bad %s', async (label, value, re) => {
    const user = await open();
    await user.type(screen.getByLabelText(label), value);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(re);
    expectFieldError(label);
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
  });

  it('rejects an inverted delay range, bad lock timeout and bad pins', async () => {
    const user = await open();
    await user.clear(screen.getByLabelText('Minimum delay (seconds)'));
    await user.type(screen.getByLabelText('Minimum delay (seconds)'), '500');
    await user.clear(screen.getByLabelText('Maximum delay (seconds)'));
    await user.type(screen.getByLabelText('Maximum delay (seconds)'), '5');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Delay range/);
    expectFieldError('Maximum delay (seconds)');
    await user.clear(screen.getByLabelText('Minimum delay (seconds)'));
    await user.type(screen.getByLabelText('Minimum delay (seconds)'), '1');
    await user.clear(screen.getByLabelText(/Idle lock after minutes/));
    await user.type(screen.getByLabelText(/Idle lock after minutes/), '999');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/Lock timeout/); });
    expectFieldError(/Idle lock after minutes/);
    await user.clear(screen.getByLabelText(/Idle lock after minutes/));
    await user.type(screen.getByLabelText(/Idle lock after minutes/), '5');
    await user.type(screen.getByLabelText(/Pinned seller signing keys/), 'not-a-key');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/Pinned signer keys/); });
    expectFieldError(/Pinned seller signing keys/);
  });

  it('rejects an empty delay instead of treating it as zero, then clears the error after correction', async () => {
    const user = await open();
    const label = 'Minimum delay (seconds)';
    const input = screen.getByLabelText<HTMLInputElement>(label);
    await user.clear(input);
    expect(input.value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expectFieldError(label);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
    await user.type(input, '120');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(stored()).toMatchObject({ delayMinSec: 120 });
  });

  it('keeps the scan privacy error next to the invalid field and does not write the draft', async () => {
    const user = await open();
    const label = 'Fixed scan window (blocks, 0 = off)';
    await user.clear(screen.getByLabelText(label));
    await user.click(screen.getByRole('button', { name: 'Save scan privacy' }));
    expectFieldError(label);
    expect(window.localStorage.getItem('ghostpay.scanPrivacy.v1')).toBeNull();
  });

  it('tests only the chosen RPC, aborting a stale secondary result independently of primary status', async () => {
    let finish: (() => void) | undefined;
    const rpc = mockRpc(84532, () => '0x');
    const createRpc = vi.fn<ReturnType<typeof makeServices>['createRpc']>((_chain, url) =>
      url.includes('second') ? new Promise((resolve) => { finish = () => resolve(rpc); }) : Promise.resolve(rpc));
    const user = await open(makeServices({ createRpc }));
    const primary = screen.getByLabelText('Base Sepolia RPC URL');
    const secondary = screen.getByLabelText('Base Sepolia second RPC URL (optional)');
    fireEvent.change(primary, { target: { value: 'https://first.example' } });
    fireEvent.change(secondary, { target: { value: 'https://second.example' } });
    expect(createRpc).not.toHaveBeenCalled();
    expect(screen.getByText(/Testing contacts the selected endpoint directly/)).toBeTruthy();
    const firstTest = 'Test primary RPC for Base Sepolia';
    const secondTest = 'Test second Base Sepolia RPC';
    await user.click(screen.getByRole('button', { name: firstTest }));
    await user.click(screen.getByRole('button', { name: secondTest }));
    expect(createRpc.mock.calls.map(([, url]) => url)).toEqual(['https://first.example/', 'https://second.example/']);
    const signal = createRpc.mock.calls[1]?.[2]?.openSignal;
    expect(signal?.aborted).toBe(false);
    fireEvent.change(secondary, { target: { value: 'https://replacement.example' } });
    expect(signal?.aborted).toBe(true);
    await act(async () => { finish?.(); await Promise.resolve(); });
    expect(screen.getByRole('status', { name: firstTest }).textContent).toMatch(/Connected/);
    expect(screen.getByRole('status', { name: secondTest }).textContent).toBe('');
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBeNull();
  });

  it('applies settings for this tab and says so when storage is unavailable', async () => {
    const user = await open();
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      await user.selectOptions(screen.getByLabelText('Theme'), 'light');
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      expect(await screen.findByText(/storage is unavailable/)).toBeTruthy();
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    } finally {
      spy.mockRestore();
    }
  });

  it('tests an RPC endpoint (chain id is verified by the adapter) and reports failures without details', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.example' } }));
    let fail: 'none' | 'chain' | 'other' = 'none';
    const services = makeServices({
      createRpc: () => {
        if (fail === 'chain') return Promise.reject(new ChainAdapterError('CHAIN_MISMATCH', 'secret'));
        if (fail === 'other') return Promise.reject(new TypeError('boom'));
        return Promise.resolve(mockRpc(84532, () => '0x'));
      },
    });
    const user = await open(services);
    await user.click(screen.getByRole('button', { name: 'Test primary RPC for Base Sepolia' }));
    expect(await screen.findByText(/Connected\. The endpoint reports the expected chain id/)).toBeTruthy();
    fail = 'chain';
    await user.click(screen.getByRole('button', { name: 'Test primary RPC for Base Sepolia' }));
    expect(await screen.findByText(/reports a different chain/)).toBeTruthy();
    fail = 'other';
    await user.click(screen.getByRole('button', { name: 'Test primary RPC for Base Sepolia' }));
    await waitFor(() => { expect(screen.getByText(/Something went wrong/)).toBeTruthy(); });
    await user.clear(screen.getByLabelText('Base Sepolia RPC URL'));
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), 'http://nope');
    await user.click(screen.getByRole('button', { name: 'Test primary RPC for Base Sepolia' }));
    await waitFor(() => { expect(screen.getByText(/RPC URL rejected/)).toBeTruthy(); });
  });
});


it('previews nonsecret settings before explicit application and leaves URLs and signer trust untouched', async () => {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'system' }));
  const user = await open();
  await user.type(screen.getByLabelText('Base Sepolia RPC URL'), 'https://rpc.example');
  await user.click(screen.getByRole('button', { name: 'Save settings' }));
  const { exportSettingsExchange } = await import('../lib/settingsExchange');
  const { DEFAULT_SETTINGS } = await import('../lib/settings');
  fireEvent.change(screen.getByLabelText('Or paste QR text'), { target: { value: exportSettingsExchange({ ...DEFAULT_SETTINGS, theme: 'dark', delayMinSec: 0 }) } });
  await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
  expect(stored()['theme']).toBe('system');
  expect(await screen.findByText(/Review imported settings/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Apply selected settings' }));
  expect(stored()['theme']).toBe('system'); // delayMinSec 0 weakens protection: nothing is saved before confirming
  await user.click(screen.getByRole('button', { name: 'Confirm and apply' }));
  expect(stored()['theme']).toBe('dark');
  expect(stored()['rpcUrls']).toEqual({ '84532': 'https://rpc.example/' });
  fireEvent.change(screen.getByLabelText('Or paste QR text'), { target: { value: exportSettingsExchange(DEFAULT_SETTINGS) } });
  await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
  expect(screen.getByRole('button', { name: 'Apply selected settings' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Or paste QR text'), { target: { value: 'invalid replacement' } });
  expect(screen.queryByRole('button', { name: 'Apply selected settings' })).toBeNull();
});


it('invalidates an imported review and old export when saved preferences change', async () => {
  const user = await open();
  const { exportSettingsExchange } = await import('../lib/settingsExchange');
  const { DEFAULT_SETTINGS } = await import('../lib/settings');
  await user.click(screen.getByRole('button', { name: 'Show settings QR' }));
  expect(screen.getByRole('button', { name: 'Hide settings QR' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Or paste QR text'), { target: { value: exportSettingsExchange({ ...DEFAULT_SETTINGS, theme: 'dark' }) } });
  await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
  expect(await screen.findByText('Review imported settings')).toBeTruthy();
  await user.selectOptions(screen.getByLabelText('Theme'), 'light');
  await user.click(screen.getByRole('button', { name: 'Save settings' }));
  expect(stored()['theme']).toBe('light');
  expect(screen.queryByRole('button', { name: 'Apply selected settings' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Hide settings QR' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Or paste QR text'), { target: { value: exportSettingsExchange({ ...DEFAULT_SETTINGS, theme: 'dark' }) } });
  await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
  await user.click(screen.getByRole('button', { name: 'Discard preview' }));
  expect(stored()['theme']).toBe('light');
  expect(screen.queryByRole('button', { name: 'Apply selected settings' })).toBeNull();
});

describe('Settings: scan lanes and privacy-set options (spec 05)', () => {
  const lanes = (): Record<string, unknown> | null => { const text = window.localStorage.getItem(SCAN_LANES_KEY); return text === null ? null : JSON.parse(text) as Record<string, unknown>; };

  it('saves the flood threshold, the spam-score switch and the same-token estimate opt-in under their own key, and discloses the estimate', async () => {
    const user = await open();
    const section = screen.getByRole('group', { name: 'Scan privacy' });
    expect(within(section).getByLabelText(/Flood threshold/)).toHaveProperty('value', '32');
    expect(within(section).getByLabelText(/Check suspected spam last/)).toHaveProperty('checked', true);
    expect(within(section).getByLabelText(/Estimate same-token transfers/)).toHaveProperty('checked', false);
    expect(within(section).queryByText(/recent transfers/)).toBeNull();
    await user.clear(within(section).getByLabelText(/Flood threshold/));
    await user.type(within(section).getByLabelText(/Flood threshold/), '5');
    await user.click(within(section).getByLabelText(/Check suspected spam last/));
    await user.click(within(section).getByLabelText(/Estimate same-token transfers/));
    expect(within(section).getByText(/recent transfers/)).toBeTruthy();
    expect(section.textContent).toMatch(/costs RPC calls/);
    expect(section.textContent).not.toMatch(/anonym|unlinkab|untraceab/i);
    await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));
    expect(await within(section).findByText(/Scan privacy settings saved/)).toBeTruthy();
    expect(lanes()).toEqual({ floodPerBlock: 5, spamScoring: false, privacySetTransfers: true, matchCover: false });
    expect(JSON.stringify(lanes())).not.toMatch(/secret|private|seed/i);
  });

  it('saves the opt-in cover lookups for matched payments and discloses what the provider still learns', async () => {
    const user = await open();
    const section = screen.getByRole('group', { name: 'Scan privacy' });
    const cover = within(section).getByLabelText(/Blur which payments matched among other lookups/);
    expect(cover).toHaveProperty('checked', false);
    expect(within(section).queryByText(/about half of the other router payments each scan reads are looked up/)).toBeNull();
    expect(section.textContent).toMatch(/costs more RPC calls/);
    await user.click(cover);
    expect(within(section).getByText(/about half of the other router payments each scan reads are looked up/)).toBeTruthy();
    // Truthful limits, no anonymity claim.
    expect(section.textContent).toMatch(/does not stop a provider that alters or fails its answers/);
    expect(section.textContent).toMatch(/does not cover reading a balance, exporting a payment key or sweeping through the same RPC/);
    expect(section.textContent).toMatch(/can still find out which payment matched if it alters or fails its answers/);
    expect(section.textContent).not.toMatch(/anonym|unlinkab|untraceab/i);
    await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));
    expect(await within(section).findByText(/Scan privacy settings saved/)).toBeTruthy();
    expect(lanes()).toMatchObject({ matchCover: true });
  });

  it('rejects an out-of-range flood threshold and stores nothing', async () => {
    const user = await open();
    const section = screen.getByRole('group', { name: 'Scan privacy' });
    await user.clear(within(section).getByLabelText(/Flood threshold/));
    await user.type(within(section).getByLabelText(/Flood threshold/), '0');
    await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));
    expect(await within(section).findByText(/flood threshold must be from 1 to 10000/)).toBeTruthy();
    expect(lanes()).toBeNull();
    expect(window.localStorage.getItem('ghostpay.scanPrivacy.v1')).toBeNull();
  });

  it('says when the saved lane settings cannot be read, until they are saved again', async () => {
    window.localStorage.setItem(SCAN_LANES_KEY, '{broken');
    const user = await open();
    const section = screen.getByRole('group', { name: 'Scan privacy' });
    expect(within(section).getByText(/could not be read exactly as saved/)).toBeTruthy();
    await user.click(within(section).getByLabelText(/Blur which payments matched among other lookups/));
    await user.click(within(section).getByRole('button', { name: 'Save scan privacy' }));
    expect(await within(section).findByText(/Scan privacy settings saved/)).toBeTruthy();
    expect(within(section).queryByText(/could not be read exactly as saved/)).toBeNull();
    expect(lanes()).toMatchObject({ matchCover: true });
  });
});

// A reserved host and synthetic path exercise the provider URL heuristic without using a credential.
const exampleProviderUrl = 'https://rpc.example/v2/AbCdEf0123456789AbCdEf0123456789';

// Salvaged from PR #222 (72c4b533) and PR #249 (221cfa0d): TM4 session-only RPC endpoint retention.
describe('Settings RPC secrets (TM4)', () => {
  it('warns about a key-like URL and keeps it out of localStorage when session-only is ticked', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), exampleProviderUrl);
    expect(screen.getByText(/looks like it contains a provider key/)).toBeTruthy();
    await user.click(screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(isRpcSessionOnly('primary', '84532', exampleProviderUrl)).toBe(true);
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').not.toContain('AbCdEf');
    // Still usable in this session: the form keeps the endpoint.
    expect(screen.getByLabelText<HTMLInputElement>('Base Sepolia RPC URL').value).toBe(exampleProviderUrl);
  });
  it('without the tick the URL is saved as before (no silent change)', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), exampleProviderUrl);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect((stored()['rpcUrls'] as Record<string, string>)['84532']).toBe(exampleProviderUrl);
  });
  it('flags an already persisted secret-looking URL and keeps it', async () => {
    expect(saveSettings({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': exampleProviderUrl } })).toBe(true);
    await open();
    expect(await screen.findByText(/saved endpoint URL looks like it contains a provider key/)).toBeTruthy();
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').toContain('AbCdEf');
  });
  it('offers session-only storage even when a provider credential is not recognized by the heuristic', async () => {
    const user = await open();
    const endpoint = 'https://rpc.example/provider-assigned-opaque-value';
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), endpoint);
    expect(screen.queryByText(/looks like it contains a provider key/)).toBeNull();
    await user.click(screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(isRpcSessionOnly('primary', '84532', endpoint)).toBe(true);
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').not.toContain('provider-assigned-opaque-value');
  });
  it('does not clear session-only consent when a settings form fails validation', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), exampleProviderUrl);
    await user.click(screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(isRpcSessionOnly('primary', '84532', exampleProviderUrl)).toBe(true);
    await user.click(screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/));
    await user.clear(screen.getByLabelText(/Idle lock after minutes/));
    await user.type(screen.getByLabelText(/Idle lock after minutes/), '0');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/[Ll]ock/);
    expect(isRpcSessionOnly('primary', '84532', exampleProviderUrl)).toBe(true);
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').not.toContain('AbCdEf');
  });
});

// Lead review B1: a save refused because another tab saved first must not leak the refused form's session-only
// endpoint into the adopted settings, and a later save must never write it to storage.
describe('Settings TM4 refused save (another tab saved first)', () => {
  it('keeps the refused endpoint out of app settings, the session-only map and storage, also after remount', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), exampleProviderUrl);
    await user.click(screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/));
    // Another tab saved; its storage event has not been handled yet.
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'light' }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect((await screen.findAllByText(/changed in another tab|changed elsewhere|another tab/i)).length).toBeGreaterThan(0);
    expect(isRpcSessionOnly('primary', '84532', exampleProviderUrl)).toBe(false);
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').not.toContain('AbCdEf');
    // Leave and come back: the form shows the adopted settings, without the refused endpoint.
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    // jsdom has the dialog element without its modal methods.
    Object.assign(HTMLDialogElement.prototype, { showModal(this: HTMLDialogElement) { this.open = true; }, close(this: HTMLDialogElement) { this.open = false; } });
    await user.click(nav.getByRole('button', { name: 'About and privacy' }));
    await user.click(screen.getByRole('button', { name: 'Discard and leave' }));
    await user.click(nav.getByRole('button', { name: 'Settings' }));
    expect(screen.getByLabelText<HTMLInputElement>('Base Sepolia RPC URL').value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').not.toContain('AbCdEf');
  });

  it('shows which endpoints an export withholds instead of "Nothing saved to include."', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), exampleProviderUrl);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    expect(screen.getByText(/Not included for Base Sepolia: kept for this session only, or the URL looks like it contains a provider key/)).toBeTruthy();
  });

  it('does not autofill-store endpoint URLs', async () => {
    await open();
    expect(screen.getByLabelText('Base Sepolia RPC URL').getAttribute('autocomplete')).toBe('off');
  });
});

// Lead delta review (d0cb8e92): an imported endpoint replaced a session-only one but left its mark behind; another tab's
// save without that chain then resurfaced the session-only endpoint, its tick was dropped, and the next ordinary save
// wrote the key-bearing URL to localStorage.
describe('Settings TM4 session-only mark after an imported endpoint', () => {
  const IMPORTED = 'https://imported.example/';
  it('never persists the replaced session-only endpoint', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Base Sepolia RPC URL'), exampleProviderUrl);
    await user.click(screen.getByLabelText(/Keep the Base Sepolia endpoint for this session only/));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    // Import a code whose RPC section sets Base Sepolia to another endpoint.
    const panel = (): HTMLElement => screen.getByRole('region', { name: 'Move settings to your other devices' });
    const code = exportSettingsExchange({ ...DEFAULT_SETTINGS, rpcUrls: { '84532': IMPORTED } }, ['preferences', 'rpcUrls'], [84532]);
    fireEvent.change(within(panel()).getByLabelText('Or paste QR text'), { target: { value: code } });
    await user.click(within(panel()).getByRole('button', { name: 'Use pasted text' }));
    await user.click(within(panel()).getByRole('checkbox', { name: 'Apply RPC endpoints' }));
    await user.click(within(panel()).getByRole('button', { name: 'Apply selected settings' }));
    await user.click(within(within(panel()).getByRole('alertdialog', { name: 'Confirm trust changes' })).getByRole('button', { name: 'Confirm and apply' }));
    await waitFor(() => { expect(stored()['rpcUrls']).toEqual({ '84532': IMPORTED }); });
    expect(isRpcSessionOnly('primary', '84532', exampleProviderUrl)).toBe(false);
    // Another tab saves without any Base Sepolia endpoint while this view stays open.
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...stored(), rpcUrls: {} }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    expect(screen.getByLabelText<HTMLInputElement>('Base Sepolia RPC URL').value).not.toBe(exampleProviderUrl);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Save settings' })).toBeTruthy(); });
    expect(window.localStorage.getItem(SETTINGS_KEY) ?? '').not.toContain('AbCdEf');
  });
});
