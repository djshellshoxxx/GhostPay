import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from '@playwright/test';
import type { Hash } from 'viem';
import { english } from 'viem/accounts';
import { startChain, type Chain, type PublicAccount, type TxRequest } from './chain';
import { RUNTIME_DIST, distOf, loadTool, type BuildName } from './setup';
import { textsOf, type MessageKey, type Say } from './texts';

export { expect };

// Test values. They protect data that exists only while one test runs.
export const PASS = 'a long test passphrase 1';
export const FILE_PASS = 'another passphrase 2';
const WALLET = 'Anvil test wallet';
const exact = (texts: readonly string[]): RegExp => new RegExp(`^(?:${texts.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`);

// ---------------------------------------------------------------- the public wallet of the browser

/** What the wallet does with a request to send. It gives the hash that the page gets. */
export type Answer = (tx: TxRequest, send: PublicAccount['send']) => Promise<Hash>;
export const ANSWERS = {
  sign: (tx, send) => send(tx),
  /** The user presses "reject" in the wallet. */
  refuse: () => Promise.reject(Object.assign(new Error('user rejected'), { code: 4001 })),
  /** The question stays open in the wallet. */
  wait: () => new Promise<Hash>(() => undefined),
} as const satisfies Record<string, Answer>;

/** An EIP-6963 wallet that a test controls. Its key never enters the browser. */
export class PublicWallet {
  /** Every request to send, in order. */
  public readonly asked: TxRequest[] = [];
  /** Every other method that a page called and that could sign, send or change something. */
  public readonly other: string[] = [];
  public answer: Answer = ANSWERS.sign;
  public constructor(public readonly account: PublicAccount) {}

  public async request(method: string, params: readonly unknown[]): Promise<unknown> {
    switch (method) {
      case 'eth_requestAccounts': case 'eth_accounts': return [this.account.address.toLowerCase()];
      case 'eth_chainId': return '0x7a69';
      case 'net_version': return '31337';
      case 'eth_sendTransaction': {
        const tx = params[0] as TxRequest;
        this.asked.push(tx);
        return this.answer(tx, (x) => this.account.send(x));
      }
      default:
        this.other.push(method);
        throw Object.assign(new Error(`no ${method}`), { code: -32601 });
    }
  }
}

type WalletReply = { readonly result: unknown } | { readonly error: { readonly code: number; readonly message: string } };
async function injectWallet(context: BrowserContext, wallet: PublicWallet): Promise<void> {
  await context.exposeFunction('__testWallet', async (text: string): Promise<WalletReply> => {
    const { method, params = [] } = JSON.parse(text) as { method: string; params?: readonly unknown[] };
    try {
      return { result: await wallet.request(method, params) };
    } catch (e) {
      const { code = -32603, message } = e as Error & { code?: number };
      return { error: { code, message } };
    }
  });
  await context.addInitScript((name) => {
    if (window !== window.top) return;
    const ask = (window as unknown as { __testWallet: (text: string) => Promise<{ result?: unknown; error?: { code: number; message: string } }> }).__testWallet;
    const provider = {
      request: async (a: unknown): Promise<unknown> => {
        const { result, error } = await ask(JSON.stringify(a));
        if (error !== undefined) throw Object.assign(new Error(error.message), { code: error.code });
        return result;
      },
      on: () => undefined, removeListener: () => undefined,
    };
    const detail = Object.freeze({ info: { uuid: '00000000-0000-4000-8000-000000000001', name, icon: '', rdns: 'test.anvil' }, provider });
    window.addEventListener('eip6963:requestProvider', () => { window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail })); });
  }, WALLET);
}

// ---------------------------------------------------------------- one server and the people who use it

/** `_headers` of the app names features that some Chromium versions do not know. This is no message of the view. */
const HEADER_NOTE = /^Error with Permissions-Policy header: Unrecognized feature: '[a-z-]+'\.$/;

