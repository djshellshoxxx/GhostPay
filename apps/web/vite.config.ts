import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { configDefaults, defineConfig } from 'vitest/config';
import { parseReleaseKeys, validateDeployments } from './scripts/validate-deployments.mjs';
import { localBuildProfilePlugins, parseProfile, type ChunkModules } from './scripts/localBuildProfile.mjs';

const releaseKeys = parseReleaseKeys(process.env['GHOSTPAY_RELEASE_PUBKEYS']);
const buildProfile = parseProfile(process.env['GHOSTPAY_LOCAL_BUILD_PROFILE']);
const webRoot = fileURLToPath(new URL('.', import.meta.url));
const workerEvidence: { chunks: ChunkModules[] }[] = [];
const profileOptions = {
  env: process.env,
  leanAppPath: resolve(webRoot, 'src/AppLean.tsx'),
  publicDir: resolve(webRoot, 'public'),
  workerEvidence,
};
const deploymentsDir = process.env['GHOSTPAY_DEPLOYMENTS_DIR'] === undefined
  ? fileURLToPath(new URL('./deployments', import.meta.url))
  : resolve(process.env['GHOSTPAY_DEPLOYMENTS_DIR']);

/** Raw manifest text is compiled into the hashed bundle; malformed file names are rejected by validateDeployments. */
function readManifests(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const match = /^([1-9][0-9]{0,15})\.json$/.exec(name);
    if (match?.[1] !== undefined) out[match[1]] = readFileSync(resolve(dir, name), 'utf8');
  }
  return out;
}

