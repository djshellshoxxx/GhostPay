import { readFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Page, type Route, type Worker } from '@playwright/test';
import { eip712DomainSeparator, erc20MetadataAbi } from '@ghostpay/chain-adapters';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeFunctionResult } from 'viem';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER } from '../src/test/fakeManifest';
import { CORS, FAKE_CODE, RPC, SEL, TEST_USDC, stageVerifiedErc20Payment, word, type MockNetworkState } from './flowMocks';
import { ORIGIN, generateKeys } from './helpers';

const PROFILE = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full';
const IS_LEAN = PROFILE === 'lean';

const CORE_VIEWS = ['home', 'seller', 'create', 'pay', 'scan', 'sweep', 'registry', 'settings', 'about'] as const;
const C01_NAV_LABELS = [
  'Home',
  'Seller keys',
  'Create invoice',
  'Pay',
  'Scan and receive',
  'Sweep',
  'Settings',
  'About and privacy',
] as const;

const KEYSTORE_PASS = 'cedar orbit velvet lantern harbor';
const VAULT_PASS = 'amber falcon quiet meadow river';

const STOPPED_CONTROL_OR_HEADING =
  /ghost\s*tips?|ghost\s*pos|pos\s*terminal|ghost\s*store|storefront|ghost\s*id|ghost\s*teams?|ghost\s*bridge|p2p[- ]?off[- ]?ramp|fiat\s*conversion|merchant\s*dashboard|aggregate\s*analytics|device\s*sync(?:hronization)?|encrypted\s*sync|multi[- ]?chain\s*rout|cross[- ]?chain\s*rout/i;
const STOPPED_BRAND_TEXT =
  /ghosttips|ghostpos|ghoststore|ghostid|ghostteams|ghostbridge|p2p-offramp|merchant dashboard|fiat conversion|multi-chain routing|encrypted device sync/i;

interface KeystoreHeader {
  readonly metaAddress: string;
  readonly signer: string;
}

interface ReferenceReader {
  decryptSellerKeystore(text: string, passphrase: string): Promise<{
    readonly header: KeystoreHeader;
    readonly spendingKey: Uint8Array;
    readonly viewingKey: Uint8Array;
  }>;
  wipe(...buffers: (Uint8Array | undefined)[]): void;
}

const READER_URL = new URL('../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url);
async function loadRecoveryReader(): Promise<ReferenceReader> {
  return (await import(READER_URL.href)) as ReferenceReader;
}

interface JsonRpcPayload {
  readonly id?: number;
  readonly method?: string;
  readonly params?: readonly unknown[];
}

interface MockRpcController {
  readonly offOrigin: string[];
  readonly rpcRequests: { readonly method: string; readonly params: readonly unknown[] }[];
  armReceiptHold(): { readonly waitHeld: () => Promise<void>; readonly release: () => void };
}

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => {
    errors.push(err.message);
  });
  return errors;
}

async function installOffOriginGuard(page: Page): Promise<string[]> {
  const offOrigin: string[] = [];
  await page.route('**/*', async (route: Route) => {
    const rawUrl = route.request().url();
    const url = new URL(rawUrl);
    if (url.origin === ORIGIN || ['data:', 'blob:', 'about:'].includes(url.protocol)) {
      await route.continue();
      return;
    }
    offOrigin.push(rawUrl);
    await route.abort();
  });
  return offOrigin;
}

