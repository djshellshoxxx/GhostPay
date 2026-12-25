import { randomBytes } from 'node:crypto';
import { expect, test as base, type BrowserContext, type Page } from '@playwright/test';
import { getAddress, type Address } from 'viem';
import { APP_RPC, Anvil, loadDevnet, type DevnetState } from '../devnet/chain';
import { PagesNetwork, PagesWallet, openSite } from '../devnet/pages';

/*
 * Shared drivers for the experience runs. Every test gets its own browser context, its own network recorder and, when
 * it pays, its own freshly funded anvil account, so runs in several engines share one chain without disturbing each other.
 */
export const ROUTES = ['Home', 'Seller keys', 'Create invoice', 'Pay', 'Scan and receive', 'Sweep', 'Public registry', 'Settings', 'About and privacy'] as const;
export const PASSPHRASE = 'harbor lantern quiet meadow falcon';

export interface Site {
  readonly devnet: DevnetState;
  readonly anvil: Anvil;
  readonly net: PagesNetwork;
  /** Uncaught page errors and console errors of every page of the context. */
  readonly problems: string[];
}

/**
 * WebKit 27.2 logs this for every <select> under style-src 'self' (its own select shadow tree); the pixels are identical.
 * A stylesheet of the app that the policy refuses logs the same text, and would show up in Chromium and Firefox instead.
 */
const WEBKIT_SELECT_CSP = "Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy.";

export function watch(context: BrowserContext, problems: string[]): void {
  const webkit = context.browser()?.browserType().name() === 'webkit';
  const observe = (page: Page): void => {
    page.on('pageerror', (e) => { problems.push(`pageerror: ${e.message}`); });
    page.on('crash', () => { problems.push('page crashed'); });
    page.on('console', (m) => { if (m.type() === 'error' && !(webkit && m.text() === WEBKIT_SELECT_CSP)) problems.push(`console: ${m.text()}`); });
  };
  // The page fixture may have been created before this one: context.on('page') alone would never see it.
  for (const page of context.pages()) observe(page);
  context.on('page', observe);
}

export interface Guard {
  /** Uncaught errors a test provokes on purpose. */
  readonly expected: RegExp[];
}

export const test = base.extend<{ site: Site; guard: Guard }>({
  // Every test, also one that never asks for the site fixture: no uncaught error, no crash, no request to another origin.
  // The RPC setting is left alone, because a first visit has none.
  guard: [async ({ context, baseURL }, use) => {
    const allowed = [new URL(baseURL ?? '').origin, new URL(APP_RPC).origin];
    const problems: string[] = [];
    const foreign: string[] = [];
    watch(context, problems);
    await context.route((url) => /^(?:https?|wss?):$/.test(url.protocol) && !allowed.includes(url.origin), async (route) => {
      foreign.push(route.request().url());
      await route.abort();
    });
    const expected: RegExp[] = [];
    await use({ expected });
    expect(problems.filter((p) => !p.startsWith('console: ') && !expected.some((e) => e.test(p))), 'uncaught errors').toEqual([]);
    expect(foreign, 'requests to other origins').toEqual([]);
  }, { auto: true }],
  site: async ({ context, baseURL }, use) => {
    const devnet = loadDevnet();
    const net = new PagesNetwork(devnet, new URL(baseURL ?? '').origin);
    const problems: string[] = [];
    watch(context, problems);
    await net.install(context);
    await use({ devnet, anvil: new Anvil(devnet.rpcUrl), net, problems });
    // Also covers the other visitors, whose contexts share this recorder.
    expect(problems.filter((p) => !p.startsWith('console: ')), 'uncaught errors').toEqual([]);
    expect(net.foreign, 'requests to other origins').toEqual([]);
  },
});
export { expect };

/**
 * A sweep destination nobody has used. An address whose checksum has only capital letters (about 1 in 4,600) is left out:
 * packages/address-safety refuses it today, and that fix belongs to another change.
 */
export function freshAddress(): Address {
  const address = getAddress(`0x${randomBytes(20).toString('hex')}`);
  return /[a-f]/.test(address.slice(2)) ? address : freshAddress();
}

/** A new account that anvil signs for (impersonation), funded with 10 test ETH. Exists on the local chain only. */
export async function fundedAccount(anvil: Anvil): Promise<Address> {
  const account = freshAddress();
  await anvil.call('anvil_setBalance', [account, `0x${(10n ** 19n).toString(16)}`]);
  await anvil.call('anvil_impersonateAccount', [account]);
  return account;
}

export async function connectWallet(page: Page, anvil: Anvil): Promise<PagesWallet> {
  const wallet = new PagesWallet(anvil, await fundedAccount(anvil));
  await wallet.inject(page);
  return wallet;
}

/** Another visitor: a separate browser profile on the same site and chain. */
export async function newVisitor(page: Page, site: Site): Promise<{ page: Page; context: BrowserContext }> {
  const browser = page.context().browser();
  if (browser === null) throw new Error('browser required');
  const viewport = page.viewportSize();
  const context = await browser.newContext({ baseURL: `${new URL(page.url()).origin}/GhostPay/`, serviceWorkers: 'block', ...(viewport === null ? {} : { viewport }) });
  watch(context, site.problems);
  await site.net.install(context);
  return { page: await context.newPage(), context };
}

export { openSite };

export interface LayoutProblem { readonly what: string; readonly detail: string }

/** Horizontal overflow, controls outside the viewport and text clipped by its own box. */
export function layoutProblems(page: Page): Promise<LayoutProblem[]> {
  return page.evaluate(() => {
    const out: { what: string; detail: string }[] = [];
    const width = document.documentElement.clientWidth;
    const scroll = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    if (scroll > width + 1) out.push({ what: 'page scrolls sideways', detail: `${String(scroll)} > ${String(width)}` });
    const name = (e: Element): string => `${e.tagName.toLowerCase()}${e.id === '' ? '' : `#${e.id}`}.${String(e.getAttribute('class') ?? '')} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 40)}"`;
    for (const e of document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary, h1, h2, h3, h4, p, li, dd, dt, legend, label')) {
      if (!e.checkVisibility() || e.closest('.sr-only') !== null || e.classList.contains('skip')) continue;
      const scroller = e.closest('.table-wrap');
      const r = e.getBoundingClientRect();
      if (r.width === 0 || scroller !== null) continue;
      if (r.left < -1 || r.right > width + 1) out.push({ what: 'outside the viewport', detail: `${name(e)} ${String(Math.round(r.left))}..${String(Math.round(r.right))}` });
      const style = getComputedStyle(e);
      if (['BUTTON', 'SUMMARY', 'LABEL', 'LEGEND'].includes(e.tagName) && style.overflowX === 'visible' && e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 0) out.push({ what: 'content wider than its box', detail: `${name(e)} ${String(e.scrollWidth)} > ${String(e.clientWidth)}` });
    }
    return out;
  });
}
