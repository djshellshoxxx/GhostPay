// Bundles the application's journal container code (apps/web/src/lib/attemptJournalPortable.ts, the module the built
// reader decrypts with) into one ESM file in a throwaway directory and imports it under Node. This lets the property
// tests run the real library thousands of cheap refusals deep without a browser; the HTML reader itself is exercised
// separately in scenarios.journal*.test.mjs.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { repoRoot } from './sandbox.mjs';

export async function loadOpenJournalBackup() {
  const bundle = await build({
    configFile: false, root: repoRoot, logLevel: 'error',
    resolve: { alias: { '@ghostpay/invoice-schema': resolve(repoRoot, 'packages/invoice-schema/src/index.ts') } },
    build: { write: false, target: 'node22', lib: { entry: resolve(repoRoot, 'apps/web/src/lib/attemptJournalPortable.ts'), formats: ['es'], fileName: 'portable' } },
  });
  const chunk = (Array.isArray(bundle) ? bundle[0] : bundle).output.find((o) => o.type === 'chunk');
  const dir = mkdtempSync(join(tmpdir(), 'w3-lib-'));
  const file = join(dir, 'portable.mjs');
  writeFileSync(file, chunk.code);
  const module = await import(pathToFileURL(file).href);
  return { openJournalBackup: module.openJournalBackup, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}
