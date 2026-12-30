/** The encrypted pool backup, saved and restored through the UI (acceptance 7, 8). */
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { parseEther } from 'viem';
import { createPoolVault, note, openPools, restorePoolBackup } from './app';
import { expect, openApp, test, watch } from './harness';
import { POOL_PASSWORD, poolFixture } from './pool-fixture';
import { routeProviders } from './providers';

interface Bundle { readonly entries: Record<string, string> }
/** Rewrites the file's encrypted records, leaving its outer shape intact. */
function rewrite(backup: string, change: (entries: Record<string, string>, largest: string) => void): string {
  const file = JSON.parse(backup) as { readonly bundle: string };
  const bundle = JSON.parse(file.bundle) as Bundle;
  const largest = Object.keys(bundle.entries).filter((k) => k !== 'hdr').sort((a, b) => bundle.entries[b]!.length - bundle.entries[a]!.length)[0];
  if (largest === undefined) throw new Error('No encrypted record found in the backup.');
  change(bundle.entries, largest);
  return JSON.stringify({ ...file, bundle: JSON.stringify(bundle) });
}
const alteredRecord = (backup: string): string => rewrite(backup, (entries, key) => {
  const record = entries[key]!;
  // The last run of 32 or more base64 or hex characters is ciphertext.
  const run = [...record.matchAll(/[A-Za-z0-9+/]{32,}/g)].at(-1);
  if (run === undefined) throw new Error('No ciphertext found in the record.');
  const at = run.index + 16;
  entries[key] = `${record.slice(0, at)}${record[at] === '1' ? '2' : '1'}${record.slice(at + 1)}`;
});
const removedRecord = (backup: string): string => rewrite(backup, (entries, key) => { delete entries[key]; });

const save = async (page: Page): Promise<string> => {
  await page.getByLabel('Backup password').fill(POOL_PASSWORD);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save encrypted backup' }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('ghostpay-pool-backup.json');
  return readFile(await saved.path(), 'utf8');
};

test('a saved backup is encrypted, is checked by reading it back and restores the notes in a new browser', async ({ page, browser, browserName, chain, site }) => {
  const fixture = await poolFixture(chain, [parseEther('0.25')]);
  const deposit = fixture.notes[0]!;
  await openApp(page);
  await openPools(page);
  await createPoolVault(page);
  await expect(page.getByText(/Deposits are off until you save an encrypted backup/)).toBeVisible();

  const empty = await save(page);
  await page.getByLabel('Saved backup file').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(empty) });
  await page.getByRole('button', { name: 'Check saved backup' }).click();
  await expect(page.getByText(/A saved backup was checked/)).toBeVisible();

  // A second browser profile with the fixture's notes saves its own file, which a third one restores.
  const second = await browser.newContext({ baseURL: site.origin, serviceWorkers: 'block' });
  const third = await browser.newContext({ baseURL: site.origin, serviceWorkers: 'block' });
  try {
    const open = async (context: typeof second) => {
      const providers = await routeProviders(context, site.origin, chain);
      const tab = await context.newPage();
      const tabLog = watch(tab, browserName);
      await openApp(tab);
      await openPools(tab);
      return { tab, providers, tabLog };
    };
    const source = await open(second);
    await restorePoolBackup(source.tab, fixture.backup);
    await expect(note(source.tab, deposit.depositor)).toContainText('In the pool');
    const saved = await save(source.tab);
    const lower = saved.toLowerCase();
    expect(lower).not.toContain(deposit.depositor.slice(2).toLowerCase());
    expect(saved).not.toContain(String(deposit.label));
    expect(saved).not.toContain(String(deposit.value));

    const target = await open(third);
    for (const [file, password] of [[saved, 'not the backup password'], [alteredRecord(saved), POOL_PASSWORD], [removedRecord(saved), POOL_PASSWORD]] as const) {
      await target.tab.reload();
      await openPools(target.tab);
      await restorePoolBackup(target.tab, file, password);
      await expect(target.tab.getByText('This backup file could not be used. Check the file and its password.')).toBeVisible();
      await expect(target.tab.getByRole('heading', { name: 'Pool notes' })).toHaveCount(0);
      await expect(target.tab.getByRole('button', { name: 'Create pool vault' })).toBeVisible();
    }
    await restorePoolBackup(target.tab, saved);
    await expect(note(target.tab, deposit.depositor)).toContainText('In the pool');

    // Locked, the vault asks for its password again and a wrong one opens nothing.
    await target.tab.getByRole('button', { name: 'Lock pool vault' }).click();
    await target.tab.getByLabel('Pool vault password').fill('not the vault password');
    await target.tab.getByRole('button', { name: 'Unlock' }).click();
    await expect(target.tab.getByText('Wrong password.')).toBeVisible();
    await expect(target.tab.getByRole('heading', { name: 'Pool notes' })).toHaveCount(0);

    for (const { providers, tabLog } of [source, target]) {
      expect(tabLog.problems()).toEqual([]);
      expect(providers.refused).toEqual([]);
    }
  } finally {
    await second.close();
    await third.close();
  }
});
