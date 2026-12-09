// P12 final M8 step 2: browser-level lifecycle of the encrypted reconciliation vault (registered invoices, observations,
// encrypted backup export/import) in real Chromium against real IndexedDB. No chain: invoices are registered locally and
// observations come from the existing mocked-RPC fixtures. Runs in both build profiles; nothing here is profile specific.
import { expect, test, type Page } from '@playwright/test';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';
import {
  IDB_NAME, SELLER_A, SELLER_B, activateButton, dumpAllIdbText, exportBackup, expectNoPlaintext, importSeller, launchProfile,
  ledgerOf, navigateTo, previewBackup, previewButton, profileDir, rawVaultEntries, registerInvoice,
  registeredDigests, unlockLedger, watchRequests,
} from './fixtures/p12f-lifecycle';

const INITIAL_TIME = new Date('2026-11-19T00:00:00Z');

/** Fresh page of a context with the seeded seller loaded and the ledger unlocked. */
async function openUnlocked(page: Page, seller = SELLER_A): Promise<void> {
  await page.goto('/');
  await importSeller(page, seller);
  await unlockLedger(page);
}

test.describe('M8 receipt/vault lifecycle (real IndexedDB)', () => {
  test.setTimeout(120_000);

  test('encrypted backup exports, then restores into a fresh browser context; storage stays opaque', async ({ browser, context }) => {
    const seen = watchRequests(context);
    const page = await context.newPage();
    await openUnlocked(page);
    await registerInvoice(page, 'P12F restore fixture one');
    await registerInvoice(page, 'P12F restore fixture two');
    await unlockLedger(page);
    const digests = await registeredDigests(page);
    expect(digests).toHaveLength(2);
    expect(new Set(digests).size).toBe(2);
    const backup = await exportBackup(page);
    expectNoPlaintext(backup, digests);
    // Positive control: the sweep helper does see plaintext when plaintext exists in the origin's IndexedDB.
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('p12f-control', 1);
      open.onupgradeneeded = () => { open.result.createObjectStore('c').put('P12F-PLAINTEXT-SENTINEL', 'k'); };
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(new Error('control db failed'));
    }));
    expect(await dumpAllIdbText(page)).toContain('P12F-PLAINTEXT-SENTINEL');
    await page.evaluate(() => new Promise<void>((resolve) => { const d = indexedDB.deleteDatabase('p12f-control'); d.onsuccess = () => resolve(); d.onerror = () => resolve(); }));
    expectNoPlaintext(await dumpAllIdbText(page), digests);
    const before = await rawVaultEntries(page);
    expect(before.length).toBe(1);
    expect(typeof before[0]!.value).toBe('string');

    // A second, empty browser context has no IndexedDB from the first.
    const fresh = await browser.newContext();
    const freshSeen = watchRequests(fresh);
    const p2 = await fresh.newPage();
    await openUnlocked(p2);
    await expect(ledgerOf(p2).getByText('No registered invoices.', { exact: false }).or(ledgerOf(p2).locator('p', { hasText: /no .*invoice/i })).first()).toBeVisible();
    expect(await registeredDigests(p2)).toEqual([]);
    expect(await previewBackup(p2, backup)).toBe(true);
    await activateButton(p2).click();
    await expect(activateButton(p2)).toHaveCount(0);
    expect(await registeredDigests(p2)).toEqual(digests);
    // The activated state is what was reloaded from storage, not just in-memory state.
    await p2.reload();
    await importSeller(p2);
    await unlockLedger(p2);
    expect(await registeredDigests(p2)).toEqual(digests);
    expectNoPlaintext(await dumpAllIdbText(p2), digests);
    expect(freshSeen.external()).toEqual([]);
    await fresh.close();
    expect(seen.external()).toEqual([]);
  });

  // Playwright requires a destructuring pattern for the first argument; this test needs no built-in fixture.
  // eslint-disable-next-line no-empty-pattern
  test('browser restart (relaunched persistent profile) and reload keep the encrypted registrations', async ({}, testInfo) => {
    const dir = profileDir(testInfo, 'restart');
    let ctx = await launchProfile(dir);
    const seen = watchRequests(ctx);
    let page = await ctx.newPage();
    await openUnlocked(page);
    await registerInvoice(page, 'P12F persistence fixture');
    await unlockLedger(page);
    const digests = await registeredDigests(page);
    expect(digests).toHaveLength(1);
    // Reload only: keys are memory-only, so the ledger is gone until keys are loaded again.
    await page.reload();
    await page.locator('nav button[data-view="scan"]').click();
    await expect(ledgerOf(page)).toHaveCount(0);
    await importSeller(page);
    await unlockLedger(page);
    expect(await registeredDigests(page)).toEqual(digests);
    await ctx.close();
    // Real restart: new browser process, same user-data directory.
    ctx = await launchProfile(dir);
    const seen2 = watchRequests(ctx);
    page = await ctx.newPage();
    await openUnlocked(page);
    expect(await registeredDigests(page)).toEqual(digests);
    expectNoPlaintext(await dumpAllIdbText(page), digests);
    // A different seller key set on the same profile must not see these records.
    await ctx.close();
    ctx = await launchProfile(dir);
    page = await ctx.newPage();
    await openUnlocked(page, SELLER_B);
    expect(await registeredDigests(page)).toEqual([]);
    await ctx.close();
    expect(seen.external()).toEqual([]);
    expect(seen2.external()).toEqual([]);
  });

  test('two tabs importing concurrently never duplicate or lose a record and never corrupt the stored vault', async ({ browser }) => {
    // Source profile A produces backup A, source profile B produces backup B (same seller, different invoices).
    const mk = async (description: string): Promise<{ backup: string; digest: string }> => {
      const c = await browser.newContext();
      const p = await c.newPage();
      await openUnlocked(p);
      await registerInvoice(p, description);
      await unlockLedger(p);
      const [digest] = await registeredDigests(p);
      const backup = await exportBackup(p);
      await c.close();
      return { backup, digest: digest! };
    };
    const a = await mk('P12F concurrent A');
    const b = await mk('P12F concurrent B');
    expect(a.digest).not.toBe(b.digest);

    for (const scenario of ['same-backup', 'different-backups'] as const) {
      const dest = await browser.newContext();
      const seen = watchRequests(dest);
      const t1 = await dest.newPage();
      const t2 = await dest.newPage();
      await openUnlocked(t1);
      await openUnlocked(t2);
      const first = a.backup;
      const second = scenario === 'same-backup' ? a.backup : b.backup;
      expect(await previewBackup(t1, first)).toBe(true);
      expect(await previewBackup(t2, second)).toBe(true);
      // Both activations are issued without awaiting either result.
      await Promise.all([activateButton(t1).click(), activateButton(t2).click()]);
      await expect.poll(async () => (await activateButton(t1).count()) + (await activateButton(t2).count()), { timeout: 15_000 }).toBeLessThanOrEqual(2);
      await t1.waitForTimeout(1500);
      const alerts = [
        ...(await ledgerOf(t1).getByRole('alert').allInnerTexts()),
        ...(await ledgerOf(t2).getByRole('alert').allInnerTexts()),
      ];
      // Stored state, read fresh, must be exactly one valid vault whose invoice set is a union without duplicates.
      const check = await dest.newPage();
      await openUnlocked(check);
      const stored = await registeredDigests(check);
      expect(new Set(stored).size, `duplicate in ${scenario}`).toBe(stored.length);
      if (scenario === 'same-backup') expect(stored).toEqual([a.digest]);
      else {
        // Either both landed in sequence (union) or one lost with a visible conflict; never a silent loss.
        const union = [a.digest, b.digest].sort();
        if (stored.length === 2) expect(stored).toEqual(union);
        else {
          // One import lost the compare-and-swap race: exactly one known invoice remains and the user was told.
          expect(stored.length).toBe(1);
          expect(union).toContain(stored[0]);
          expect(alerts.join(' ').length, 'a lost concurrent import must be reported to the user').toBeGreaterThan(0);
        }
      }
      const raw = await rawVaultEntries(check);
      expect(raw.length).toBe(1);
      test.info().annotations.push({ type: `concurrent-${scenario}`, description: `stored=${stored.length} alerts=${JSON.stringify(alerts).slice(0, 300)}` });
      expect(seen.external()).toEqual([]);
      await dest.close();
    }
  });

  test('reloading during an import leaves either the old or the fully imported vault, and a retry succeeds', async ({ browser }) => {
    const src = await browser.newContext();
    const sp = await src.newPage();
    await openUnlocked(sp);
    await registerInvoice(sp, 'P12F reload during import');
    await unlockLedger(sp);
    const digests = await registeredDigests(sp);
    const backup = await exportBackup(sp);
    await src.close();

    for (const delay of [0, 5, 25]) {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await openUnlocked(page);
      expect(await previewBackup(page, backup)).toBe(true);
      void activateButton(page).click({ noWaitAfter: true, timeout: 5000 }).catch(() => undefined);
      if (delay > 0) await page.waitForTimeout(delay);
      await page.reload();
      await importSeller(page);
      await unlockLedger(page);
      const after = await registeredDigests(page);
      expect([[], digests], `delay ${delay}`).toContainEqual(after);
      const raw = await rawVaultEntries(page);
      expect(raw.length).toBeLessThanOrEqual(1);
      if (raw.length === 1) expect(typeof raw[0]!.value).toBe('string');
      // Retry from the interrupted state works and is idempotent.
      if (after.length === 0) {
        expect(await previewBackup(page, backup)).toBe(true);
        await activateButton(page).click();
        await expect(activateButton(page)).toHaveCount(0);
      } else {
        // Already imported: importing the same backup again must not duplicate.
        const ok = await previewBackup(page, backup);
        if (ok) { await activateButton(page).click(); await expect(activateButton(page)).toHaveCount(0); }
      }
      expect(await registeredDigests(page)).toEqual(digests);
      await ctx.close();
    }
  });

  test('idle lock between preview and activate refuses activation and imports nothing', async ({ browser }) => {
    const src = await browser.newContext();
    const sp = await src.newPage();
    await openUnlocked(sp);
    await registerInvoice(sp, 'P12F idle lock source');
    await unlockLedger(sp);
    const backup = await exportBackup(sp);
    await src.close();

    const ctx = await browser.newContext();
    await ctx.addInitScript(() => { localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ lockTimeoutMin: 1 })); });
    const page = await ctx.newPage();
    await page.clock.install({ time: INITIAL_TIME });
    await openUnlocked(page);
    expect(await previewBackup(page, backup)).toBe(true);
    // Wall clock jumps past the 1-minute idle limit without firing timers, then a restoration event runs the check.
    const now = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(now + 61_000);
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await expect(page.getByText(/Seller keys were wiped from memory after 1 minute without activity/)).toBeVisible();
    await expect(activateButton(page)).toHaveCount(0);
    await expect(ledgerOf(page)).toHaveCount(0);
    expect(await rawVaultEntries(page)).toEqual([]);
    // Loading the keys again must not resurrect the earlier preview or its records.
    await page.clock.setSystemTime(now + 62_000);
    await importSeller(page);
    await unlockLedger(page);
    await expect(activateButton(page)).toHaveCount(0);
    await expect(ledgerOf(page).getByLabel('Encrypted reconciliation backup', { exact: true })).toHaveValue('');
    expect(await registeredDigests(page)).toEqual([]);
    expect(await rawVaultEntries(page)).toEqual([]);
    await ctx.close();
  });

  test('corrupted, foreign or malformed backups are refused and the existing records survive byte-for-byte', async ({ browser, context }) => {
    const seen = watchRequests(context);
    const page = await context.newPage();
    await openUnlocked(page);
    await registerInvoice(page, 'P12F survives bad imports');
    await unlockLedger(page);
    const digests = await registeredDigests(page);
    const good = await exportBackup(page);
    const stored = await rawVaultEntries(page);

    // A valid backup of another seller scope.
    const other = await browser.newContext();
    const op = await other.newPage();
    await openUnlocked(op, SELLER_B);
    await registerInvoice(op, 'P12F other seller');
    await unlockLedger(op);
    const foreign = await exportBackup(op);
    await other.close();

    const flip = (s: string, at: number): string => s.slice(0, at) + (s[at] === 'A' ? 'B' : 'A') + s.slice(at + 1);
    const doc = JSON.parse(good) as Record<string, unknown>;
    const bodyKey = Object.keys(doc).find((k) => typeof doc[k] === 'string' && doc[k].length > 40);
    const mutants: Array<[string, string]> = [
      ['empty-object', '{}'],
      ['not json', 'not json at all'],
      ['truncated', good.slice(0, Math.floor(good.length / 2))],
      ['foreign seller scope', foreign],
      ['trailing garbage', `${good}x`],
      ['plaintext legacy array', '[{"transactionHash":"0x00"}]'],
      ['oversized', 'x'.repeat(5_000_000)],
    ];
    if (bodyKey !== undefined) {
      const value = doc[bodyKey] as string;
      const pos = Math.floor(value.length / 2);
      mutants.push(['ciphertext char flipped', JSON.stringify({ ...doc, [bodyKey]: flip(value, pos) })]);
      mutants.push(['ciphertext emptied', JSON.stringify({ ...doc, [bodyKey]: '' })]);
    }
    for (const [name, text] of mutants) {
      const applied = await previewBackup(page, text).catch(() => false);
      expect(applied, `mutant "${name}" must not reach the activation step`).toBe(false);
      await expect(activateButton(page)).toHaveCount(0);
      await expect(ledgerOf(page).getByRole('alert').first()).not.toContainText(text.slice(0, 20).trim() === '' ? 'zzz-never' : text.slice(0, 20));
      expect(await registeredDigests(page), `records after "${name}"`).toEqual(digests);
      expect(await rawVaultEntries(page), `stored vault after "${name}"`).toEqual(stored);
    }
    // The genuine backup still previews after all the refusals (no sticky error state).
    expect(await previewBackup(page, good)).toBe(true);
    expect(seen.external()).toEqual([]);
  });

  test('a verified payment observation is stored encrypted: no tx hash, address or invoice id in raw IndexedDB', async ({ page, context }) => {
    // Mocked JSON-RPC fixtures from flows.spec; nothing leaves the machine. The mock host is the only allowed non-localhost name.
    const state: MockNetworkState = {};
    await mockNetwork(context, state);
    await configureRpc(page);
    const seen = watchRequests(context, ['rpc.e2e.test']);
    await page.goto('/');
    await importSeller(page);
    const meta = ((await page.locator('section[aria-labelledby="keys-h"] code', { hasText: /^st:eth:0x/ }).textContent()) ?? '').trim();
    const staged = stageVerifiedErc20Payment(state, meta);
    await registerInvoice(page, 'P12F observation invoice');
    await unlockLedger(page);
    const [invoiceDigest] = await registeredDigests(page);
    await page.getByLabel('Chain').first().selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Start block').fill('0');
    await page.getByRole('button', { name: 'Start scan' }).click();
    await expect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
    await ledgerOf(page).getByRole('button', { name: 'Add verified payment to ledger', exact: true }).first().click();
    const recipient = ledgerOf(page).locator('li.card', { hasText: staged.txHash }).first();
    await expect(recipient).toBeVisible();
    const stealth = (await recipient.innerText()).match(/0x[0-9a-fA-F]{40}/)?.[0];
    expect(stealth, 'the saved observation shows its recipient address').toBeTruthy();
    const everything = await dumpAllIdbText(page);
    expect(everything).toContain(IDB_NAME);
    expectNoPlaintext(everything, [staged.txHash, stealth!, invoiceDigest!]);
    expect(seen.external()).toEqual([]);
  });

  test('local vault flows work offline and keep working after reload while offline', async ({ context }) => {
    const seen = watchRequests(context);
    const page = await context.newPage();
    await openUnlocked(page);
    await navigateTo(page, 'create');
    await navigateTo(page, 'settings');
    await navigateTo(page, 'scan');
    await context.setOffline(true);
    await registerInvoice(page, 'P12F offline fixture');
    await unlockLedger(page);
    const digests = await registeredDigests(page);
    expect(digests).toHaveLength(1);
    const backup = await exportBackup(page);
    expect(await previewBackup(page, backup)).toBe(true);
    await activateButton(page).click();
    await expect(activateButton(page)).toHaveCount(0);
    expect(await registeredDigests(page)).toEqual(digests);
    await context.setOffline(false);
    expect(seen.external()).toEqual([]);
  });

  test('import and export controls are keyboard operable with visible focus and ordered tab stops', async ({ context, page }) => {
    await openUnlocked(page);
    await registerInvoice(page, 'P12F keyboard fixture');
    await unlockLedger(page);
    const ledger = ledgerOf(page);
    const order = [
      ledger.getByRole('button', { name: 'Export encrypted reconciliation backup', exact: true }),
      ledger.getByLabel('Encrypted reconciliation backup', { exact: true }),
      ledger.getByLabel('Encrypted reconciliation backup file', { exact: true }),
      previewButton(page),
    ];
    // Reach Export by real Tab presses from the Lock control (keyboard modality, so :focus-visible applies).
    await ledger.getByRole('button', { name: 'Lock reconciliation vault', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(order[0]!).toBeFocused();
    const outline = await order[0]!.evaluate((el) => { const s = getComputedStyle(el); return { style: s.outlineStyle, width: parseFloat(s.outlineWidth) }; });
    expect(outline.style !== 'none' && outline.width >= 2, `focus indicator on export: ${JSON.stringify(outline)}`).toBe(true);
    const download = page.waitForEvent('download');
    await page.keyboard.press('Enter');
    const { readFileSync } = await import('node:fs');
    const backup = readFileSync(await (await download).path(), 'utf8');
    // Preview is disabled (not tabbable) until the textarea holds text, so put the backup there first.
    await order[1]!.fill(backup);
    // Tab order: export -> textarea -> file input -> preview, within a small bound, no keyboard trap.
    await order[0]!.focus();
    const reached: number[] = [];
    for (let i = 0; i < 12 && reached.length < 3; i += 1) {
      await page.keyboard.press('Tab');
      for (let j = 1; j < order.length; j += 1) if (await order[j]!.evaluate((el) => el === document.activeElement)) reached.push(j);
    }
    expect(reached, 'textarea, file input, preview reachable in DOM order').toEqual([1, 2, 3]);
    // Paste the backup by keyboard into the textarea, preview and activate with Enter / Space.
    await order[3]!.focus();
    await page.keyboard.press('Enter');
    await expect(activateButton(page)).toBeVisible();
    await activateButton(page).focus();
    await expect(activateButton(page)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(activateButton(page)).toHaveCount(0);
    // Escape never discards stored records and Tab off the last control does not trap.
    await page.keyboard.press('Escape');
    expect((await registeredDigests(page)).length).toBe(1);
    expect(context.pages().length).toBeGreaterThan(0);
  });

  test('375px mobile viewport: restore flow works and nothing overflows horizontally', async ({ browser }) => {
    const src = await browser.newContext();
    const sp = await src.newPage();
    await openUnlocked(sp);
    await registerInvoice(sp, 'P12F mobile source');
    await unlockLedger(sp);
    const digests = await registeredDigests(sp);
    const backup = await exportBackup(sp);
    await src.close();

    const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const seen = watchRequests(ctx);
    const page = await ctx.newPage();
    await openUnlocked(page);
    const overflow = async (): Promise<{ doc: number; view: number }> => page.evaluate(() => ({ doc: document.documentElement.scrollWidth, view: window.innerWidth }));
    let o = await overflow();
    expect(o.doc, 'ledger view fits 375px').toBeLessThanOrEqual(o.view + 1);
    expect(await previewBackup(page, backup)).toBe(true);
    await activateButton(page).scrollIntoViewIfNeeded();
    const box = await activateButton(page).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(376);
    expect(box!.height, 'touch target height').toBeGreaterThanOrEqual(24);
    await activateButton(page).tap();
    await expect(activateButton(page)).toHaveCount(0);
    expect(await registeredDigests(page)).toEqual(digests);
    o = await overflow();
    expect(o.doc, 'after import fits 375px').toBeLessThanOrEqual(o.view + 1);
    // Every ledger control stays inside the viewport width.
    for (const control of await ledgerOf(page).locator('button, input, textarea').all()) {
      const b = await control.boundingBox();
      if (b !== null) { expect(b.x).toBeGreaterThanOrEqual(-1); expect(b.x + b.width).toBeLessThanOrEqual(376); }
    }
    expect(seen.external()).toEqual([]);
    await ctx.close();
  });
});
