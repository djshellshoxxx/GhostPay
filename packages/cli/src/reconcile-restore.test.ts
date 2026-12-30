// GP-1230-RECONRESTORE through the operator CLI: a backup imported into an empty file provisionally reserves its linked
// invoice, and only `record` over fresh canonical evidence turns the restored link back into a current one.
import { expect, it } from 'vitest';
import { createReconciliationApi, type ReconciliationRecord, type ReconciliationVaultHandle } from '@ghostpay/ux-vault/portable';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { run } from './run.js';
import { MemoryReconciliationStore, sha256Text } from './backup-data.js';
import { NOW, stdoutJson } from './fixtures.testutil.js';
import { reconciliationWorld, RECON_CREDS, RECON_LIVE, SELLER_ID, VIEW_HEX } from './reconciliation-fixtures.testutil.js';

type World = Awaited<ReturnType<typeof reconciliationWorld>>;
const core = createReconciliationApi();
const clear = (w: World): void => { w.io.out.length = 0; w.io.err.length = 0; };
const digestOf = (w: World): string => `0x${Buffer.from(invoiceDigest(w.signed.invoice)).toString('hex')}`;

/** Runs `change` on a copy of the encrypted file `from` and stores the result as `to`. */
async function rewrite(w: World, from: string, to: string, change: (vault: ReconciliationVaultHandle) => Promise<unknown>) {
  const vault = new core.ReconciliationVault(new MemoryReconciliationStore(w.io.files.get(from)), { sellerKeyId: SELLER_ID, chainId: 11155111 }, () => undefined, () => NOW * 1000);
  await vault.unlock(Uint8Array.from(Buffer.from(VIEW_HEX, 'hex')));
  try {
    await change(vault);
    w.io.files.set(to, await vault.exportEncrypted());
  } finally { vault.lock(); }
}
async function records(w: World, file: string) {
  let found: Awaited<ReturnType<ReconciliationVaultHandle['read']>> = [];
  await rewrite(w, file, 'scratch.json', async (vault) => { found = await vault.read(); });
  return found;
}
const recordArgs = (input: string, out: string): string[] =>
  ['reconcile', 'record', '--in', input, ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', out, '--json'];

/** The fixture's real payment, as this CLI records it after fresh verification. */
async function verifiedPayment(w: World): Promise<ReconciliationRecord> {
  expect(await run(recordArgs('history.json', 'source.json'), w.io)).toBe(0);
  const [{ provenance, ...payment }] = [(await records(w, 'source.json'))[0]!];
  void provenance;
  clear(w);
  return payment;
}
/** An older payment of the same amount that no provider in this world can show again. */
function otherPayment(payment: ReconciliationRecord, byte = '77'): ReconciliationRecord {
  const transactionHash = `0x${byte.repeat(32)}`;
  return { ...payment, transactionHash, id: payment.id.replace(payment.transactionHash, transactionHash) };
}
const importArgs = (input: string, backup: string, out: string): string[] =>
  ['reconcile', 'import', '--in', input, '--backup', backup, '--viewing-key-file', 'view.hex', '--approve', '--out', out, '--json'];
/** `reconcile create` followed by `reconcile import` of a backup holding `linked`. */
async function restoreIntoEmptyFile(w: World, linked: ReconciliationRecord, afterLink?: (vault: ReconciliationVaultHandle) => Promise<unknown>): Promise<void> {
  await rewrite(w, 'history.json', 'backup.json', async (vault) => {
    await vault.save({ ...linked, invoiceDigest: digestOf(w) });
    await afterLink?.(vault);
  });
  expect(await run(['reconcile', 'create', '--chain', '11155111', ...RECON_CREDS, '--out', 'empty.json', '--json'], w.io)).toBe(0);
  expect(await run(importArgs('empty.json', 'backup.json', 'restored.json'), w.io)).toBe(0);
  clear(w);
}
/** The fixture's own payment would be a second one for the held invoice: the live CLI has no exact proposal for it. */
async function expectHeld(w: World, file: string, linked: ReconciliationRecord): Promise<void> {
  clear(w);
  const out = `${file}.proposal`;
  expect(await run(['reconcile', 'propose', '--in', file, ...RECON_CREDS, ...RECON_LIVE, '--record', w.recordId, '--out', out, '--json'], w.io)).not.toBe(0);
  expect(w.io.files.has(out)).toBe(false);
  expect(w.io.err.join('')).toContain('NO_EXACT_PROPOSAL');
  clear(w);
  expect((await records(w, file)).find((r) => r.id === linked.id)).toMatchObject({ provenance: 'imported-history', invoiceDigest: digestOf(w) });
}
async function proposalsFor(w: World, file: string, recordId: string): Promise<unknown> {
  clear(w);
  expect(await run(['reconcile', 'propose', '--in', file, '--viewing-key-file', 'view.hex', '--record', recordId, '--json'], w.io)).toBe(0);
  const out = stdoutJson(w.io) as { proposals: unknown[] };
  clear(w);
  return out.proposals[0];
}

it('shows restored-link for a second payment until the original one is recorded from fresh evidence', async () => {
  const w = await reconciliationWorld();
  const original = await verifiedPayment(w);
  await restoreIntoEmptyFile(w, original);
  const second = otherPayment(original);
  await rewrite(w, 'restored.json', 'two.json', (vault) => vault.save(second));

  expect(await proposalsFor(w, 'two.json', second.id)).toMatchObject({
    kind: 'ambiguous', reason: 'restored-link', candidates: [{ invoiceDigest: digestOf(w) }], currentChainVerified: false,
  });
  // The restored record stays history until this run verifies it.
  expect((await records(w, 'two.json')).find((r) => r.id === original.id)).toMatchObject({ provenance: 'imported-history' });

  expect(await run(recordArgs('two.json', 'revalidated.json'), w.io)).toBe(0);
  expect((await records(w, 'revalidated.json')).find((r) => r.id === original.id)).toMatchObject({
    provenance: 'live-scan', evidenceStatus: 'verified-at-scan', invoiceDigest: digestOf(w),
  });
  expect(await proposalsFor(w, 'revalidated.json', second.id)).toMatchObject({ kind: 'none' });
});

it('refuses to propose or confirm a second payment for an invoice that a restored link holds', async () => {
  const w = await reconciliationWorld();
  const original = await verifiedPayment(w);
  const liveArgs = [...RECON_CREDS, ...RECON_LIVE];
  // A reviewed proposal from before the restore: exact while the invoice was open.
  expect(await run(['reconcile', 'propose', '--in', 'history.json', ...liveArgs, '--record', w.recordId, '--out', 'reviewed.json', '--json'], w.io)).toBe(0);
  await restoreIntoEmptyFile(w, otherPayment(original));

  expect(await run(['reconcile', 'propose', '--in', 'restored.json', ...liveArgs, '--record', w.recordId, '--out', 'proposal.json', '--json'], w.io)).not.toBe(0);
  expect(w.io.files.has('proposal.json')).toBe(false);
  expect(w.io.err.join('')).toContain('NO_EXACT_PROPOSAL');
  clear(w);

  // Even when the reviewed proposal is rebound to the restored file's exact bytes, confirmation re-runs matching.
  const rebound = { ...JSON.parse(w.io.files.get('reviewed.json') as string) as Record<string, unknown>, stateSha256: sha256Text(w.io.files.get('restored.json') as string) };
  w.io.files.set('rebound.json', JSON.stringify(rebound));
  expect(await run(['reconcile', 'confirm', '--in', 'restored.json', '--proposal', 'rebound.json', ...liveArgs, '--approve', '--out', 'confirmed.json', '--json'], w.io)).not.toBe(0);
  expect(w.io.files.has('confirmed.json')).toBe(false);
  expect(w.io.err.join('')).not.toContain('STALE_PROPOSAL');
});

it('records the original payment again although the backup held it as quarantined', async () => {
  const w = await reconciliationWorld();
  const original = await verifiedPayment(w);
  await restoreIntoEmptyFile(w, original, (vault) => vault.quarantineInvoicePayments(BigInt(original.blockNumber)));
  expect((await records(w, 'restored.json'))[0]).toMatchObject({ evidenceStatus: 'unverified-at-scan', provenance: 'imported-history' });

  expect(await run(recordArgs('restored.json', 'revalidated.json'), w.io)).toBe(0);
  expect((await records(w, 'revalidated.json'))[0]).toMatchObject({
    provenance: 'live-scan', evidenceStatus: 'verified-at-scan', invoiceDigest: digestOf(w),
  });
});

it('drops a restored link that the fresh evidence contradicts', async () => {
  const w = await reconciliationWorld();
  const original = await verifiedPayment(w);
  await restoreIntoEmptyFile(w, { ...original, amountMinorUnits: '99' });

  expect(await run(recordArgs('restored.json', 'revalidated.json'), w.io)).toBe(0);
  const [recorded] = await records(w, 'revalidated.json');
  expect(recorded).toMatchObject({ provenance: 'live-scan', amountMinorUnits: original.amountMinorUnits });
  expect(recorded).not.toHaveProperty('invoiceDigest');
});

it('keeps the hold when the same backup is imported twice', async () => {
  const w = await reconciliationWorld();
  const linked = otherPayment(await verifiedPayment(w));
  await restoreIntoEmptyFile(w, linked);
  expect(await run(importArgs('restored.json', 'backup.json', 'twice.json'), w.io)).toBe(0);
  clear(w);
  expect(await records(w, 'twice.json')).toEqual(await records(w, 'restored.json'));
  await expectHeld(w, 'twice.json', linked);

  const second = otherPayment(linked, '88');
  await rewrite(w, 'twice.json', 'two.json', (vault) => vault.save(second));
  expect(await proposalsFor(w, 'two.json', second.id)).toMatchObject({ kind: 'ambiguous', reason: 'restored-link' });
});

it.each([
  ['older first', 'older.json', 'newer.json'],
  ['newer first', 'newer.json', 'older.json'],
])('keeps the hold after two overlapping backups are imported, %s', async (_, first, second) => {
  const w = await reconciliationWorld();
  const linked = otherPayment(await verifiedPayment(w));
  const [onlyOlder, onlyNewer] = [otherPayment(linked, '88'), otherPayment(linked, '99')];
  // The older one was taken before the payment was linked; each also holds a record the other lacks.
  await rewrite(w, 'history.json', 'older.json', async (vault) => { await vault.save(linked); await vault.save(onlyOlder); });
  await rewrite(w, 'history.json', 'newer.json', async (vault) => {
    await vault.save({ ...linked, invoiceDigest: digestOf(w) });
    await vault.save(onlyNewer);
  });
  expect(await run(['reconcile', 'create', '--chain', '11155111', ...RECON_CREDS, '--out', 'empty.json', '--json'], w.io)).toBe(0);
  expect(await run(importArgs('empty.json', first, 'one.json'), w.io)).toBe(0);
  expect(await run(importArgs('one.json', second, 'both.json'), w.io)).toBe(0);
  expect((await records(w, 'both.json')).map((r) => r.id).sort()).toEqual([linked.id, onlyOlder.id, onlyNewer.id]);
  await expectHeld(w, 'both.json', linked);
});
