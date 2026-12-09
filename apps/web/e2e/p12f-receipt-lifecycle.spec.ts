// P12 final M8 step 2: browser-level lifecycle of the encrypted reconciliation vault (registered invoices, observations,
// encrypted backup export/import) in real Chromium against real IndexedDB. No chain: invoices are registered locally and
// observations come from the existing mocked-RPC fixtures. Runs in both build profiles; nothing here is profile specific.
import { expect, test, type Page } from '@playwright/test';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';
import {
  IDB_NAME, SELLER_A, SELLER_B, activateButton, attemptPreview, dumpAllIdbText, exportBackup, expectNoPlaintext, importSeller,
  launchProfile, ledgerOf, navigateTo, previewBackup, previewButton, profileDir, rawVaultEntries, registerInvoice,
  registeredDigests, setBackupFileRaw, unlockLedger, watchRequests,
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
      // Real settle condition: in each tab the Activate control is gone (import landed) OR a ledger alert is visible
      // (that import lost the compare-and-swap race). No fixed sleep.
      const CONFLICT = /Reconciliation data changed in another tab\. Reload and try again\./;
      for (const tab of [t1, t2]) {
        await expect.poll(async () => (await activateButton(tab).count()) === 0 || (await ledgerOf(tab).getByRole('alert').count()) > 0,
          { timeout: 15_000, message: 'each tab either finished its import or shows a conflict alert' }).toBe(true);
      }
      const alerts = [
        ...(await ledgerOf(t1).getByRole('alert').allInnerTexts()),
        ...(await ledgerOf(t2).getByRole('alert').allInnerTexts()),
      ];
      // Any alert that did appear must be the specific cross-tab conflict message, not some other failure.
      for (const text of alerts) expect(text, 'alert text must be the cross-tab conflict message').toMatch(CONFLICT);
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
          expect(alerts.length, 'a lost concurrent import must be reported to the user').toBeGreaterThan(0);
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

    const outcomes: Array<{ delay: number; storedBeforeReload: 'old' | 'imported'; afterReload: 'old' | 'imported'; retry: string }> = [];
    for (const delay of [0, 5, 25]) {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await openUnlocked(page);
      expect(await previewBackup(page, backup)).toBe(true);
      const storedBefore = JSON.stringify(await rawVaultEntries(page));
      void activateButton(page).click({ noWaitAfter: true, timeout: 5000 }).catch(() => undefined);
      if (delay > 0) await page.waitForTimeout(delay);
      // Which branch did this delay exercise: had the encrypted write already landed when the reload started?
      const landed = JSON.stringify(await rawVaultEntries(page)) !== storedBefore;
      await page.reload();
      await importSeller(page);
      await unlockLedger(page);
      const after = await registeredDigests(page);
      expect([[], digests], `delay ${delay}`).toContainEqual(after);
      // Monotonic: a write observed before the reload cannot disappear.
      if (landed) expect(after, `delay ${delay}: import landed before reload so it must persist`).toEqual(digests);
      const raw = await rawVaultEntries(page);
      expect(raw.length).toBeLessThanOrEqual(1);
      if (raw.length === 1) expect(typeof raw[0]!.value).toBe('string');
      let retry: string;
      // Retry from the interrupted state works and is idempotent.
      if (after.length === 0) {
        expect(await previewBackup(page, backup)).toBe(true);
        await activateButton(page).click();
        await expect(activateButton(page)).toHaveCount(0);
        retry = 'old state: re-preview and activate succeeded';
      } else {
        // Already imported: importing the same backup again must not duplicate.
        const ok = await previewBackup(page, backup);
        if (ok) { await activateButton(page).click(); await expect(activateButton(page)).toHaveCount(0); }
        retry = ok ? 're-import of already imported backup accepted' : 're-import of already imported backup refused';
      }
      expect(await registeredDigests(page)).toEqual(digests);
      outcomes.push({ delay, storedBeforeReload: landed ? 'imported' : 'old', afterReload: after.length === 0 ? 'old' : 'imported', retry });
      await ctx.close();
    }
    // Evidence of which branch each delay exercised (visible in the JSON report annotations and the list output).
    test.info().annotations.push({ type: 'reload-during-import-branches', description: JSON.stringify(outcomes) });
    console.log(`reload-during-import branches: ${JSON.stringify(outcomes)}`);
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

    const doc = JSON.parse(good) as Record<string, unknown>;
    for (const key of ['format', 'version', 'sellerKeyId', 'chainId', 'salt', 'iv', 'ciphertext']) expect(doc, `backup field ${key}`).toHaveProperty(key);
    const cipher = doc['ciphertext'] as string;
    const iv = doc['iv'] as string;
    expect(cipher).toMatch(/^[a-f0-9]{32,}$/);
    // Flip ONE lowercase hex nibble to a different lowercase hex nibble: the strict format check still passes, so only
    // AES-GCM authentication (or the AAD binding) can refuse it.
    const flipNibble = (value: string, at: number): string => {
      const next = ((parseInt(value[at]!, 16) + 1) % 16).toString(16);
      expect(next).not.toBe(value[at]);
      return value.slice(0, at) + next + value.slice(at + 1);
    };
    const flippedCipher = flipNibble(cipher, Math.floor(cipher.length / 2));
    expect(flippedCipher).not.toBe(cipher);
    expect(flippedCipher).toMatch(/^[a-f0-9]+$/);
    expect(flippedCipher).toHaveLength(cipher.length);
    const FORMAT = /Invalid encrypted reconciliation format\./;
    const FIELDS = /Invalid encrypted reconciliation fields\./;
    const SCOPE = /Encrypted reconciliation data belongs to another seller or chain scope\./;
    const DECRYPT = /Could not decrypt or validate the reconciliation data\./;
    interface Mutant { name: string; text: string; refusal: RegExp }
    const mutants: Mutant[] = [
      { name: 'empty-object', text: '{}', refusal: FORMAT },
      { name: 'not json', text: 'not json at all', refusal: FORMAT },
      { name: 'truncated', text: good.slice(0, Math.floor(good.length / 2)), refusal: FORMAT },
      { name: 'foreign seller scope (valid backup of another seller)', text: foreign, refusal: SCOPE },
      { name: 'sellerKeyId rewritten to another valid key id', text: JSON.stringify({ ...doc, sellerKeyId: 'ab'.repeat(32) }), refusal: SCOPE },
      { name: 'trailing garbage', text: `${good}x`, refusal: FORMAT },
      { name: 'plaintext legacy array', text: '[{"transactionHash":"0x00"}]', refusal: FORMAT },
      { name: 'ciphertext: one lowercase hex nibble changed (format valid, GCM must reject)', text: JSON.stringify({ ...doc, ciphertext: flippedCipher }), refusal: DECRYPT },
      { name: 'iv: one lowercase hex nibble changed (GCM must reject)', text: JSON.stringify({ ...doc, iv: flipNibble(iv, 3) }), refusal: DECRYPT },
      { name: 'ciphertext emptied', text: JSON.stringify({ ...doc, ciphertext: '' }), refusal: FIELDS },
      { name: 'ciphertext uppercase (format check)', text: JSON.stringify({ ...doc, ciphertext: cipher.toUpperCase() }), refusal: FIELDS },
    ];
    const OVER = 8_000_000; // MAX_VAULT_BYTES in packages/ux-vault/src/reconciliation-portable.ts
    const overJson = JSON.stringify({ pad: 'x'.repeat(OVER) }); // valid JSON, strictly above the cap
    expect(overJson.length).toBeGreaterThan(OVER);
    const verifyUnchanged = async (name: string, text: string): Promise<void> => {
      await expect(activateButton(page)).toHaveCount(0);
      if (text.trim().length >= 4 && text.length < 1000) await expect(ledgerOf(page).getByRole('alert').first()).not.toContainText(text.slice(0, 20));
      expect(await registeredDigests(page), `records after "${name}"`).toEqual(digests);
      expect(await rawVaultEntries(page), `stored vault after "${name}"`).toEqual(stored);
    };
    for (const m of mutants) {
      const outcome = await attemptPreview(page, m.text);
      expect(outcome.activated, `mutant "${m.name}" must not reach the activation step`).toBe(false);
      expect(outcome.alert, `mutant "${m.name}" must show its specific refusal`).toMatch(m.refusal);
      await verifyUnchanged(m.name, m.text);
    }
    // Oversize, valid JSON above the 8,000,000 cap. Two UI paths with their own limit messages.
    // (a) File input: the component checks file.size > MAX_VAULT_BYTES itself and refuses before reading; the textarea keeps
    //     whatever it held, so clear it first and assert it is still empty (nothing staged, Preview disabled).
    await ledgerOf(page).getByLabel('Encrypted reconciliation backup', { exact: true }).fill('');
    await setBackupFileRaw(page, overJson);
    await expect(ledgerOf(page).getByRole('alert').first()).toContainText('Encrypted reconciliation backup exceeds its safety limit.');
    await expect(ledgerOf(page).getByLabel('Encrypted reconciliation backup', { exact: true })).toHaveValue('');
    await expect(previewButton(page)).toBeDisabled();
    await verifyUnchanged('oversize file', overJson);
    // (b) Textarea. Its own limit is lower-level: maxLength=8,000,000 UTF-16 units truncates what the browser accepts, so an
    //     8,000,000+ unit text is cut to 8,000,000 units, which is no longer valid JSON. Assert that actual behavior (the
    //     textarea cap plus the invalid-format refusal), not a size message the textarea path cannot produce for ASCII.
    const outcomeCut = await attemptPreview(page, overJson, 'textarea');
    const cutLength = (await ledgerOf(page).getByLabel('Encrypted reconciliation backup', { exact: true }).inputValue()).length;
    expect(cutLength, 'textarea maxLength caps what it holds').toBe(OVER);
    expect(outcomeCut.activated).toBe(false);
    expect(outcomeCut.alert, 'truncated over-cap text is refused').toMatch(FORMAT);
    await verifyUnchanged('oversize textarea (truncated by maxLength)', overJson);
    // (c) Textarea, vault size check: valid JSON that stays UNDER the 8,000,000-unit maxLength but is over 8,000,000 UTF-8
    //     BYTES (two-byte characters), so the textarea accepts it whole and parseEnvelope's byte-length check refuses it.
    const overBytes = JSON.stringify({ pad: '\u00e9'.repeat(4_000_000) });
    expect(overBytes.length).toBeLessThan(OVER);
    expect(Buffer.byteLength(overBytes, 'utf8')).toBeGreaterThan(OVER);
    const outcomeBytes = await attemptPreview(page, overBytes, 'textarea');
    expect(outcomeBytes.activated).toBe(false);
    expect(outcomeBytes.alert, 'over-cap UTF-8 bytes refused by the vault size check').toMatch(/Encrypted reconciliation data exceeds its safety limit\./);
    await verifyUnchanged('oversize textarea (UTF-8 bytes)', overBytes);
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
    // The needle is the staged fixture's real stealth address, not a regex guess (a /0x[0-9a-f]{40}/ scrape matches the
    // 32-byte tx hash prefix first). Positive controls: it is a 20-byte address, differs from the tx hash prefix, and the
    // saved observation renders exactly this address.
    const stealth = staged.mine.stealthAddress;
    expect(stealth).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(staged.txHash.toLowerCase().startsWith(stealth.toLowerCase())).toBe(false);
    expect((await recipient.innerText()).toLowerCase(), 'the saved observation shows its recipient (stealth) address').toContain(stealth.toLowerCase());
    const everything = await dumpAllIdbText(page);
    expect(everything).toContain(IDB_NAME);
    // expectNoPlaintext checks each needle case-insensitively, with and without 0x.
    expectNoPlaintext(everything, [staged.txHash, stealth, stealth.toLowerCase(), stealth.toUpperCase().replace(/^0X/, '0x'), invoiceDigest!]);
    expect(everything.toLowerCase()).not.toContain(stealth.toLowerCase().slice(2));
    expect(seen.external()).toEqual([]);
  });

  test('local vault flows (register, export, preview, activate) work offline, and the offline-made registration survives a reload', async ({ context }) => {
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
    // Reload while offline. The preview server cannot be reached with the network off and service workers are blocked,
    // so a navigation is expected to fail; record exactly what happens rather than assume. Storage is origin data, so after
    // coming back online and reloading, the offline-created registration must still be there.
    let offlineReload: string;
    try { await page.reload({ timeout: 10_000 }); offlineReload = 'reload succeeded offline'; } catch (e) { offlineReload = `reload refused offline: ${String(e).split('\n')[0]}`; }
    test.info().annotations.push({ type: 'offline-reload', description: offlineReload });
    await context.setOffline(false);
    await page.reload();
    await importSeller(page);
    await unlockLedger(page);
    expect(await registeredDigests(page), 'registration made offline survives the reload').toEqual(digests);
    expect(seen.external()).toEqual([]);
  });

  test('import and export controls are keyboard operable with visible focus, ordered tab stops and no focus trap', async ({ page }) => {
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
    // Activate is disabled while the preview action is still settling; focus() on a disabled button is a silent no-op.
    await expect(activateButton(page)).toBeEnabled();
    await activateButton(page).focus();
    await expect(activateButton(page)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(activateButton(page)).toHaveCount(0);
    // No keyboard trap: Tab from the last focusable control inside the ledger leaves the ledger region, and Shift+Tab
    // returns to that same control.
    const focusables = await ledger.locator('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])').all();
    expect(focusables.length).toBeGreaterThan(3);
    const last = focusables[focusables.length - 1]!;
    await last.focus();
    await expect(last).toBeFocused();
    await page.keyboard.press('Tab');
    const insideAfterTab = await page.evaluate(() => document.activeElement?.closest('.reconciliation-ledger') !== null && document.activeElement !== document.body);
    expect(insideAfterTab, 'Tab from the last ledger control must move focus out of the ledger region').toBe(false);
    await page.keyboard.press('Shift+Tab');
    await expect(last).toBeFocused();
    expect((await registeredDigests(page)).length).toBe(1);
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
