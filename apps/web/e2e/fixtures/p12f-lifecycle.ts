// P12 final M8 helpers. Real app, real IndexedDB; synthetic public test scalars only (they never hold funds).
import { expect, chromium, type BrowserContext, type Locator, type Page, type TestInfo } from '@playwright/test';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';

export const ORIGIN = 'http://localhost:4173';
export const IDB_NAME = 'ghostpay-reconciliation-encrypted';
export const profile = (process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full') as 'full' | 'lean';

/** Seeded test scalars (same convention as idle-session.spec.ts). Different seeds give different seller scopes. */
export interface SyntheticSeller { readonly spending: string; readonly viewing: string; readonly signer: string }
export const SELLER_A: SyntheticSeller = { spending: '11'.repeat(32), viewing: '22'.repeat(32), signer: '33'.repeat(32) };
export const SELLER_B: SyntheticSeller = { spending: '44'.repeat(32), viewing: '55'.repeat(32), signer: '66'.repeat(32) };

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Main' });
export const sellerSection = (page: Page): Locator => page.locator('section[aria-labelledby="keys-h"]');
export const ledgerOf = (page: Page): Locator => page.locator('.reconciliation-ledger');

export async function importSeller(page: Page, seller: SyntheticSeller = SELLER_A): Promise<void> {
  await nav(page).getByRole('button', { name: 'Seller keys', exact: true }).click();
  await page.getByText('Import existing keys (hex)', { exact: true }).click();
  const s = sellerSection(page);
  await s.getByLabel('Spending private key (64 hex characters)').fill(seller.spending);
  await s.getByLabel('Viewing private key (64 hex characters)').fill(seller.viewing);
  await s.getByLabel('Invoice-signing private key (optional)', { exact: true }).fill(seller.signer);
  await s.getByRole('button', { name: 'Load keys', exact: true }).click();
  await expect(s.locator('code', { hasText: /^st:eth:0x/ })).toBeVisible();
  // Imported keys have no backup; the page stays behind the backup gate until the typed waiver (same as generateKeys).
  const waiver = s.getByLabel(/To continue without a backup, type/);
  if (await waiver.isVisible().catch(() => false)) {
    await waiver.fill('continue without backup');
    await s.getByRole('button', { name: 'Continue without a backup' }).click();
  }
}

export async function navigateTo(page: Page, view: 'create' | 'scan' | 'settings'): Promise<void> {
  const button = page.locator(`nav button[data-view="${view}"]`);
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'page');
  if (view === 'scan') await page.locator('section[aria-labelledby="scan-h"] select').first().selectOption('84532');
}

/** Creates one invoice registered in the encrypted reconciliation vault (the only invoice-id source reachable without a chain). */
export async function registerInvoice(page: Page, description: string): Promise<void> {
  await navigateTo(page, 'create');
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Token amount', { exact: true }).fill('0.5');
  await page.getByLabel('Item 1 description').fill(description);
  await page.getByLabel('Item 1 unit price').fill('50.00');
  await page.getByRole('checkbox', { name: 'Register this invoice in my encrypted reconciliation vault for automatic local matching', exact: true }).check();
  await page.getByRole('button', { name: 'Create invoice link' }).click();
  await expect(page.getByText('Invoice registered in your encrypted reconciliation vault for local matching.', { exact: true })).toBeVisible();
}

export const registeredCards = (page: Page): Locator =>
  ledgerOf(page).locator('li.card').filter({ has: page.getByRole('button', { name: 'Remove registration', exact: true }) });

export async function unlockLedger(page: Page): Promise<Locator> {
  await navigateTo(page, 'scan');
  const ledger = ledgerOf(page);
  await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
  await expect(ledger.getByRole('button', { name: 'Lock reconciliation vault', exact: true })).toBeVisible();
  return ledger;
}

export async function registeredDigests(page: Page): Promise<string[]> {
  const cards = registeredCards(page);
  const n = await cards.count();
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) out.push(await cards.nth(i).locator('code').first().innerText());
  return out.sort();
}

export async function exportBackup(page: Page): Promise<string> {
  const download = page.waitForEvent('download');
  await ledgerOf(page).getByRole('button', { name: 'Export encrypted reconciliation backup', exact: true }).click();
  return readFileSync(await (await download).path(), 'utf8');
}

export const previewButton = (page: Page): Locator => ledgerOf(page).getByRole('button', { name: 'Preview encrypted backup', exact: true });
export const activateButton = (page: Page): Locator => ledgerOf(page).getByRole('button', { name: 'Activate previewed historical records', exact: true });

export async function stageBackupFile(page: Page, text: string): Promise<void> {
  const file = { name: 'reconciliation.json', mimeType: 'application/json', buffer: Buffer.from(text) };
  await ledgerOf(page).getByLabel('Encrypted reconciliation backup file', { exact: true }).setInputFiles(file);
  await expect(ledgerOf(page).getByLabel('Encrypted reconciliation backup', { exact: true })).toHaveValue(text);
}

/** Stage by file, then press Preview. Returns true when the activation control appears. */
export async function previewBackup(page: Page, text: string): Promise<boolean> {
  await stageBackupFile(page, text);
  await previewButton(page).click();
  const outcome = await Promise.race([
    activateButton(page).waitFor({ state: 'visible', timeout: 10_000 }).then(() => true),
    ledgerOf(page).getByRole('alert').first().waitFor({ state: 'visible', timeout: 10_000 }).then(() => false),
  ]);
  return outcome;
}