async function installMockRpc(
  page: Page,
  state: MockNetworkState,
  opts: { readonly tokenBalance?: bigint } = {},
): Promise<MockRpcController> {
  const offOrigin = await installOffOriginGuard(page);
  const rpcRequests: { readonly method: string; readonly params: readonly unknown[] }[] = [];

  let receiptHold:
    | {
        hit: boolean;
        readonly gate: Promise<void>;
        readonly release: () => void;
      }
    | undefined;

  await page.route(`${RPC}/**`, async (route: Route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS }).catch(() => undefined);
      return;
    }

    const rawBody = req.postData();
    const parsed: unknown = rawBody === null || rawBody === '' ? {} : (JSON.parse(rawBody) as unknown);
    const body = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as JsonRpcPayload;
    const id = typeof body.id === 'number' ? body.id : 1;
    const method = typeof body.method === 'string' ? body.method : '';
    const params: readonly unknown[] = Array.isArray(body.params) ? (body.params as readonly unknown[]) : [];
    rpcRequests.push({ method, params });

    const reply = (result: unknown): Promise<void> =>
      route
        .fulfill({
          status: 200,
          headers: { ...CORS, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, result }),
        })
        .catch(() => undefined);

    switch (method) {
      case 'eth_chainId':
        await reply('0x14a34');
        return;
      case 'eth_blockNumber':
        await reply('0x1f4');
        return;
      case 'eth_getBlockByNumber': {
        const rawBlock = typeof params[0] === 'string' ? params[0] : '0x0';
        const parsedNum = rawBlock === 'latest' || rawBlock === 'finalized' ? 500 : Number.parseInt(rawBlock, 16);
        const n = Number.isFinite(parsedNum) && parsedNum >= 0 ? parsedNum : 0;
        const hashOf = (block: number): string => `0x${block.toString(16).padStart(64, '0')}`;
        await reply({
          number: `0x${n.toString(16)}`,
          hash: hashOf(n),
          parentHash: hashOf(Math.max(0, n - 1)),
          timestamp: `0x${(state.blockTimestamp ?? 0x6b49d200).toString(16)}`,
        });
        return;
      }
      case 'eth_getLogs': {
        const rawFilter: unknown = params[0];
        const filter = (typeof rawFilter === 'object' && rawFilter !== null ? rawFilter : {}) as {
          readonly fromBlock?: string;
          readonly toBlock?: string;
          readonly address?: string | readonly string[];
          readonly topics?: readonly (string | readonly string[] | null)[];
        };
        const from = Number.parseInt(filter.fromBlock ?? '0x0', 16);
        const to = Number.parseInt(filter.toBlock ?? '0x0', 16);
        const wantAddresses =
          filter.address === undefined
            ? undefined
            : (Array.isArray(filter.address) ? filter.address : [filter.address]).map((a) => String(a).toLowerCase());
        const matched = (state.logs ?? []).filter((raw) => {
          const log = raw as { readonly blockNumber: string; readonly address: string; readonly topics: readonly string[] };
          const n = Number.parseInt(log.blockNumber, 16);
          if (n < from || n > to) return false;
          if (wantAddresses !== undefined && !wantAddresses.includes(log.address.toLowerCase())) return false;
          return (filter.topics ?? []).every((want, i) => {
            if (want === null || want === undefined) return true;
            const accepted = Array.isArray(want) ? want : [want];
            return accepted.some((candidate) => String(candidate).toLowerCase() === log.topics[i]?.toLowerCase());
          });
        });
        await reply(matched);
        return;
      }
      case 'eth_getTransactionReceipt': {
        const activeHold = receiptHold;
        if (activeHold !== undefined) {
          activeHold.hit = true;
          await activeHold.gate;
        }
        const txHash = (typeof params[0] === 'string' ? params[0] : '').toLowerCase();
        await reply(state.evidence?.get(txHash)?.receipt ?? null);
        return;
      }
      case 'eth_getTransactionByHash': {
        const txHash = (typeof params[0] === 'string' ? params[0] : '').toLowerCase();
        await reply(state.evidence?.get(txHash)?.transaction ?? null);
        return;
      }
      case 'eth_gasPrice':
        await reply('0x3b9aca00');
        return;
      case 'eth_getCode':
        await reply(FAKE_CODE[(typeof params[0] === 'string' ? params[0] : '').toLowerCase()] ?? '0x');
        return;
      case 'eth_call': {
        const call = (typeof params[0] === 'object' && params[0] !== null ? params[0] : {}) as {
          readonly to?: string;
          readonly data?: string;
        };
        const to = (call.to ?? '').toLowerCase();
        const data = call.data ?? '';
        const selector = data.slice(0, 10);
        if (to === FAKE_ROUTER) {
          if (selector === SEL('FEE_RECIPIENT()')) {
            await reply(word(FAKE_FEE_RECIPIENT));
            return;
          }
          if (selector === SEL('ANNOUNCER()')) {
            await reply(word(FAKE_ANNOUNCER));
            return;
          }
          if (selector === SEL('FEE_BPS()')) {
            await reply(word((25).toString(16)));
            return;
          }
        }
        if (to === TEST_USDC) {
          if (selector === '0x70a08231') {
            await reply(word((opts.tokenBalance ?? 5_000_000n).toString(16)));
            return;
          }
          if (selector === SEL('allowance(address,address)')) {
            await reply(word('0'));
            return;
          }
          if (selector === SEL('name()')) {
            await reply(encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' }));
            return;
          }
          if (selector === SEL('nonces(address)')) {
            await reply(word('0'));
            return;
          }
          if (selector === SEL('DOMAIN_SEPARATOR()')) {
            await reply(
              eip712DomainSeparator({
                name: 'USDC',
                version: '2',
                chainId: 84532,
                verifyingContract: TEST_USDC,
              }),
            );
            return;
          }
        }
        await reply(null);
        return;
      }
      default:
        await reply(null);
    }
  });

  return {
    offOrigin,
    rpcRequests,
    armReceiptHold() {
      let releaseFn: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        releaseFn = resolve;
      });
      const hold = { hit: false, gate, release: releaseFn };
      receiptHold = hold;
      return {
        waitHeld: async () => {
          await expect.poll(() => hold.hit, { timeout: 20_000 }).toBe(true);
        },
        release: () => {
          receiptHold = undefined;
          hold.release();
        },
      };
    },
  };
}