/** One browser profile: its storage, its public wallet, and what its pages did. */
export class Person {
  public words: readonly string[] = [];
  /** The page may show words that are not in {@link words}, because the test did not read them (yet). */
  public unreadWords = false;
  public address = '';
  public readonly foreign: string[] = [];
  public readonly console: string[] = [];
  public readonly refused: string[] = [];
  /** Console and HTTP errors that a test causes on purpose. Each pattern has to match at least once. */
  public readonly expected: RegExp[] = [];
  public constructor(public readonly name: string, public readonly context: BrowserContext, public readonly wallet: PublicWallet, private readonly site: Site, private readonly say: Say) {
    const { url } = site;
    context.on('request', (r) => { if (!/^(?:blob|data):/.test(r.url()) && !r.url().startsWith(`${url}/`)) this.foreign.push(r.url()); });
    context.on('response', (r) => { if (r.status() >= 400) this.refused.push(`${String(r.status())} ${r.url().slice(url.length)}`); });
    context.on('page', (page) => {
      page.on('websocket', (s) => { this.foreign.push(s.url()); });
      page.on('pageerror', (e) => { this.console.push(`pageerror ${e.message}`); });
      page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !HEADER_NOTE.test(m.text())) this.console.push(m.text().slice(0, 300)); });
    });
  }

  /** A new tab with the RAILGUN view, or with the start page of the app when `view` is false. */
  public async open(view = true): Promise<App> {
    const page = await this.context.newPage();
    const app = new App(page, this, this.site.chain, this.say);
    await page.goto(`${this.site.url}/`);
    if (view) await app.go('railgun.nav');
    return app;
  }

  /** A tab of the same origin without the app: for changes to the storage that something else makes. */
  public async quietPage(): Promise<Page> {
    const page = await this.context.newPage();
    await page.goto(`${this.site.url}/privacy.html`);
    return page;
  }

  /** Requests to other origins, console errors and refused requests that no test asked for, and expected ones that did not come. */
  public surprises(): readonly string[] {
    const seen = [...this.console, ...this.refused];
    return [
      ...this.foreign.map((u) => `${this.name}: request to ${u}`),
      ...seen.filter((l) => !this.expected.some((e) => e.test(l))).map((l) => `${this.name}: ${l}`),
      ...this.expected.filter((e) => !seen.some((l) => e.test(l))).map((e) => `${this.name}: expected ${String(e)}`),
    ];
  }
}

/** The loopback server of the runtime project with one build of the app. */
export interface Site {
  readonly url: string;
  readonly chain: Chain;
  /** Writes `railgun-local.json`. Null takes the file away, which ends the approval. */
  readonly setConfig: (config: unknown) => void;
  readonly person: (name: string, tokens?: string) => Promise<Person>;
}

type StartServer = (o: { web: string; runtime: string; rpc: string; config: string; headers: 'hosting' }) => Promise<{ url: string; close: () => Promise<void> }>;

async function openSite(o: { build: BuildName; chain: Chain; browser: Browser; say: Say; undo: Array<() => Promise<void> | void>; people: Person[] }): Promise<Site> {
  const { startServer } = await loadTool<{ startServer: StartServer }>('railgun-runtime/serve/server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ghostpay-railgun-e2e-'));
  o.undo.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, 'railgun-local.json');
  const setConfig = (config: unknown): void => { if (config === null) rmSync(file, { force: true }); else writeFileSync(file, JSON.stringify(config)); };
  setConfig(o.chain.config);
  const server = await startServer({ web: distOf(o.build), runtime: RUNTIME_DIST, rpc: o.chain.rpc, config: file, headers: 'hosting' });
  o.undo.push(server.close);
  const site: Site = {
    url: server.url, chain: o.chain, setConfig,
    person: async (name, tokens = '100') => {
      const context = await o.browser.newContext({ acceptDownloads: true });
      o.undo.push(() => context.close());
      const wallet = new PublicWallet(await o.chain.account(tokens));
      await injectWallet(context, wallet);
      const person = new Person(name, context, wallet, site, o.say);
      o.people.push(person);
      return person;
    },
  };
  return site;
}

