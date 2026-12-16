// Bundles application code that the built reader embeds into one ESM file in a throwaway directory and imports it under
// Node: the journal container (apps/web/src/lib/attemptJournalPortable.ts, which the reader decrypts with) and the
// reader's own input normaliser (tools/payment-journal-reader/normalize.ts). This lets the property tests run the real
// code thousands of cheap refusals deep without a browser; the HTML reader itself is exercised separately in
// scenarios.journal*.test.mjs.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { repoRoot } from './sandbox.mjs';

async function importBundled(entry) {
  const bundle = await build({
    configFile: false, root: repoRoot, logLevel: 'error',
    resolve: { alias: { '@ghostpay/invoice-schema': resolve(repoRoot, 'packages/invoice-schema/src/index.ts') } },
    build: { write: false, target: 'node22', lib: { entry: resolve(repoRoot, entry), formats: ['es'], fileName: 'bundled' } },
  });
  const chunk = (Array.isArray(bundle) ? bundle[0] : bundle).output.find((o) => o.type === 'chunk');
  const dir = mkdtempSync(join(tmpdir(), 'w3-lib-'));
  const file = join(dir, 'bundled.mjs');
  writeFileSync(file, chunk.code);
  const module = await import(pathToFileURL(file).href);
  return { module, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function loadOpenJournalBackup() {
  const { module, dispose } = await importBundled('apps/web/src/lib/attemptJournalPortable.ts');
  return { openJournalBackup: module.openJournalBackup, dispose };
}

/** The reader's own text normaliser, bundled exactly as the reader build bundles it. */
export async function loadJournalNormalizer() {
  const { module, dispose } = await importBundled('tools/payment-journal-reader/normalize.ts');
  return { normalizeJournalText: module.normalizeJournalText, dispose };
}