async function assertNoSecretLeaks(
  page: Page,
  context: BrowserContext,
  secrets: readonly string[],
  options: { readonly expectVaultRecord: boolean },
): Promise<void> {
  await expect(page.getByRole('contentinfo').getByRole('region', { name: 'Browser self-checks' })).not.toContainText(
    'Checking local browser capabilities',
  );
  expect(await context.cookies()).toEqual([]);

  const snapshot = await page.evaluate(async () => {
    const localEntries = Object.fromEntries(Object.entries(localStorage));
    const sessionEntries = Object.fromEntries(Object.entries(sessionStorage));
    const inputValues = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].map(
      (el) => el.value,
    );
    const bodyText = document.body.innerText;
    const html = document.documentElement.outerHTML;
    const dbs = 'databases' in indexedDB ? await indexedDB.databases() : [];
    const idb: Record<string, Record<string, unknown[]>> = {};
    for (const info of dbs) {
      if (info.name === undefined) continue;
      const dbName = info.name;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(new Error(`Failed to open IndexedDB ${dbName}`));
      });
      const stores: Record<string, unknown[]> = {};
      for (const storeName of Array.from(db.objectStoreNames)) {
        stores[storeName] = await new Promise<unknown[]>((resolve) => {
          const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : [req.result]);
        });
      }
      idb[dbName] = stores;
      db.close();
    }
    return {
      localText: JSON.stringify(localEntries),
      sessionText: JSON.stringify(sessionEntries),
      idbText: JSON.stringify(idb),
      vaultRecords: idb['ghostpay-encrypted-seller-vault']?.['vault'] ?? [],
      inputText: JSON.stringify(inputValues),
      bodyText,
      html,
    };
  });

  expect(snapshot.localText).not.toMatch(/[0-9a-fA-F]{64}/);
  expect(snapshot.sessionText).not.toMatch(/[0-9a-fA-F]{64}/);
  for (const secret of secrets) {
    const lower = secret.toLowerCase();
    for (const surface of [
      snapshot.localText,
      snapshot.sessionText,
      snapshot.idbText,
      snapshot.inputText,
      snapshot.bodyText,
      snapshot.html,
    ]) {
      expect(surface.toLowerCase()).not.toContain(lower);
    }
  }
  if (options.expectVaultRecord) {
    expect(snapshot.vaultRecords).toHaveLength(1);
    const rawVault = snapshot.vaultRecords[0];
    expect(typeof rawVault).toBe('string');
    const envelope = JSON.parse(String(rawVault)) as {
      readonly v?: unknown;
      readonly kdf?: unknown;
      readonly cipher?: unknown;
      readonly ciphertext?: unknown;
    };
    expect(envelope.v).toBe(1);
    expect(envelope.kdf).toBe('scrypt');
    expect(envelope.cipher).toBe('AES-256-GCM');
    expect(typeof envelope.ciphertext).toBe('string');
  }
}