export interface PreviewOutcome { readonly activated: boolean; readonly alert: string | null }

/**
 * Stage `text` (file input or textarea) and press Preview, then report what the UI showed: the Activate control, or the
 * refusal alert text. Unlike previewBackup this never swallows a helper timeout: if neither appears the call throws.
 * `via: 'file'` goes through the file input (its own size check applies); `via: 'textarea'` sets the textarea value.
 */
export async function attemptPreview(page: Page, text: string, via: 'file' | 'textarea' = 'file'): Promise<PreviewOutcome> {
  if (via === 'file') await stageBackupFile(page, text);
  else await ledgerOf(page).getByLabel('Encrypted reconciliation backup', { exact: true }).fill(text);
  await previewButton(page).click();
  const alert = ledgerOf(page).getByRole('alert').first();
  const winner = await Promise.race([
    activateButton(page).waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'activate' as const),
    alert.waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'alert' as const),
  ]);
  if (winner === 'activate') return { activated: true, alert: null };
  return { activated: false, alert: (await alert.innerText()).trim() };
}

/** Stage a file through the file input WITHOUT asserting that the textarea took its text (for over-limit files). */
export async function setBackupFileRaw(page: Page, text: string): Promise<void> {
  await ledgerOf(page).getByLabel('Encrypted reconciliation backup file', { exact: true })
    .setInputFiles({ name: 'reconciliation.json', mimeType: 'application/json', buffer: Buffer.from(text) });
}

/** Entire contents of the vault object store as stored by the browser (opaque strings expected). */
export async function rawVaultEntries(page: Page): Promise<Array<{ key: string; value: unknown }>> {
  return page.evaluate((name) => new Promise<Array<{ key: string; value: unknown }>>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onerror = () => reject(new Error('open failed'));
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('vaults')) { db.close(); resolve([]); return; }
      const tx = db.transaction('vaults', 'readonly');
      const store = tx.objectStore('vaults');
      const keys = store.getAllKeys();
      const vals = store.getAll();
      tx.oncomplete = () => { db.close(); resolve(keys.result.map((k, i) => ({ key: typeof k === 'string' ? k : JSON.stringify(k), value: (vals.result as unknown[])[i] }))); };
      tx.onerror = () => reject(new Error('read failed'));
    };
  }), IDB_NAME);
}

/** Every IndexedDB database name in the origin, for a whole-origin plaintext sweep. */
export async function dumpAllIdbText(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) ?? [];
    let text = '';
    for (const info of dbs) {
      if (info.name === undefined) continue;
      await new Promise<void>((resolve) => {
        const open = indexedDB.open(info.name as string);
        open.onerror = () => resolve();
        open.onsuccess = () => {
          const db = open.result;
          const names = Array.from(db.objectStoreNames);
          if (names.length === 0) { db.close(); resolve(); return; }
          const tx = db.transaction(names, 'readonly');
          for (const n of names) {
            const s = tx.objectStore(n);
            const k = s.getAllKeys(); const v = s.getAll();
            tx.addEventListener('complete', () => { text += `\n[${info.name}/${n}] ${JSON.stringify(k.result)} ${JSON.stringify(v.result, (_k: string, x: unknown) => (x instanceof ArrayBuffer ? Array.from(new Uint8Array(x)) : x))}`; });
          }
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); resolve(); };
        };
      });
    }
    return text;
  });
}

/** Records every request URL on the context; `external()` returns those not on localhost / data / blob / about. */
export function watchRequests(context: BrowserContext, extraAllowedHosts: readonly string[] = []): { external(): string[]; all(): string[] } {
  const urls: string[] = [];
  const track = (page: Page): void => { page.on('request', (r) => urls.push(r.url())); };
  for (const p of context.pages()) track(p);
  context.on('page', track);
  return {
    all: () => [...urls],
    external: () => urls.filter((u) => {
      if (/^(data|blob|about):/.test(u)) return false;
      const host = new URL(u).hostname;
      return !(host === 'localhost' || host === '127.0.0.1' || extraAllowedHosts.includes(host));
    }),
  };
}

export function chromiumExecutable(): string | undefined {
  return [process.env['GHOSTPAY_CHROMIUM'], '/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium'].find((p): p is string => typeof p === 'string' && existsSync(p));
}

/** A real browser profile directory: closing and relaunching it is a browser restart with the same storage. */
export async function launchProfile(userDataDir: string, extra: { viewport?: { width: number; height: number } } = {}): Promise<BrowserContext> {
  const executablePath = chromiumExecutable();
  return chromium.launchPersistentContext(userDataDir, {
    ...(executablePath === undefined ? {} : { executablePath }),
    args: ['--no-sandbox'], serviceWorkers: 'block', acceptDownloads: true, baseURL: ORIGIN, ...extra,
  });
}

export const profileDir = (testInfo: TestInfo, name: string): string => testInfo.outputPath(`profile-${name}`);

/** Contains none of the given needles (case-insensitive, also without 0x), whole-text. */
export function expectNoPlaintext(haystack: string, needles: readonly string[]): void {
  const lower = haystack.toLowerCase();
  for (const needle of needles) {
    const n = needle.toLowerCase();
    expect(lower.includes(n), `plaintext "${n.slice(0, 12)}…" found`).toBe(false);
    expect(lower.includes(n.replace(/^0x/, '')), `plaintext (no 0x) "${n.slice(0, 12)}…" found`).toBe(false);
  }
}
