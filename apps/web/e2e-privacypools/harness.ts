/**
 * Shared fixtures. Every test gets its own chain, and ends by asserting that the page logged no error and asked no
 * origin it was not configured to ask.
 */
import { expect, test as base, type ConsoleMessage, type Page } from '@playwright/test';
import { startChain, type Chain } from './chain';
import { RPC_URL, routeProviders, type Providers } from './providers';
import { startSite, type Site } from './site';

export interface PageLog {
  readonly errors: string[];
  readonly workers: string[];
  /** How many of the workers have ended. */
  readonly closed: () => number;
}

/**
 * The one error the hosted page is expected to log. The pool SDK compiles an unused BLAKE2b WebAssembly module when it
 * is imported, and the page's own CSP (no 'wasm-unsafe-eval') refuses it; proving runs in the worker. Each engine words
 * and counts the refusal differently; Chromium reports it once per load.
 */
const PAGE_WASM_REFUSAL = {
  chromium: { pattern: /^pageerror: CompileError: WebAssembly\..*Content Security [Pp]olicy/, perLoad: 1 },
  firefox: { pattern: /^(page|pageerror): .*(WebAssembly.*CSP|Content-Security-Policy.*(eval|wasm))/i, perLoad: 2 },
  webkit: { pattern: /^(page|pageerror): .*WebAssembly.*(unsafe-eval|Content Security Policy)/i, perLoad: 2 },
} as const;

export function watch(page: Page, engine: keyof typeof PAGE_WASM_REFUSAL): PageLog & { readonly problems: () => string[] } {
  const known = PAGE_WASM_REFUSAL[engine];
  const errors: string[] = [];
  const workers: string[] = [];
  // Where each CSP violation came from, printed with a failure: engines often omit it from their console text.
  const violations: string[] = [];
  let ended = 0;
  void page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.warn(`csp-violation ${e.effectiveDirective} at ${e.sourceFile}:${String(e.lineNumber)}:${String(e.columnNumber)} blocked ${e.blockedURI}`);
    });
  });
  const onConsole = (where: string) => (message: ConsoleMessage) => {
    if (message.type() === 'error') errors.push(`${where}: ${message.text()}`);
    if (message.text().startsWith('csp-violation ')) violations.push(message.text());
  };
  let loads = 0;
  page.on('console', onConsole('page'));
  page.on('pageerror', (error) => { errors.push(`pageerror: ${error.name}: ${error.message}`); });
  page.on('load', () => { loads += 1; });
  page.on('worker', (worker) => {
    workers.push(worker.url());
    worker.on('console', onConsole('worker'));
    worker.on('close', () => { ended += 1; });
  });
  const problems = (): string[] => {
    const refusals = errors.filter((e) => known.pattern.test(e));
    const other = errors.filter((e) => !known.pattern.test(e));
    const bad = refusals.length > Math.max(loads, 1) * known.perLoad ? [...other, ...refusals] : other;
    return bad.length === 0 ? bad : [...bad, ...violations];
  };
  return { errors, workers, closed: () => ended, problems };
}

interface Fixtures {
  chain: Chain;
  providers: Providers;
  log: ReturnType<typeof watch>;
}

export const test = base.extend<Fixtures, { site: Site }>({
  site: [async ({}, use) => { // eslint-disable-line no-empty-pattern -- Playwright requires the destructured form
    const site = await startSite();
    await use(site);
    await site.close();
  }, { scope: 'worker' }],
  baseURL: async ({ site }, use) => { await use(site.origin); },
  chain: async ({}, use) => { // eslint-disable-line no-empty-pattern -- Playwright requires the destructured form
    const chain = await startChain();
    await use(chain);
    chain.stop();
  },
  providers: async ({ context, site, chain }, use) => {
    await use(await routeProviders(context, site.origin, chain));
  },
  // Automatic: no test can run without these two assertions.
  log: [async ({ page, providers, browserName }, use, testInfo) => {
    const log = watch(page, browserName);
    await use(log);
    // A stalled proof or request leaves no error behind, so a failed test says how far the page got. Paths and counts only.
    if (testInfo.status !== testInfo.expectedStatus) {
      console.log(`stall report: workers started ${String(log.workers.length)}, closed ${String(log.closed())}; `
        + `relayer and approval requests ${providers.serviceRequests.join(' ') || 'none'}; relays answered ${String(providers.relayed.length)}; `
        + `last RPC methods ${providers.rpcMethods.slice(-6).join(' ') || 'none'}`);
    }
    expect(log.problems(), 'console and page errors').toEqual([]);
    expect(providers.refused, 'requests to other origins').toEqual([]);
  }, { auto: true }],
});

/** Opens the app. With `rpc`, Settings already name the (local) Sepolia provider. */
export async function openApp(page: Page, { rpc = true }: { readonly rpc?: boolean } = {}): Promise<void> {
  if (rpc) {
    await page.addInitScript((url) => {
      window.localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '11155111': url } }));
    }, RPC_URL);
  }
  await page.goto('/');
}

export { expect };