// Numbers, signs, line ends and tags that can stand between two words, and the cut word that can follow the last one.
const GAP = '(?:[^a-zA-Z<]|<[^<>]*>|listitem)';
const CUT = '(?:\\s*[a-z]{1,8}…)?';
const LISTED = `(?:${[...english].sort((a, b) => b.length - a.length).join('|')})`;
/** Four separate words of the BIP-39 list in a row, or five without a space. It needs no knowledge of the words. */
const ANY_WORDS = new RegExp(`(?<![a-z])(?:${LISTED}(?![a-z])(?:${GAP}{1,24}${LISTED}(?![a-z])){3,}|${LISTED}{5,})${CUT}`, 'g');

/** Takes recovery words and passphrases out of a text. */
export function cleaner(people: readonly Pick<Person, 'words'>[]): (text: string) => string {
  const words = people.flatMap((p) => p.words);
  const one = `(?:${words.join('|')})`;
  // A list on the page can come as one text without spaces, and Playwright cuts a long text in the middle of a word.
  const known = new RegExp(`${one}(?:${GAP}{0,24}${one})+${CUT}|\\b${one}\\b`, 'g');
  return (text) => {
    const t = text.replaceAll(PASS, '[passphrase]').replaceAll(FILE_PASS, '[passphrase]');
    return (words.length === 0 ? t : t.replace(known, '[words]')).replace(ANY_WORDS, '[words]');
  };
}

/** Cleans everything that Playwright keeps about a failure. */
function redact(info: TestInfo, clean: (text: string) => string): void {
  for (const error of info.errors) {
    const e = error as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(e)) if (typeof v === 'string') e[k] = clean(v);
  }
}

export const NOT_KEPT = 'The page may show recovery words that the test did not read, so its text is not kept.';
/**
 * Text of an open page for a failed test, without words and passphrases. Typed text is no part of it. There is no
 * picture: the masks of Playwright landed next to the fields on a scrolled page, so a picture could show the words.
 * V4E2E-5: while the page may show words that the test has not read, nothing of the page is kept.
 */
export async function keptText(person: Person, page: Page, clean: (text: string) => string): Promise<string> {
  if (person.unreadWords) return NOT_KEPT;
  return clean(await page.locator('main').innerText({ timeout: 5_000 }).catch(() => 'no page'));
}
async function keepPages(info: TestInfo, people: readonly Person[], clean: (text: string) => string): Promise<void> {
  for (const person of people) {
    for (const [i, page] of person.context.pages().entries()) writeFileSync(info.outputPath(`${person.name}-${String(i)}.txt`), await keptText(person, page, clean));
  }
}

export const test = base.extend<{ say: Say; openSite: (build: BuildName) => Promise<Site>; site: Site }, { chain: Chain }>({
  chain: [async ({}, use) => { // eslint-disable-line no-empty-pattern -- Playwright reads the needed fixtures from this pattern.
    const chain = await startChain();
    await use(chain);
    await chain.close();
  }, { scope: 'worker', timeout: 180_000 }],
  say: async ({ locale }, use) => { await use(textsOf((locale ?? 'en').split('-')[0] ?? 'en')); },
  openSite: async ({ browser, chain, say }, use, info) => {
    const undo: Array<() => Promise<void> | void> = [];
    const people: Person[] = [];
    const { implementationCodeHash, provenance } = chain.config.deployment;
    info.annotations.push(
      { type: 'browser', description: `${browser.browserType().name()} ${browser.version()}` },
      { type: 'contract-build', description: `${implementationCodeHash} ${provenance[0] ?? ''}` },
    );
    try {
      await use((build) => openSite({ build, chain, browser, say, undo, people }));
      const clean = cleaner(people);
      redact(info, clean);
      if (info.errors.length > 0) await keepPages(info, people, clean);
      // Every spec: nothing left the loopback origin, and the console has no error.
      const surprises = people.flatMap((p) => p.surprises()).map(clean);
      // V4E2E-4: `test.fail` accepts any error, also one from here. A known defect is no excuse for a surprise, so the mark ends.
      if (surprises.length > 0) info.expectedStatus = 'passed';
      expect(surprises).toEqual([]);
    } finally {
      for (const f of undo.reverse()) await f();
    }
  },
  /** The build with the view and the right pin. */
  site: async ({ openSite: open }, use) => { await use(await open('flag')); },
});

