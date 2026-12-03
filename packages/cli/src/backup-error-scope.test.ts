// BACKUP_INVALID belongs to the backup file only. Malformed JSON in another input read inside a backup command (an
// invoice, a receipt, an observation set, a proposal) keeps the strict JSON parser's own error code.
import { expect, it } from 'vitest';
import { run } from './run.js';
import { reconciliationWorld, RECON_CREDS } from './reconciliation-fixtures.testutil.js';

const code = (err: string[]): unknown => (JSON.parse(err.join('')) as { error?: { code?: unknown } }).error?.code;

it('malformed invoice JSON in `reconcile register` is a JSON error, not BACKUP_INVALID', async () => {
  const w = await reconciliationWorld();
  w.io.files.set('invoice.json', '{"invoice": {');
  expect(await run(['reconcile', 'register', '--in', 'history.json', '--invoice', 'invoice.json', ...RECON_CREDS, '--out', 'bad.json', '--json'], w.io)).toBe(1);
  expect(code(w.io.err)).toBe('JSON');
  expect(w.io.files.has('bad.json')).toBe(false);
});

it('a backup file that is not JSON at all is still BACKUP_INVALID', async () => {
  const w = await reconciliationWorld();
  w.io.files.set('history.json', 'not json at all');
  expect(await run(['reconcile', 'register', '--in', 'history.json', '--invoice', 'invoice.json', ...RECON_CREDS, '--out', 'bad.json', '--json'], w.io)).toBe(1);
  expect(code(w.io.err)).toBe('BACKUP_INVALID');
});
