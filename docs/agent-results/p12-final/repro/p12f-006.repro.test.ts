import { expect, it } from 'vitest';
import { backupOf, CasStore, openVault, recordAt } from './reconciliation.p12f.testutil.js';

/**
 * P12F-006 repro: previewImport's invalidatedCount is not bound to the state activateImport merges against.
 * Run by copying this file and reconciliation.p12f.testutil.ts into packages/ux-vault/src/ (see P12F-006.md).
 */
it('P12F-006: activation invalidates M records although the preview reported N, with no new preview required', async () => {
  const store = new CasStore();
  const a = await openVault(store);
  const b = await openVault(store); // another tab / handle on the same store
  await a.save(recordAt(1));

  const preview = await a.previewImport(await backupOf([recordAt(3)]));
  const N = preview.invalidatedCount;
  console.log(`P12F-006 preview invalidatedCount N=${N}`);

  // Another handle commits a reorg after the preview: this moves the vault's invalidation cutoff.
  await b.invalidateFrom(100n, [], () => Promise.resolve(`0x${'9'.repeat(64)}`));

  await a.activateImport(preview); // resolves: no refusal, no re-preview demanded
  const M = (await a.read()).filter((r) => r.id === recordAt(3).id && r.evidenceStatus === 'invalidated-after-reorg').length;
  console.log(`P12F-006 after activation, imported records invalidated M=${M}`);

  expect(N).toBe(0);
  expect(M).toBe(1);
  expect(M).not.toBe(N); // the user confirmed a preview that understated the effect
});