// ---------------------------------------------------------------- the RAILGUN view in one tab

type Rest<K, P extends string> = K extends `${P}${infer R}` ? R : never;
type RailgunKey = Rest<MessageKey, 'railgun.'>;
type HeadingKey = Rest<RailgunKey, 'h.'>;
export type Operation = 'deposit' | 'transfer' | 'withdrawal';

/** A proof, a scan and the start of the runtime are slow on a busy machine. */
const SLOW = 120_000;

export class App {
  public readonly view: Locator;
  /** The heading of the main panel. It names the state. */
  public readonly heading: Locator;
  /** The question that the app asks before the wallet gets a request. */
  public readonly disclosure: Locator;
  public constructor(public readonly page: Page, public readonly person: Person, public readonly chain: Chain, public readonly say: Say) {
    this.view = page.locator('.rg-view');
    this.heading = this.view.locator('h3[tabindex="-1"]:not(#railgun-recovery)');
    this.disclosure = page.locator('.wallet-disclosure-dialog');
  }

  public readonly x = (key: RailgunKey, values?: Readonly<Record<string, string>>): string => this.say(`railgun.${key}`, values);
  public readonly h = (key: HeadingKey): string => this.x(`h.${key}` as RailgunKey);
  public readonly button = (name: string | RegExp): Locator => this.view.getByRole('button', { name, exact: true });
  public readonly region = (key: HeadingKey): Locator => this.view.getByRole('region', { name: this.h(key), exact: true });
  /** The button that starts one of the three operations. */
  public readonly start = (op: Operation): Locator => this.region('move').getByRole('button', { name: this.h(op), exact: true });

  public async go(key: MessageKey): Promise<void> {
    await this.page.getByRole('navigation', { name: this.say('app.shell.main') }).getByRole('button', { name: this.say(key), exact: true }).click();
  }
  /** Waits for one of these states. */
  public async at(...keys: readonly HeadingKey[]): Promise<void> {
    await expect(this.heading).toHaveText(exact(keys.map(this.h)), { timeout: SLOW });
  }
  public async reload(): Promise<void> {
    await this.page.reload();
    await this.go('railgun.nav');
  }
  public async lock(): Promise<void> {
    await this.button(this.x('lock')).click();
    await this.at('locked');
  }
  public async unlock(): Promise<void> {
    await this.view.getByLabel(this.x('pass.label'), { exact: true }).fill(PASS);
    await this.button(this.x('unlock.button')).click();
  }
  public async tickAll(): Promise<void> {
    for (const box of await this.view.getByRole('checkbox').all()) await box.check();
  }

  // ---------------------------------------------------------------- the wallet

