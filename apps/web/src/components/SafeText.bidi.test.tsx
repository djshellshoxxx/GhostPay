// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Invoice } from '@ghostpay/invoice-schema';
import { App } from '../App';
import { I18nProvider } from '../i18n/context';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderWith, setHash } from '../test/render';
import { SafeText } from './Common';
import { PrintableBill } from './PrintableBill';

// jsdom has no bidi layout, so these tests pin the structure that makes a browser isolate the text: every string a
// seller controls sits alone inside its own <bdi>, and nothing the payer must read next to it (amount, recipient,
// quantity, localized notice) is a child of that element. Visual order itself is not asserted here.

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('dir');
  document.documentElement.removeAttribute('lang');
});

/** Every bidi format control the sanitiser is meant to neutralise (U+061C, U+200E/F, U+202A-202E, U+2066-2069). */
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/u;

// Arabic with a number and neutral punctuation at the end: the shape a right-to-left run can pull into a neighbour.
const ARABIC_MEMO = 'شكراً لكم على الدفع - الفاتورة رقم 12 (100)';
const ARABIC_ITEM = 'استشارة هندسية - شهر 3';
// RLO, LRI and PDI around ordinary words, as a hostile seller would place them.
const CONTROL_MEMO = 'pay ‮evil‬ then ⁦inner⁩ end';
const CONTROL_ITEM = '‮REVERSED item‬';

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${what}`);
  return value;
}

/** The elements that directly hold a text node containing `needle`. */
function holders(root: Node, needle: string): Element[] {
  const found: Element[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if ((node.nodeValue ?? '').includes(needle) && node.parentElement !== null) found.push(node.parentElement);
  }
  return found;
}

/**
 * The single <bdi> that holds `needle`; fails when the text is bare or sits in any other element, or when its base
 * direction is not `dir`. Seller text has no known direction, so the default is "auto": a <bdi> without a dir attribute
 * behaves as "auto" (MDN, the bdi element), a forced "ltr" or "rtl" never does.
 */
function isolateOf(root: Node, needle: string, dir: 'auto' | 'ltr' | 'rtl' = 'auto'): HTMLElement {
  const parents = holders(root, needle);
  expect(parents.map((p) => p.tagName), `elements holding ${needle}`).toEqual(['BDI']);
  const isolate = parents[0] as HTMLElement;
  expect(isolate.getAttribute('dir') ?? 'auto', `dir of the isolate holding ${needle}`).toBe(dir);
  return isolate;
}

/** The isolate holds only text: no neighbouring node can be a child of it, and it is not inside one. */
function expectAlone(isolate: HTMLElement, neighbours: readonly Element[]): void {
  expect(isolate.children.length).toBe(0);
  expect(neighbours.length).toBeGreaterThan(0);
  for (const n of neighbours) {
    expect(isolate.contains(n), `${n.tagName} must not be inside the isolate`).toBe(false);
    expect(n.contains(isolate), `isolate must not be inside ${n.tagName}`).toBe(false);
  }
}

async function bill(patch: { memo?: string; description?: string } = {}): Promise<{ inv: Invoice; root: HTMLElement }> {
  const base = (await makeParsed()).parsed.invoice;
  const first = must(base.lineItems[0], 'line item');
  const inv: Invoice = {
    ...base,
    ...(patch.memo === undefined ? {} : { memo: patch.memo }),
    lineItems: [{ ...first, description: patch.description ?? first.description }],
  };
  render(<PrintableBill invoice={inv} link={undefined} passphraseProtected={false} chainName="Base Sepolia" tokenLabel="USDC" fixedAmount="1000 USDC" />);
  return { inv, root: screen.getByTestId('printable-bill') };
}

describe('SafeText isolates the text it renders', () => {
  it('puts the sanitised text alone inside a bdi and keeps the notice outside it', () => {
    const { container } = render(<SafeText value={'pa‮ypal'} />);
    const isolate = isolateOf(container, 'ypal');
    expect(isolate.textContent).toContain('U+202E');
    expect(isolate.textContent).not.toMatch(BIDI_CONTROLS);
    expect(isolate.children.length).toBe(0);
    const hint = must(container.querySelector('.hint'), 'notice');
    expect(isolate.contains(hint)).toBe(false);
    expect(hint.contains(isolate)).toBe(false);
  });

  it('lets the browser pick the direction of an unknown string unless the caller fixes one', () => {
    const { container, rerender } = render(<SafeText value={ARABIC_MEMO} />);
    expect(isolateOf(container, 'شكراً').getAttribute('dir')).toBe('auto');
    rerender(<SafeText value="report.gpa" dir="ltr" />);
    expect(isolateOf(container, 'report', 'ltr').getAttribute('dir')).toBe('ltr');
  });

  it('isolates plain left-to-right text too, so a right-to-left page cannot reorder its punctuation', () => {
    const { container } = render(<SafeText value="Invoice #12 (final)." />);
    expect(isolateOf(container, 'Invoice').getAttribute('dir')).toBe('auto');
  });
});

describe('PrintableBill isolates seller text from the amounts around it', () => {
  it('wraps an Arabic memo and line item without making any amount or recipient a child', async () => {
    const { root } = await bill({ memo: ARABIC_MEMO, description: ARABIC_ITEM });
    const memo = isolateOf(root, ARABIC_MEMO);
    expect(memo.parentElement?.className).toBe('bill-memo');
    expectAlone(memo, [...root.querySelectorAll('dd'), ...root.querySelectorAll('code')]);
    const item = isolateOf(root, ARABIC_ITEM);
    const row = must(item.closest('tr'), 'row');
    const cells = [...row.querySelectorAll('td')];
    expect(cells).toHaveLength(3);
    expect(item.closest('td')).toBe(cells[0]);
    expectAlone(item, [...cells.slice(1), ...root.querySelectorAll('dd')]);
    // Only the two seller strings are isolated; the amounts stay ordinary text of the bill.
    expect(root.querySelectorAll('bdi')).toHaveLength(2);
    expect(within(root).getByText('1000 USDC').closest('bdi')).toBeNull();
  });

  it('keeps RLO, LRI and PDI visibly neutralised inside the isolate', async () => {
    const { root } = await bill({ memo: CONTROL_MEMO, description: CONTROL_ITEM });
    expect(root.textContent).not.toMatch(BIDI_CONTROLS);
    const memo = isolateOf(root, 'evil');
    expect(memo.textContent).toContain('⟦U+202E⟧');
    expect(memo.textContent).toContain('⟦U+2066⟧');
    expect(memo.textContent).toContain('⟦U+2069⟧');
    expect(memo.textContent).toContain('⟦U+202C⟧');
    expectAlone(memo, [...root.querySelectorAll('dd'), ...root.querySelectorAll('td')]);
    const item = isolateOf(root, 'REVERSED');
    expect(item.textContent).toContain('⟦U+202E⟧');
    expect(item.textContent).not.toMatch(BIDI_CONTROLS);
  });

  it('renders no memo element when the memo is empty or absent', async () => {
    const { root } = await bill({ memo: '' });
    expect(root.querySelector('.bill-memo')).toBeNull();
    expect(root.querySelectorAll('bdi')).toHaveLength(1);
  });

  it('splits a multi-line memo into one bdi dir=auto per line and preserves newlines', async () => {
    const line1 = ARABIC_MEMO;
    const line2 = 'Order #12 (paid in full).';
    const { root } = await bill({ memo: `${line1}\n${line2}` });
    const memoParagraph = must(root.querySelector('.bill-memo'), 'bill memo');
    const bdis = [...memoParagraph.querySelectorAll('bdi')];
    expect(bdis).toHaveLength(2);
    expect(bdis.map((el) => el.getAttribute('dir'))).toEqual(['auto', 'auto']);
    expect(bdis.map((el) => el.textContent)).toEqual([line1, line2]);
    // The newline separator stays between the two per-line isolates.
    expect(bdis[0]?.nextSibling?.nodeType).toBe(Node.TEXT_NODE);
    expect(bdis[0]?.nextSibling?.textContent).toBe('\n');
    expect(bdis[0]?.nextSibling?.nextSibling).toBe(bdis[1]);
  });

  it('shows pay.memo.flagged outside the isolate when characters are flagged', async () => {
    const { root } = await bill({ memo: CONTROL_MEMO });
    const memoParagraph = must(root.querySelector('.bill-memo'), 'bill memo');
    const bdis = [...memoParagraph.querySelectorAll('bdi')];
    expect(bdis).toHaveLength(1);
    expect(bdis[0]?.textContent).not.toContain('hidden or look-alike');
    expect(memoParagraph.textContent).toContain('(this text contained hidden or look-alike characters; they are shown as markers)');
  });
});

const loaded = (id: number) => () => Promise.resolve({ status: 'loaded' as const, manifest: backedManifest(id) });

describe('Pay review isolates seller text from the amounts around it', () => {
  async function review(patch: { memo: string; description: string }, locale: string, shown: string | RegExp = patch.memo): Promise<HTMLElement> {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const { fragment } = await makeParsed({
      token: 'native',
      tokenAmount: '0.5',
      memo: patch.memo,
      lineItems: [{ description: patch.description, quantity: '2', unitPrice: '50.00' }],
    });
    setHash(fragment);
    renderWith(
      <I18nProvider initialPreference={locale} target={document.documentElement}>
        <App />
      </I18nProvider>,
      makeServices({
        loadManifest: loaded(84532),
        createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')))),
      }),
    );
    await screen.findByText(shown, undefined, { timeout: 15_000 });
    return screen.getByRole('main');
  }

  it('wraps an Arabic memo and line item under the ar locale', async () => {
    const main = await review({ memo: ARABIC_MEMO, description: ARABIC_ITEM }, 'ar');
    await waitFor(() => { expect(document.documentElement.getAttribute('dir')).toBe('rtl'); });
    const memo = isolateOf(main, ARABIC_MEMO);
    expect(memo.parentElement?.tagName).toBe('P');
    expectAlone(memo, [...main.querySelectorAll('dd'), ...main.querySelectorAll('code')]);
    const item = isolateOf(main, ARABIC_ITEM);
    const cells = [...must(item.closest('tr'), 'row').querySelectorAll('td')];
    expect(cells).toHaveLength(3);
    expect(item.closest('td')).toBe(cells[0]);
    expectAlone(item, [...cells.slice(1), ...main.querySelectorAll('dd')]);
    // The quantity and unit price are not seller text and stay outside every isolate.
    for (const cell of cells.slice(1)) expect(cell.querySelector('bdi')).toBeNull();
  });

  it('wraps a left-to-right memo too, in the default English locale', async () => {
    const main = await review({ memo: 'Thanks. Order #12 (paid in full).', description: 'Consulting' }, 'en');
    const memo = isolateOf(main, 'Order #12');
    expect(memo.getAttribute('dir')).toBe('auto');
    expectAlone(memo, [...main.querySelectorAll('dd')]);
  });

  it('keeps the localized look-alike notice outside the isolate', async () => {
    // Latin letters mixed with a Cyrillic "а": safeText flags the memo and the review appends its notice.
    const main = await review({ memo: 'pаyment شكراً', description: 'Consulting' }, 'ar', /شكراً/);
    const memo = isolateOf(main, 'شكراً');
    const paragraph = must(memo.parentElement, 'memo paragraph');
    expect(memo.textContent).not.toContain('(this text contained');
    const after = memo.nextSibling;
    expect(after?.nodeType).toBe(Node.TEXT_NODE);
    expect((after?.textContent ?? '').trim().length).toBeGreaterThan(0);
    expect(paragraph.querySelector('strong')?.contains(memo)).toBe(false);
  });

  it('splits a multi-line memo into one bdi dir=auto per line and preserves newlines', async () => {
    const line1 = ARABIC_MEMO;
    const line2 = 'Order #12 (paid in full).';
    const main = await review({ memo: `${line1}\n${line2}`, description: 'Consulting' }, 'ar', /شكراً/);
    const first = isolateOf(main, line1);
    const second = isolateOf(main, line2);
    const paragraph = must(first.parentElement, 'memo paragraph');
    expect(second.parentElement).toBe(paragraph);
    const bdis = [...paragraph.querySelectorAll('bdi')];
    expect(bdis).toEqual([first, second]);
    expect(first.nextSibling?.nodeType).toBe(Node.TEXT_NODE);
    expect(first.nextSibling?.textContent).toBe('\n');
    expect(first.nextSibling?.nextSibling).toBe(second);
    expectAlone(first, [...main.querySelectorAll('dd'), ...main.querySelectorAll('code')]);
    expectAlone(second, [...main.querySelectorAll('dd'), ...main.querySelectorAll('code')]);
  });
});

describe('a caller can keep a fixed direction for a file name', () => {
  it('Seller keys shows a selected archive name inside an explicitly left-to-right isolate', async () => {
    generateSession();
    const user = userEvent.setup();
    const { container } = renderWith(<App />, makeServices());
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Seller keys' }));
    await user.upload(screen.getByLabelText('Archive file'), new File([new Uint8Array([1])], 'نسخة-12.gpa'));
    const isolate = isolateOf(container, 'نسخة', 'ltr');
    expect(isolate.getAttribute('dir')).toBe('ltr');
  });
});
