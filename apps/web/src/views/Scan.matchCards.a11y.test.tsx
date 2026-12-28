// @vitest-environment jsdom
import { ghostPayRouterAbi, grossForNet, type Address, type Hex } from '@ghostpay/chain-adapters';
import { parseMetadata } from '@ghostpay/core-crypto';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { decodeAbiParameters, encodeFunctionData } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRIVACY_MODE_KEY, resetPrivacyModeForTests } from '../lib/privacyMode';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { InlineWorker } from '../test/inlineWorker';
import { makeLog } from '../test/announcements';
import { chainWithLogs, MOCK_HEAD } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

// Every payment a scan finds is a card with a fund-moving button and tag controls. Assistive technology lists controls
// by their accessible name, so identical names ("Sweep this payment" once per card) hide which payment a control acts on.
// Scope: Sweep, Save tag, tag input, Payment details toggle, and ReceiptPanel action buttons.
// CopyButton ("Copy receipt JSON") lives in Common.tsx outside this lane and still repeats its name.

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });

interface Spec { readonly block: number; readonly index: number; readonly amount: bigint }
interface Found { readonly user: ReturnType<typeof userEvent.setup>; readonly addresses: readonly string[] }
type Role = 'button' | 'textbox';

beforeEach(() => {
  clearSession();
  resetPrivacyModeForTests();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => { vi.restoreAllMocks(); resetPrivacyModeForTests(); clearSession(); });

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topicAddress = (address: string): string => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

/** Scans a synthetic chain holding one router payment per spec, all to freshly generated keys. Addresses follow `specs`. */
async function scanPayments(specs: readonly Spec[], opts: { readonly tagsUnlocked?: boolean; readonly privacyMode?: boolean; readonly verified?: boolean } = {}): Promise<Found> {
  const pub = generateSession();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  if (opts.privacyMode === true) window.localStorage.setItem(PRIVACY_MODE_KEY, '1');
  const made = specs.map((s) => makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: s.block, index: s.index, caller: FAKE_ROUTER, amount: s.amount }));
  const payer = '0x2222222222222222222222222222222222222222' as Address;
  const entries = made.map((m, i) => {
    const txHash = `0x${(i + 1).toString(16).padStart(64, '0')}`;
    const announcement = opts.verified === true ? { ...m.log, transactionHash: txHash } : m.log;
    const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], announcement.data as Hex);
    const parsed = parseMetadata(metadata);
    const transfer = parsed.kind === 'erc20' ? {
      address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      topics: [TRANSFER_TOPIC, topicAddress(payer), announcement.topics?.[2] ?? '0x'],
      data: `0x${parsed.netAmount.toString(16).padStart(64, '0')}`,
      blockNumber: announcement.blockNumber,
      blockHash: announcement.blockHash,
      transactionHash: txHash,
      logIndex: `0x${(i * 2).toString(16)}`,
    } : undefined;
    return { m, txHash, announcement, ephemeral, metadata, parsed, transfer };
  });
  const rpc = withManifestChain(chainWithLogs(84532, MOCK_HEAD, entries.map((e) => e.announcement), opts.verified === true ? (method, params) => {
    if (method === 'eth_getLogs' && (params[0] as { address?: string }).address?.toLowerCase() === '0x036cbd53842c5426634e7929541ec2318f3dcf7e') {
      return entries.map((e) => e.transfer).filter((t) => t !== undefined);
    }
    const txHash = params[0];
    const hit = entries.find((e) => e.txHash === txHash);
    if (hit === undefined || hit.parsed.kind !== 'erc20' || hit.transfer === undefined) return undefined;
    const common = { to: FAKE_ROUTER, from: payer, blockHash: hit.announcement.blockHash, blockNumber: hit.announcement.blockNumber };
    if (method === 'eth_getTransactionReceipt') return { ...common, status: '0x1', transactionHash: hit.txHash, logs: [hit.transfer, hit.announcement] };
    if (method === 'eth_getTransactionByHash') return { ...common, hash: hit.txHash, value: '0x0', input: encodeFunctionData({ abi: ghostPayRouterAbi, functionName: 'payERC20', args: [hit.parsed.token, hit.m.stealthAddress as Address, grossForNet(hit.parsed.netAmount), hit.parsed.netAmount, 9999999999n, hit.ephemeral, hit.metadata] }) };
    return undefined;
  } : undefined));
  const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(rpc), createScanWorker: () => new InlineWorker() });
  if (opts.tagsUnlocked === true) {
    // The real tag controls, without a real vault: unlocked and holding no tags yet.
    vi.spyOn(services.vault, 'unlocked', 'get').mockReturnValue(true);
    vi.spyOn(services.vault, 'find').mockResolvedValue(undefined);
    vi.spyOn(services.vault, 'list').mockResolvedValue([]);
  }
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  if (opts.privacyMode === true) await user.click(screen.getByRole('button', { name: 'Reveal details for 30 seconds' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  await user.type(screen.getByLabelText('Start block'), '100');
  await user.click(screen.getByRole('button', { name: 'Start scan' }));
  expect(await screen.findByText('Payments found')).toBeTruthy();
  await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
  return { user, addresses: made.map((m) => m.stealthAddress) };
}

const cardOf = (address: string): HTMLElement => {
  const cards = [...new Set(screen.getAllByText(address).map((el) => el.closest('li')))];
  expect(cards).toHaveLength(1);
  return cards[0] as HTMLElement;
};
/** The results list: other views and the navigation have their own "Sweep" and "Save tag" controls. */
const resultsList = (): HTMLElement => document.querySelector<HTMLElement>('ul.matches') as HTMLElement;

/**
 * The accessible names (as testing-library computes them, the same algorithm assistive technology follows) of every
 * control with this role whose name matches, in document order.
 */
function namesIn(scope: HTMLElement | undefined, role: Role, pattern: RegExp): string[] {
  const names = new Map<Element, string>();
  within(scope ?? document.body).queryAllByRole(role, { name: (name, el) => { if (pattern.test(name)) names.set(el, name); return pattern.test(name); } });
  return [...names.values()];
}

/** The one control of this role inside a card, and its accessible name. */
function cardControlName(card: HTMLElement, role: Role, pattern: RegExp): string {
  const names = namesIn(card, role, pattern);
  expect(names).toHaveLength(1);
  return names[0]!;
}

const distinct = (names: readonly string[]): boolean => new Set(names).size === names.length;

describe('Scan match cards: accessible names (BL-09)', () => {
  it('names each Sweep button after the payment it acts on', async () => {
    const { addresses } = await scanPayments([{ block: 120, index: 0, amount: 2_500_000n }, { block: 130, index: 0, amount: 7_000_000n }]);
    const first = cardControlName(cardOf(addresses[0]!), 'button', /sweep/i);
    const second = cardControlName(cardOf(addresses[1]!), 'button', /sweep/i);
    expect(first).not.toBe(second);
    expect(first).toMatch(/2\.5/);
    expect(first).toMatch(/block 120/);
    expect(first).not.toMatch(/block 130/);
    expect(second).toMatch(/\b7\b/);
    expect(second).toMatch(/block 130/);
    expect(second).not.toMatch(/block 120/);
    // The visible label is unchanged: the payment is added to the name, not to the page.
    expect(within(cardOf(addresses[0]!)).getByRole('button', { name: /sweep/i }).textContent).toBe('Sweep this payment');
    expect(first.startsWith('Sweep this payment')).toBe(true);
  });

  it('adds the position to the name only: nothing visible changes for sighted users', async () => {
    const { addresses } = await scanPayments([{ block: 120, index: 0, amount: 2_500_000n }, { block: 130, index: 0, amount: 7_000_000n }]);
    const card = cardOf(addresses[0]!);
    // The name is the button's own label, then the position, then the summary.
    const [own, positionId, summaryId, ...rest] = (within(card).getByRole('button', { name: /sweep/i }).getAttribute('aria-labelledby') ?? '').split(/\s+/);
    expect(rest).toEqual([]);
    expect(document.getElementById(own!)?.textContent).toBe('Sweep this payment');
    const position = document.getElementById(positionId!);
    const summary = document.getElementById(summaryId!);
    expect(position?.textContent).toBe('Payment 1 of 2.');
    // jsdom loads no stylesheet, so the class that app.css turns into "visually hidden" is the contract: without it the
    // sentence would print in front of every amount.
    expect(position?.classList.contains('sr-only')).toBe(true);
    expect(summary?.classList.contains('sr-only')).toBe(false);
    // What a sighted user reads in the card's first line is the amount and block alone, exactly as before the names.
    const line = card.querySelector('p')?.cloneNode(true) as HTMLElement;
    for (const hidden of line.querySelectorAll('.sr-only')) hidden.remove();
    expect(line.textContent).not.toMatch(/Payment 1 of/);
    expect(line.textContent?.trim()).toMatch(/^Claimed, not confirmed: 2\.5 USDC in block 120\b/);
    // A reader that lists the line as plain text gets a space between the hidden sentence and the amount, not "2.2.5".
    expect(card.querySelector('p')?.textContent).toMatch(/^Payment 1 of 2\. \S/);
  });

  it('keeps every Sweep name distinct for payments with the same amount in the same block', async () => {
    const same = { block: 150, amount: 3_000_000n };
    const { addresses } = await scanPayments([{ ...same, index: 0 }, { ...same, index: 1 }, { ...same, index: 2 }]);
    const names = namesIn(resultsList(), 'button', /sweep/i);
    expect(names).toHaveLength(3);
    expect(distinct(names)).toBe(true);
    // Each name is the one of its own card: the same card keeps the same name when asked again.
    for (const address of addresses) expect(names).toContain(cardControlName(cardOf(address), 'button', /sweep/i));
    for (const name of names) expect(name).toMatch(/block 150/);
  });

  it('opens the Sweep page for the payment a button is named after', async () => {
    const { user, addresses } = await scanPayments([{ block: 120, index: 0, amount: 2_500_000n }, { block: 130, index: 0, amount: 7_000_000n }]);
    await user.click(screen.getByRole('button', { name: /sweep.*block 130/i }));
    expect(await screen.findByText(addresses[1]!)).toBeTruthy();
    expect(screen.queryByText(addresses[0]!)).toBeNull();
  });

  it('names Save tag and the tag input per payment when tags are unlocked, and keeps their visible labels', async () => {
    const same = { block: 150, amount: 3_000_000n };
    const { addresses } = await scanPayments([{ ...same, index: 0 }, { ...same, index: 1 }], { tagsUnlocked: true });
    const saves = namesIn(resultsList(), 'button', /save tag/i);
    const inputs = namesIn(resultsList(), 'textbox', /client tag/i);
    expect(saves).toHaveLength(2);
    expect(inputs).toHaveLength(2);
    expect(distinct(saves)).toBe(true);
    expect(distinct(inputs)).toBe(true);
    for (const address of addresses) {
      const card = cardOf(address);
      expect(cardControlName(card, 'button', /save tag/i)).toMatch(/block 150/);
      expect(cardControlName(card, 'textbox', /client tag/i)).toMatch(/block 150/);
      expect(within(card).getByRole('button', { name: /save tag/i }).textContent).toBe('Save tag');
      // The visible label text still finds the input.
      expect(within(card).getByLabelText('Client tag (stored encrypted on this device)')).toBeTruthy();
    }
    // No two named controls share a name across the whole list, whatever their role.
    const everything = [...namesIn(resultsList(), 'button', /sweep|save tag/i), ...inputs];
    expect(distinct(everything)).toBe(true);
  });

  it('builds every name from ids that exist exactly once, and only from text inside its own card', async () => {
    const { addresses } = await scanPayments([{ block: 120, index: 0, amount: 2_500_000n }, { block: 130, index: 0, amount: 7_000_000n }], { tagsUnlocked: true });
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
    expect(distinct(ids)).toBe(true);
    for (const address of addresses) {
      const card = cardOf(address);
      const controls = [...card.querySelectorAll('[aria-labelledby]')];
      expect(controls.length).toBeGreaterThanOrEqual(3);
      for (const control of controls) {
        for (const id of (control.getAttribute('aria-labelledby') ?? '').split(/\s+/)) {
          const target = document.getElementById(id);
          expect(target, `aria-labelledby id ${id}`).not.toBeNull();
          // A reference that leaves the card could point at another payment's text.
          expect(card.contains(target)).toBe(true);
        }
      }
    }
  });

  it('puts only public scan data in the names, never an address, hash, key or secret', async () => {
    const { addresses } = await scanPayments([{ block: 120, index: 0, amount: 2_500_000n }, { block: 130, index: 0, amount: 7_000_000n }], { tagsUnlocked: true });
    const names = [...namesIn(resultsList(), 'button', /sweep|save tag/i), ...namesIn(resultsList(), 'textbox', /client tag/i)];
    expect(names).toHaveLength(6);
    for (const name of names) {
      expect(name).toMatch(/block 1[23]0/);
      expect(name).not.toMatch(/0x[0-9a-f]{8,}/i);
      for (const address of addresses) expect(name.toLowerCase()).not.toContain(address.toLowerCase().slice(2, 12));
    }
  });

  it('leaves the names out of the page with the card when sensitive details are hidden', async () => {
    const { user } = await scanPayments([{ block: 120, index: 0, amount: 2_500_000n }, { block: 130, index: 0, amount: 7_000_000n }], { privacyMode: true, tagsUnlocked: true });
    const shown = namesIn(resultsList(), 'button', /sweep/i);
    expect(shown).toHaveLength(2);
    for (const name of shown) expect(name).toMatch(/block 1[23]0/);
    await user.click(screen.getByRole('button', { name: /Hide sensitive details/ }));
    expect(namesIn(undefined, 'button', /sweep this payment|save tag/i)).toEqual([]);
    expect(namesIn(undefined, 'textbox', /client tag/i)).toEqual([]);
    expect(document.body.textContent).not.toMatch(/block 120|block 130/);
    await user.click(screen.getByRole('button', { name: 'Reveal details for 30 seconds' }));
    expect(namesIn(resultsList(), 'button', /sweep/i)).toHaveLength(2);
  });

  it('names Payment details toggle and Sign receipt uniquely per card, even for identical payments', async () => {
    const same = { block: 150, amount: 3_000_000n };
    const { user, addresses } = await scanPayments([{ ...same, index: 1 }, { ...same, index: 3 }], { verified: true });
    const toggles = namesIn(resultsList(), 'button', /^Payment details\b/);
    const signs = namesIn(resultsList(), 'button', /^Sign receipt\b/);
    expect(toggles).toHaveLength(2);
    expect(signs).toHaveLength(2);
    expect(distinct(toggles)).toBe(true);
    expect(distinct(signs)).toBe(true);
    for (const address of addresses) {
      const card = cardOf(address);
      const toggle = within(card).getByRole('button', { name: /^Payment details\b/ });
      const sign = within(card).getByRole('button', { name: /^Sign receipt\b/ });
      expect(toggle.textContent).toBe('Payment details');
      expect(sign.textContent).toBe('Sign receipt');
      expect(cardControlName(card, 'button', /^Payment details\b/)).toMatch(/block 150/);
      expect(cardControlName(card, 'button', /^Sign receipt\b/)).toMatch(/block 150/);
      for (const id of [toggle, sign].flatMap((el) => (el.getAttribute('aria-labelledby') ?? '').split(/\s+/))) {
        const target = document.getElementById(id);
        expect(target, `aria-labelledby id ${id}`).not.toBeNull();
        expect(card.contains(target)).toBe(true);
      }
    }
    // Sign both receipts and verify the post-sign receipt action buttons are uniquely named per card too.
    const digest = `0x${'b'.repeat(64)}`;
    for (const address of addresses) {
      const card = cardOf(address);
      await user.type(within(card).getByLabelText('Invoice digest (entered manually)'), digest);
      await user.click(within(card).getByRole('button', { name: /^Sign receipt\b/ }));
      await within(card).findByLabelText('Signed receipt JSON');
    }
    for (const label of [/^Download JSON\b/, /^Show receipt QR\b/, /^Print receipt\b/, /^Archive in encrypted vault\b/]) {
      const names = namesIn(resultsList(), 'button', label);
      expect(names).toHaveLength(2);
      expect(distinct(names)).toBe(true);
    }
  });
});