  /** Makes a wallet, reads the words from the page and types them back. */
  public async create(look: (name: string) => Promise<void> = () => Promise.resolve()): Promise<void> {
    await this.at('noVault');
    await look('no wallet');
    await this.newPassphrase(this.region('create'), PASS);
    await this.button(this.x('create.button')).click();
    await this.at('seedShow');
    this.person.unreadWords = true;
    await this.button(this.x('seed.show')).click();
    const items = this.view.locator('.rg-seed li');
    await expect(items).toHaveCount(12);
    const words = await items.allTextContents();
    expect(words.every((w) => english.includes(w)), 'every item is a word of the BIP-39 list and nothing else').toBe(true);
    this.person.words = words;
    this.person.unreadWords = false;
    await look('recovery words');
    await this.button(this.x('seed.written')).click();
    await this.at('seedConfirm');
    await expect(this.view.locator('.rg-seed')).toHaveCount(0);
    await this.typeWords();
    await look('confirm the words');
    await this.button(this.x('seed.confirm')).click();
    await this.at('wallet');
    const address = this.view.getByText(/^0zk1[a-z0-9]{100,}$/);
    await expect(address).toBeVisible();
    this.person.address = await address.innerText();
  }
  public async newPassphrase(form: Locator, passphrase: string): Promise<void> {
    await form.getByLabel(this.x('pass.new'), { exact: true }).fill(passphrase);
    await form.getByLabel(this.x('pass.repeat'), { exact: true }).fill(passphrase);
  }
  public async typeWords(form: Locator = this.view): Promise<void> {
    await form.getByLabel(this.x('words.label'), { exact: true }).fill(this.person.words.join(' '));
  }
  public async connect(look: (name: string) => Promise<void> = () => Promise.resolve()): Promise<void> {
    await this.button(this.x('public.find')).click();
    await this.button(this.x('public.connect', { name: WALLET })).click();
    await expect(this.disclosure).toBeVisible();
    await look('question before the wallet connects');
    await this.disclosure.locator('button.primary').click();
    await expect(this.view.getByText(this.x('public.connected', { name: WALLET }), { exact: true })).toBeVisible();
  }

  // ---------------------------------------------------------------- balances

  public get spendable(): Locator {
    return this.region('balances').locator('dl.details > div').filter({ hasText: this.x('bucket.spendable') }).locator('dt');
  }
  /** Scans up to a new block and expects exactly this amount. */
  public async expectBalance(amount: string): Promise<void> {
    const refresh = this.button(this.x('wallet.refresh'));
    const reading = this.view.getByText(this.x('wallet.refreshing'), { exact: true });
    await expect(reading).toHaveCount(0, { timeout: SLOW });
    await this.chain.mine(1);
    const block = String(await this.chain.head());
    await refresh.click();
    await expect(this.view.getByText(this.x('wallet.asOf', { block }), { exact: true })).toBeVisible({ timeout: SLOW });
    await expect(this.spendable).toHaveText(`${amount} ${this.chain.symbol}`);
  }

  // ---------------------------------------------------------------- a payment

  /** Fills the form of an operation and goes to its review. */
  public async compose(op: Operation, amount: string, to?: string): Promise<void> {
    await this.start(op).click();
    await this.at(op);
    await this.view.getByLabel(this.x('compose.amount'), { exact: true }).fill(amount);
    if (to !== undefined) await this.view.getByLabel(this.x(op === 'withdrawal' ? 'compose.to0x' : 'compose.to0zk'), { exact: true }).fill(to);
    await this.button(this.x('compose.next')).click();
    await this.at('review');
  }
  /** Confirms every item of the review. */
  public async authorize(): Promise<void> {
    await this.at('review');
    await this.tickAll();
    await this.button('Continue').click();
  }
  /** Answers the question of the app with "continue", so the wallet gets the request. */
  public async handOff(times = 1): Promise<void> {
    const { asked } = this.person.wallet;
    for (let i = 0; i < times; i += 1) {
      const before = asked.length;
      await expect(this.disclosure).toBeVisible({ timeout: SLOW });
      await this.disclosure.locator('button.primary').click();
      await expect.poll(() => asked.length).toBe(before + 1);
      await this.chain.mine(3); // the approval has to be confirmed before the deposit is asked for
    }
  }
  /** Mines blocks and checks the chain until the payment has a final result. */
  public async expectResult(text: string | RegExp): Promise<void> {
    await expect(async () => {
      await this.chain.mine(5);
      if (await this.heading.innerText() !== this.h('result')) await this.button(this.x('activity.check')).click({ timeout: 2_000 });
      await expect(this.heading).toHaveText(this.h('result'), { timeout: 3_000 });
    }).toPass({ timeout: SLOW });
    await expect(this.view).toContainText(text);
  }
  public async toWallet(): Promise<void> {
    await this.button(this.x('activity.toWallet')).click();
    await this.at('wallet');
  }
  /** Opens the newest payment of the list. */
  public async openNewest(): Promise<void> {
    await this.region('payments').getByRole('button').first().click();
  }
  /** Shields tokens from the public wallet, which has to be connected. Two requests: the token approval and the deposit. */
  public async deposit(amount: string): Promise<void> {
    await this.compose('deposit', amount);
    await this.authorize();
    await this.handOff(2);
    await this.expectResult(CONFIRMED);
    await this.toWallet();
  }
  /** "Stop waiting" with its review. */
  public async stopWaiting(confirm: string): Promise<void> {
    await this.button(/^Stop waiting/).first().click();
    await this.at('abandon');
    await this.tickAll();
    await this.button(confirm).click();
    await this.at('result');
  }