// Build identification (deterministic: no timestamps). GP_COMMIT is supplied by the release build; a plain local
// build reports "unknown". The manifest digest lets operators detect an app/manifest mismatch without trusting the page.
const rawCommit = process.env['GP_COMMIT'] ?? '';
const buildCommit = /^[0-9a-f]{7,40}$/.test(rawCommit) ? rawCommit : 'unknown';
const manifests = readManifests(deploymentsDir);
const buildInfo = {
  app: 'ghostpay-web',
  version: (JSON.parse(readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')) as { version: string }).version,
  commit: buildCommit,
  pagesOrigin: process.env['VITE_GHOSTPAY_PAGES_ORIGIN'] || null,
  manifestsSha256: createHash('sha256').update(JSON.stringify(manifests)).digest('hex'),
};

/**
 * Test files that spend most of their time in key derivation (scrypt). V8 coverage makes that code about 7 times slower, so
 * `npm test` runs these files in its second pass, without coverage (vitest.nocov.config.ts); see DEVIATIONS.md.
 * Only list a file whose source files are also covered by other tests: compare the coverage table before and after.
 * scripts/tests/test-passes.test.mjs checks that every test file runs in exactly one pass.
 */
export const keyDerivationTests = [
  'src/components/BackupInventory.test.tsx',
  'src/components/PortableSeller.test.tsx',
  'src/components/TagArchive.test.tsx',
  'src/components/WalletAttempts.dismissed.test.tsx',
  'src/lib/attemptJournal.vectors.test.ts',
  'src/lib/backupInventory.sweep.test.ts',
  'src/lib/backupInventory.test.ts',
  'src/lib/duplicateAttemptJournal.c07.test.ts',
  'src/lib/duplicateAttemptJournal.guards.test.ts',
  'src/lib/keyVault.secretExport.test.ts',
  'src/lib/keyVault.test.ts',
  'src/lib/keystore.test.ts',
  'src/lib/paymentKeyExport.c01.test.ts',
  'src/lib/paymentKeyExport.interop.test.ts',
  'src/lib/paymentKeyExport.recovery.test.ts',
  'src/lib/paymentKeyExport.test.ts',
  'src/lib/portableSeller.test.ts',
  'src/lib/requestFileInterop.test.ts',
  'src/lib/session.backupFuzz.test.ts',
  'src/lib/session.test.ts',
  'src/lib/sweepJournalBackup.test.ts',
  'src/lib/tagArchive.test.ts',
  'src/lib/tagArchive.vectors.test.ts',
  'src/test/system-invariants/lifecycle.regressions.test.ts',
  'src/views/SellerKeys.outcomes.test.tsx',
];

// Static, CSP-friendly build: no inline scripts or styles, no source maps, no data: URI inlining,
// no modulepreload polyfill (it injects inline code). Everything is emitted as same-origin files.
export default defineConfig({
  resolve: { alias: {
    '@ghostpay/ux-vault/portable': resolve(webRoot, '../../packages/ux-vault/src/portable.ts'),
    '@ghostpay/invoice-schema': resolve(webRoot, '../../packages/invoice-schema/src/index.ts'),
    '@ghostpay/qr-exchange': resolve(webRoot, '../../packages/qr-exchange/src/index.ts'),
    // The pool SDK's Poseidon imports Node's `assert`; only the opt-in Privacy Pools build bundles it (D11).
    assert: resolve(webRoot, 'src/features/privacypools/assert-shim.ts'),
  } },
  define: {
    __GHOSTPAY_RELEASE_KEYS__: JSON.stringify(releaseKeys),
    __GHOSTPAY_MANIFESTS__: JSON.stringify(manifests),
    // Unit tests must not inherit the shell's e2e profile; profile-specific tests pass it explicitly.
    __GHOSTPAY_PROFILE__: JSON.stringify(process.env['VITEST'] === undefined ? buildProfile : 'full'),
  },
  plugins: [
    react(),
    ...localBuildProfilePlugins(profileOptions),
    {
      name: 'ghostpay-verify-bundled-deployments',
      apply: 'build',
      async buildStart() {
        const problems = await validateDeployments(deploymentsDir, releaseKeys);
        if (problems.length > 0) throw new Error(`deployments/ failed validation:\n - ${problems.join('\n - ')}`);
      },
    },
    {
      name: 'ghostpay-build-info',
      apply: 'build',
      transformIndexHtml: () => [
        { tag: 'meta', attrs: { name: 'ghostpay-build', content: buildInfo.commit }, injectTo: 'head' },
      ],
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'build-info.json', source: `${JSON.stringify(buildInfo)}\n` });
      },
    },
    {
      // The dev server and React Refresh inject inline scripts; the production CSP meta must not apply there.
      name: 'ghostpay-dev-without-meta-csp',
      apply: 'serve',
      transformIndexHtml: (html: string): string =>
        html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, ''),
    },
    {
      // Only while coverage is on, so `vitest run <file> --coverage=false` still finds these files.
      name: 'ghostpay-key-derivation-tests',
      configureVitest({ vitest, project }) {
        if (vitest.config.coverage.enabled) project.config.exclude.push(...keyDerivationTests);
      },
    },
  ],
  base: './',
  // Lean copies non-executable public assets itself, without the preserved embed SDKs.
  ...(buildProfile === 'lean' ? { publicDir: false as const } : {}),
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 1200,
  },
  worker: { format: 'es', plugins: () => localBuildProfilePlugins({ ...profileOptions, worker: true }) },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    // jsdom has no navigator.locks; see src/test/setup.ts (test-only in-process lock, never bundled).
    setupFiles: ['src/test/setup.ts'],
    // `*.nocov.test.*` run in a separate pass without coverage (vitest.nocov.config.ts), as do keyDerivationTests (above)
    // when this pass measures coverage; see DEVIATIONS.md.
    exclude: [...configDefaults.exclude, 'src/**/*.nocov.test.{ts,tsx}'],
    testTimeout: 60_000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      // Exclusions are justified in DEVIATIONS.md (section "Coverage exclusions").
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.testutil.{ts,tsx}',
        'src/test/**',
        'src/main.tsx',
        'src/vite-env.d.ts',
        'src/lib/scanner.worker.ts',
        'src/lib/idbStore.ts',
        'src/lib/defaultServices.ts',
        'src/lib/workerFactory.ts',
      ],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