async function assertZeroMobileOverflow(page: Page, label: string): Promise<void> {
  const layout = await page.evaluate(() => {
    const innerWidth = window.innerWidth;
    const docScrollWidth = document.documentElement.scrollWidth;
    const bodyScrollWidth = document.body.scrollWidth;
    const overflowing = [...document.querySelectorAll<HTMLElement>('button, input, select, textarea, summary, a')]
      .filter((element) => element.checkVisibility())
      .map((element) => ({ tag: element.tagName, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1))
      .map(({ tag, rect }) => ({ tag, left: rect.left, right: rect.right }));
    return { innerWidth, docScrollWidth, bodyScrollWidth, overflowing };
  });
  expect(layout.innerWidth, `${label}: viewport width`).toBe(390);
  expect(layout.docScrollWidth, `${label}: documentElement.scrollWidth`).toBeLessThanOrEqual(layout.innerWidth + 1);
  expect(layout.bodyScrollWidth, `${label}: body.scrollWidth`).toBeLessThanOrEqual(layout.innerWidth + 1);
  expect(layout.overflowing, `${label}: visible controls overflowing viewport`).toEqual([]);
}

function relativeLuminance(rgb: string): number {
  const channels = (rgb.match(/\d+/g) ?? []).slice(0, 3).map((value) => {
    const c = Number(value) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const [r = 0, g = 0, b = 0] = channels;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test.describe('C01 stealth receiving QA (full and lean)', () => {
  test('stealth keygen, encrypted backup download, vault lock/unlock, reload and clean-storage recovery without secret leaks', async ({
    browser,
    context,
    page,
  }) => {
    test.setTimeout(180_000);
    const kdfExpect = expect.configure({ timeout: 45_000 });
    const pageErrors = trackPageErrors(page);
    const offOrigin = await installOffOriginGuard(page);

    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await nav.getByRole('button', { name: 'Seller keys', exact: true }).click();
    const seller = page.locator('section[aria-labelledby="keys-h"]');

    await seller.getByRole('button', { name: 'Generate new keys', exact: true }).click();
    await expect(seller.getByText('New keys generated in memory.', { exact: true })).toBeVisible();
    const signerCode = seller.locator('code', { hasText: /^0[23][0-9a-f]{64}$/ });
    await expect(signerCode).toBeVisible();
    const signerPublicKey = (await signerCode.textContent()) ?? '';

    // Download encrypted keystore backup first and verify it so BackupGate lifts cleanly without waiver.
    await seller.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(KEYSTORE_PASS);
    await seller.getByLabel('Repeat passphrase', { exact: true }).fill(KEYSTORE_PASS);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 60_000 }),
      seller.getByRole('button', { name: 'Download encrypted keystore', exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('ghostpay-keystore.json');
    const keystorePath = await download.path();
    const keystoreJson = await readFile(keystorePath, 'utf8');
    expect(keystoreJson).not.toContain(KEYSTORE_PASS);
    await kdfExpect(seller.getByText(/^Encrypted keystore downloaded\./)).toBeVisible();

    await seller.getByLabel('Downloaded keystore file', { exact: true }).setInputFiles(keystorePath);
    await seller.getByLabel('Keystore passphrase', { exact: true }).fill(KEYSTORE_PASS);
    await seller.getByRole('button', { name: 'Verify backup', exact: true }).click();
    await kdfExpect(seller.getByText(/^Backup verified:/)).toBeVisible();

    const metaCode = seller.locator('code', { hasText: /^st:eth:0x/ });
    await expect(metaCode).toBeVisible();
    const metaAddress = (await metaCode.textContent()) ?? '';

    const reader = await loadRecoveryReader();
    const decrypted = await reader.decryptSellerKeystore(keystoreJson, KEYSTORE_PASS);
    let spendingHex: string;
    let viewingHex: string;
    try {
      expect(decrypted.header.metaAddress).toBe(metaAddress);
      expect(decrypted.header.signer).toBe(signerPublicKey);
      spendingHex = bytesToHex(decrypted.spendingKey);
      viewingHex = bytesToHex(decrypted.viewingKey);
    } finally {
      reader.wipe(decrypted.spendingKey, decrypted.viewingKey);
    }
    const secrets = [spendingHex, viewingHex, KEYSTORE_PASS, VAULT_PASS] as const;

    // Save optional encrypted browser vault.
    await expect(seller.getByRole('heading', { name: 'Optional encrypted browser vault' })).toBeVisible();
    await seller.getByLabel('New vault passphrase (14+ characters)', { exact: true }).fill(VAULT_PASS);
    await seller.getByLabel('Repeat vault passphrase', { exact: true }).fill(VAULT_PASS);
    await seller.getByRole('button', { name: 'Save encrypted vault in this browser', exact: true }).click();
    await kdfExpect(
      seller.getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true }),
    ).toBeVisible();
    await assertNoSecretLeaks(page, context, secrets, { expectVaultRecord: true });

    // Lock / wipe keys from memory, reject wrong passphrase, reload, and unlock with right passphrase.
    await seller.getByRole('button', { name: 'Wipe keys from memory', exact: true }).click();
    await expect(seller.getByText('Keys wiped from memory.', { exact: true })).toBeVisible();
    await expect(seller.getByRole('button', { name: 'Generate new keys', exact: true })).toBeVisible();
    await expect(seller.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

    await seller.getByLabel('Vault passphrase', { exact: true }).fill('wrong vault passphrase here');
    await seller.getByRole('button', { name: 'Unlock saved vault', exact: true }).click();
    await kdfExpect(seller.getByRole('alert')).toBeVisible();
    await expect(seller.getByLabel('Vault passphrase', { exact: true })).toHaveValue('');
    await expect(seller.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

    await page.reload();
    await nav.getByRole('button', { name: 'Seller keys', exact: true }).click();
    await expect(seller.getByRole('heading', { name: 'Encrypted seller vault saved in this browser' })).toBeVisible();
    await expect(seller.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

    await seller.getByLabel('Vault passphrase', { exact: true }).fill(VAULT_PASS);
    await seller.getByRole('button', { name: 'Unlock saved vault', exact: true }).click();
    await kdfExpect(seller.getByText(metaAddress, { exact: true })).toBeVisible();
    await expect(seller.getByText(signerPublicKey, { exact: true })).toBeVisible();
    await expect(seller.getByLabel('Vault passphrase', { exact: true })).toHaveValue('');
    await assertNoSecretLeaks(page, context, secrets, { expectVaultRecord: true });

    // Clean-storage recovery from the downloaded keystore file in a fresh context with zero browser storage.
    const cleanContext = await browser.newContext({ baseURL: ORIGIN, serviceWorkers: 'block' });
    try {
      const cleanPage = await cleanContext.newPage();
      const cleanErrors = trackPageErrors(cleanPage);
      const cleanOffOrigin = await installOffOriginGuard(cleanPage);
      await cleanPage.goto('/');
      await cleanPage.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys', exact: true }).click();
      const cleanSeller = cleanPage.locator('section[aria-labelledby="keys-h"]');
      await expect(cleanSeller.getByRole('button', { name: 'Unlock saved vault', exact: true })).toHaveCount(0);
      await cleanSeller.getByText('Import an encrypted keystore', { exact: true }).click();

      await cleanSeller.getByLabel('Keystore file', { exact: true }).setInputFiles(keystorePath);
      await cleanSeller.getByLabel('Passphrase', { exact: true }).fill('wrong keystore passphrase here');
      await cleanSeller.getByRole('button', { name: 'Decrypt and load', exact: true }).click();
      await kdfExpect(cleanSeller.getByRole('alert')).toBeVisible();
      await expect(cleanSeller.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

      await cleanSeller.getByLabel('Keystore file', { exact: true }).setInputFiles(keystorePath);
      await cleanSeller.getByLabel('Passphrase', { exact: true }).fill(KEYSTORE_PASS);
      await cleanSeller.getByRole('button', { name: 'Decrypt and load', exact: true }).click();
      await kdfExpect(cleanSeller.getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible();
      await expect(cleanSeller.getByText(metaAddress, { exact: true })).toBeVisible();
      await expect(cleanSeller.getByText(signerPublicKey, { exact: true })).toBeVisible();
      await assertNoSecretLeaks(cleanPage, cleanContext, secrets, { expectVaultRecord: false });
      expect(cleanOffOrigin).toEqual([]);
      expect(cleanErrors).toEqual([]);
    } finally {
      await cleanContext.close();
    }

    expect(offOrigin).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('scan, cancel mid-flight, deep-scan toggle and RPC/Tor privacy disclosures', async ({ page }) => {
    test.setTimeout(120_000);
    const state: MockNetworkState = {};
    const rpcMock = await installMockRpc(page, state);
    const pageErrors = trackPageErrors(page);
    const workers: Worker[] = [];
    const closedWorkers = new Set<Worker>();
    page.on('worker', (worker) => {
      workers.push(worker);
      worker.on('close', () => {
        closedWorkers.add(worker);
      });
    });

    await page.goto('/');
    const metaAddress = await generateKeys(page);

    // Configure Base Sepolia (84532) RPC URL and Tor Browser transport in Settings UI.
    const nav = page.getByRole('navigation', { name: 'Main' });
    await nav.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Base Sepolia RPC URL', { exact: true }).fill(RPC);
    await page.getByRole('button', { name: 'Test Base Sepolia', exact: true }).click();
    await expect(page.getByText('Connected. The endpoint reports the expected chain id.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Save settings', exact: true }).click();
    await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();

    await page.getByLabel('Scan transport', { exact: true }).selectOption('tor-browser');
    await page.getByRole('button', { name: 'Save scan privacy', exact: true }).click();
    await expect(page.getByText('Scan privacy settings saved. They apply to the next scan.', { exact: true })).toBeVisible();

    // Inspect RPC and Tor privacy disclosure panels on Scan and receive.
    await nav.getByRole('button', { name: 'Scan and receive', exact: true }).click();
    const scan = page.locator('section[aria-labelledby="scan-h"]');
    await expect(scan.locator('strong', { hasText: /RPC privacy/ })).toBeVisible();
    await expect(scan.getByText(/Your RPC provider sees your IP address, scan ranges, and logs\./)).toBeVisible();

    const disclosure = scan.locator('details', {
      has: page.locator('summary', { hasText: 'What each party learns with your scan privacy settings' }),
    });
    await expect(disclosure).not.toHaveAttribute('open');
    await disclosure.locator('summary').click();
    await expect(disclosure).toHaveAttribute('open', '');
    await expect(disclosure).toContainText('your IP address unless you really opened this page in Tor Browser');
    await expect(disclosure).toContainText('You are responsible for using Tor Browser; this page cannot verify it.');
    await expect(disclosure).toContainText('GhostPay cannot route, check or see that traffic.');
    await expect(disclosure).toContainText('None of these options hides anything on-chain.');
    await expect(disclosure).toContainText('This hides your IP from the server, not what you send or what is on-chain.');
    expect(rpcMock.offOrigin).toEqual([]);

    // First scan creates a checkpoint so Resume from checkpoint appears checked.
    await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await scan.getByLabel('Start block', { exact: true }).fill('0');
    await scan.getByRole('button', { name: 'Start scan', exact: true }).click();
    await expect(scan.getByText(/Finished\. 0 announcements checked, 0 payments found\./)).toBeVisible();
    expect(workers).toHaveLength(1);
    const firstWorker = workers[0];
    if (firstWorker === undefined) throw new Error('Expected first scanner worker');
    await expect.poll(() => closedWorkers.has(firstWorker)).toBe(true);

    const checkpointHint = scan.getByText(/^A checkpoint exists at block \d+\./);
    await expect(checkpointHint).toBeVisible();
    const checkpointBeforeCancel = (await checkpointHint.textContent()) ?? '';
    const resumeBox = scan.getByLabel('Resume from checkpoint', { exact: true });
    const deepBox = scan.getByLabel('Deep scan (also check wrong view tags)', { exact: true });
    await expect(resumeBox).toBeChecked();
    await expect(deepBox).not.toBeChecked();

    // Toggling deep-scan on must automatically uncheck Resume from checkpoint and show warning.
    await deepBox.check();
    await expect(deepBox).toBeChecked();
    await expect(resumeBox).not.toBeChecked();
    await expect(scan.getByText(/Deep scan spends substantially more CPU per router announcement/)).toBeVisible();

    // Stage a real verified ERC-20 payment and pause mid-verification on eth_getTransactionReceipt, then Cancel.
    stageVerifiedErc20Payment(state, metaAddress, 120);
    const hold = rpcMock.armReceiptHold();
    const startButton = scan.getByRole('button', { name: 'Start scan', exact: true });
    const cancelButton = scan.getByRole('button', { name: 'Cancel', exact: true });

    await scan.getByLabel('Start block', { exact: true }).fill('0');
    await expect(resumeBox).not.toBeChecked();
    try {
      await startButton.click();
      await hold.waitHeld();
      expect(workers).toHaveLength(2);
      await expect(startButton).toBeDisabled();
      await expect(cancelButton).toBeEnabled();
      await cancelButton.click();
    } finally {
      hold.release();
    }

    const secondWorker = workers[1];
    if (secondWorker === undefined) throw new Error('Expected second scanner worker');
    await expect.poll(() => closedWorkers.has(secondWorker)).toBe(true);
    await expect(scan.getByText(/^Cancelled\./)).toBeVisible();
    await expect(startButton).toBeEnabled();
    await expect(cancelButton).toBeDisabled();
    await page.waitForLoadState('networkidle');

    // Confirm no stale matches were committed and the prior checkpoint was preserved unchanged.
    await expect(scan.locator('.matches > li')).toHaveCount(0);
    await expect(scan.getByText('No payments found yet.', { exact: true })).toBeVisible();
    await expect(scan.getByRole('button', { name: 'Sweep this payment', exact: true })).toHaveCount(0);
    await expect(scan.getByRole('alert')).toHaveCount(0);
    await expect(scan.getByText(checkpointBeforeCancel, { exact: true })).toBeVisible();

    // Verify RPC requests leaked no secret material or meta-address.
    const serializedRpc = JSON.stringify(rpcMock.rpcRequests);
    expect(serializedRpc).not.toContain(metaAddress);
    expect(rpcMock.offOrigin).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('appearance, keyboard navigation, reduced motion and mobile viewport (390x844) QA', async ({ page }) => {
    test.setTimeout(120_000);
    const state: MockNetworkState = {};
    const rpcMock = await installMockRpc(page, state, { tokenBalance: 5_000_000n });
    const pageErrors = trackPageErrors(page);

    await page.setViewportSize({ width: 1280, height: 850 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    await page.goto('/');

    // Keyboard navigation: Tab through primary C01 nav controls and activate routes via Enter.
    const nav = page.getByRole('navigation', { name: 'Main' });
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to content', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(nav.getByRole('button', { name: 'Home', exact: true })).toBeFocused();
    await expect(nav.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');

    for (const label of C01_NAV_LABELS.slice(1, 6)) {
      await page.keyboard.press('Tab');
      await expect(nav.getByRole('button', { name: label, exact: true })).toBeFocused();
    }

    for (const label of C01_NAV_LABELS) {
      const btn = nav.getByRole('button', { name: label, exact: true });
      const changesRoute = (await btn.getAttribute('aria-current')) !== 'page';
      await btn.focus();
      await expect(btn).toBeFocused();
      await btn.press('Enter');
      await expect(btn).toHaveAttribute('aria-current', 'page');
      await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
      if (changesRoute) await expect(page.getByRole('main')).toBeFocused();
      await expect(page.getByRole('main').getByRole('heading', { level: 2 })).toBeVisible();
    }

    // Generate keys via keyboard and inspect reduced motion on the Seller keys QR frame.
    await nav.getByRole('button', { name: 'Seller keys', exact: true }).focus();
    await page.keyboard.press('Enter');
    const seller = page.locator('section[aria-labelledby="keys-h"]');
    const generateBtn = seller.getByRole('button', { name: 'Generate new keys', exact: true });
    await generateBtn.focus();
    await expect(generateBtn).toBeFocused();
    await generateBtn.press('Enter');
    await seller.getByLabel(/To continue without a backup, type/).fill('continue without backup');
    const waiveBtn = seller.getByRole('button', { name: 'Continue without a backup', exact: true });
    await waiveBtn.focus();
    await waiveBtn.press('Enter');
    const metaCode = seller.locator('code', { hasText: /^st:eth:0x/ });
    await expect(metaCode).toBeVisible();
    const metaAddress = (await metaCode.textContent()) ?? '';

    const qrFrame = seller.locator('.qr-frame').first();
    await expect(qrFrame).toBeVisible();
    expect(await qrFrame.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0.2s');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    expect(await qrFrame.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0s');
    expect(await page.locator('body').evaluate((el) => getComputedStyle(el).scrollBehavior)).toBe('auto');

    // Configure Base Sepolia RPC + System theme so dark and light color schemes are both verified.
    await nav.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Base Sepolia RPC URL', { exact: true }).fill(RPC);
    await page.getByLabel('Theme', { exact: true }).selectOption('system');
    await page.getByRole('button', { name: 'Save settings', exact: true }).click();
    await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');

    for (const scheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const colors = await page.evaluate(() => ({
        bg: getComputedStyle(document.body).backgroundColor,
        fg: getComputedStyle(document.body).color,
      }));
      expect(colors.bg).toBe(scheme === 'dark' ? 'rgb(14, 17, 22)' : 'rgb(247, 248, 250)');
      expect(colors.bg).not.toBe(colors.fg);
      const l1 = relativeLuminance(colors.bg);
      const l2 = relativeLuminance(colors.fg);
      const contrastRatio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      expect(contrastRatio).toBeGreaterThan(7);
    }

    // Mobile viewport (390x844) zero horizontal overflow on Seller keys, Scan, and Sweep views.
    stageVerifiedErc20Payment(state, metaAddress, 120);
    await page.setViewportSize({ width: 390, height: 844 });

    await nav.getByRole('button', { name: 'Seller keys', exact: true }).click();
    await expect(seller.locator('code', { hasText: /^st:eth:0x/ })).toBeVisible();
    await assertZeroMobileOverflow(page, 'Seller keys (390x844)');

    await nav.getByRole('button', { name: 'Scan and receive', exact: true }).click();
    const scan = page.locator('section[aria-labelledby="scan-h"]');
    await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await scan.getByLabel('Start block', { exact: true }).fill('0');
    await scan.getByRole('button', { name: 'Start scan', exact: true }).click();
    await expect(scan.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
    await assertZeroMobileOverflow(page, 'Scan and receive with match (390x844)');

    await scan.getByRole('button', { name: 'Sweep this payment', exact: true }).click();
    const sweep = page.locator('section[aria-labelledby="sw-h"]');
    await expect(sweep.getByRole('heading', { level: 2, name: 'Sweep' })).toBeVisible();
    await sweep.getByRole('button', { name: 'Read balance from the Settings RPC', exact: true }).click();
    await expect(sweep.getByText('5 USDC', { exact: true })).toBeVisible();
    await assertZeroMobileOverflow(page, 'Sweep with payment (390x844)');

    expect(rpcMock.offOrigin).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('November 25 stopped features expose no navigation items, routes, or enabled controls in live UI DOM', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const pageErrors = trackPageErrors(page);
    const offOrigin = await installOffOriginGuard(page);

    // Direct fragment/query probes to stopped-product paths stay safely on Home with zero stopped UI.
    for (const probe of [
      '/#ghosttips',
      '/#ghostpos',
      '/#ghoststore',
      '/#ghostid',
      '/#ghostteams',
      '/#ghostbridge',
      '/#dashboard',
      '/#fiat',
      '/#sync',
      '/#multichain',
      '/?view=ghoststore',
    ]) {
      await page.goto(probe);
      await expect(page.getByRole('heading', { level: 2, name: 'What do you want to do?' })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Home', exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
    }

    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Main' });
    const navButtons = await nav.locator('button[data-view]').evaluateAll((buttons) =>
      buttons.map((button) => ({
        view: button.getAttribute('data-view') ?? '',
        label: (button.textContent ?? '').trim(),
      })),
    );

    const allowedViews: ReadonlySet<string> = new Set(
      IS_LEAN ? CORE_VIEWS : [...CORE_VIEWS, 'btc', 'solana', 'tron'],
    );
    for (const coreView of CORE_VIEWS) {
      expect(navButtons.some((item) => item.view === coreView)).toBe(true);
    }
    for (const item of navButtons) {
      expect(allowedViews.has(item.view), `Unexpected nav route: ${item.view} (${item.label})`).toBe(true);
      expect(item.label).not.toMatch(STOPPED_CONTROL_OR_HEADING);
    }

    // Generate keys so every core route renders its full interactive controls.
    await generateKeys(page);
    for (const routeLabel of C01_NAV_LABELS) {
      await nav.getByRole('button', { name: routeLabel, exact: true }).click();
      await expect(page.getByRole('main').getByRole('heading', { level: 2 })).toBeVisible();
      // GhostID offline review remains strictly absent in both full and lean default builds.
      await expect(page.getByLabel('Signed merchant profile file')).toHaveCount(0);

      if (routeLabel === 'Create invoice') {
        const pricing = page.getByLabel('Pricing', { exact: true });
        await expect(pricing).toHaveValue('fixed_token');
        if (IS_LEAN) {
          await expect(pricing.locator('option[value="fiat_quote"]')).toHaveCount(0);
        }
      }

      const domAudit = await page.evaluate(() => {
        const controls = [
          ...document.querySelectorAll<HTMLElement>(
            'button, a, input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="switch"]',
          ),
        ].map((el) =>
          [
            el.textContent ?? '',
            el.getAttribute('aria-label') ?? '',
            el.getAttribute('title') ?? '',
            el.getAttribute('placeholder') ?? '',
            el.getAttribute('name') ?? '',
            el.getAttribute('id') ?? '',
            el.getAttribute('data-view') ?? '',
            el.getAttribute('href') ?? '',
          ]
            .join(' ')
            .trim(),
        );
        const headings = [...document.querySelectorAll<HTMLElement>('h1, h2, h3, h4')].map((el) =>
          (el.textContent ?? '').trim(),
        );
        return { controls, headings, bodyText: document.body.innerText };
      });

      for (const item of domAudit.controls) {
        expect(item, `Stopped product control leak on ${routeLabel}`).not.toMatch(STOPPED_CONTROL_OR_HEADING);
      }
      for (const heading of domAudit.headings) {
        expect(heading, `Stopped product heading leak on ${routeLabel}`).not.toMatch(STOPPED_CONTROL_OR_HEADING);
      }
      expect(domAudit.bodyText, `Stopped product text leak on ${routeLabel}`).not.toMatch(STOPPED_BRAND_TEXT);
    }

    expect(offOrigin).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