  // ---------------------------------------------------------------- recovery

  /** Saves the encrypted backup file and gives its text. */
  public async backup(): Promise<string> {
    const box = this.region('backupFile');
    await this.newPassphrase(box, FILE_PASS);
    const [download] = await Promise.all([this.page.waitForEvent('download'), box.getByRole('button', { name: this.x('backup.button'), exact: true }).click()]);
    const chunks: Buffer[] = [];
    for await (const c of await download.createReadStream()) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }
  /** Fills the restore form of a browser without a wallet and starts. `file` null: the words alone. */
  public async restore(file: string | null): Promise<void> {
    await this.at('noVault');
    const form = this.region('restore');
    await form.getByRole('radio', { name: this.x(file === null ? 'restore.fromWords' : 'restore.fromFile'), exact: true }).check();
    await this.typeWords(form);
    if (file !== null) {
      await form.locator('input[type="file"]').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(file) });
      await form.getByLabel(this.x('restore.filePass'), { exact: true }).fill(FILE_PASS);
    }
    await this.newPassphrase(form, PASS);
    await form.getByRole('button', { name: this.x('restore.button'), exact: true }).click();
  }
  /** "Restore from the chain" for a wallet that is still in this browser. */
  public async restoreAgain(): Promise<void> {
    const form = this.region('needsRecovery').getByRole('region', { name: this.x('restore.again'), exact: true });
    await this.typeWords(form);
    await form.getByRole('button', { name: this.x('restore.again'), exact: true }).click();
  }
  /** The shipped policy (OD-18 is open): a lost payment record cannot be accepted, the balance is shown, and nothing can be paid. */
  public async expectViewOnly(balance: string): Promise<void> {
    await this.at('viewOnly');
    await expect(this.view).toContainText('Spending after a lost payment record is switched off in this app. Spending stays blocked; your balance stays visible.');
    await expect(this.view.getByRole('checkbox')).toHaveCount(0);
    await this.button(this.x('recovery.viewOnly')).click();
    await this.at('wallet');
    await this.expectBalance(balance);
    await this.expectBlocked('block.journalLost');
  }
  /** The three operations are closed, and the page says why. */
  public async expectBlocked(why: RailgunKey): Promise<void> {
    await expect(this.region('move').getByText(this.x(why), { exact: true })).toBeVisible();
    for (const op of ['deposit', 'transfer', 'withdrawal'] as const) await expect(this.start(op)).toBeDisabled();
  }

  /** Whether the document or a field of it holds this text. */
  public async holds(text: string): Promise<boolean> {
    return this.page.evaluate((t) => document.documentElement.outerHTML.includes(t) || [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].some((f) => f.value.includes(t)), text);
  }
}

export const CONFIRMED = 'Confirmed on chain';
