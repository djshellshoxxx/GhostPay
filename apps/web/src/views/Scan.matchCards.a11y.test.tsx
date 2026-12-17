// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRIVACY_MODE_KEY, resetPrivacyModeForTests } from '../lib/privacyMode';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { InlineWorker } from '../test/inlineWorker';
import { makeLog } from '../test/announcements';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

// Every payment a scan finds is a card with a fund-moving button and tag controls. Assistive technology lists controls
// by their accessible name, so identical names ("Sweep this payment" once per card) hide which payment a control acts on.
// Scope: Sweep, Save tag and the tag input only. The "Payment details" toggle and the receipt buttons come from other components and
// still repeat their names in every card (a follow-up), so nothing here claims that every button in the list is unique.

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

/** Scans a synthetic chain holding one router payment per spec, all to freshly generated keys. Addresses follow `specs`. */
async function scanPayments(specs: readonly Spec[], opts: { readonly tagsUnlocked?: boolean; readonly privacyMode?: boolean } = {}): Promise<Found> {
  const pub = generateSession();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  if (opts.privacyMode === true) window.localStorage.setItem(PRIVACY_MODE_KEY, '1');
  const made = specs.map((s) => makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: s.block, index: s.index, caller: FAKE_ROUTER, amount: s.amount }));
  const rpc = withManifestChain(chainWithLogs(84532, 500, made.map((m) => m.log)));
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

const cardOf = (address: string): HTMLElement => screen.getByText(address).closest('li') as HTMLElement;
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
});
