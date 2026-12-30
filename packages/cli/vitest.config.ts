import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// CI only builds core-crypto, invoice-schema and chain-adapters, so sibling packages are resolved from source.
const src = (name: string): string =>
  fileURLToPath(new URL(`../${name}/src/index.ts`, import.meta.url));

/**
 * Test files that spend most of their time in key derivation (scrypt). V8 coverage makes that code several times slower, so
 * `npm test` runs these files in a second pass, without coverage (vitest.nocov.config.ts).
 * Only list a file whose source files are also covered by other tests. scripts/tests/test-passes.test.mjs checks that every
 * test file runs in exactly one pass.
 */
export const keyDerivationTests = [
  'src/backup-generate.test.ts',
  'src/backup-output-verify.test.ts',
  'src/c04.backupRecovery.test.ts',
];

export default defineConfig({
  plugins: [
    {
      // Only while coverage is on, so `vitest run <file> --coverage=false` still finds these files.
      name: 'ghostpay-key-derivation-tests',
      configureVitest({ vitest, project }) {
        if (vitest.config.coverage.enabled) project.config.exclude.push(...keyDerivationTests);
      },
    },
  ],
  resolve: {
    alias: {
      '@ghostpay/ux-vault/portable': fileURLToPath(new URL('../ux-vault/src/portable.ts', import.meta.url)),
      '@ghostpay/core-crypto': src('core-crypto'),
      '@ghostpay/chain-adapters': src('chain-adapters'),
      '@ghostpay/btc-silent-payments': src('btc-silent-payments'),
      '@ghostpay/chain-solana': src('chain-solana'),
      '@ghostpay/chain-tron': src('chain-tron'),
      '@ghostpay/qr-exchange': src('qr-exchange'),
      '@ghostpay/ux-vault': src('ux-vault'),
      '@ghostpay/merchant-multisig': src('merchant-multisig'),
      '@ghostpay/i18n': src('i18n'),
      '@ghostpay/invoice-schema': src('invoice-schema'),
      '@ghostpay/merchant-billing': src('merchant-billing'),
      '@ghostpay/merchant-hooks': src('merchant-hooks'),
      '@ghostpay/merchant-ledger': src('merchant-ledger'),
      '@ghostpay/sandbox': src('sandbox'),
      '@ghostpay/net-transport': src('net-transport'),
      '@ghostpay/net-harness': src('net-harness'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Many backup, reconcile and receipt tests run the real scrypt profile several times. Hosted Windows runners derive keys
    // several times slower than Linux (a single test passes 60 s there), so only Windows gets the longer limits.
    testTimeout: process.platform === 'win32' ? 180_000 : 60_000,
    hookTimeout: process.platform === 'win32' ? 180_000 : 10_000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.testutil.ts', 'src/index.ts', 'src/bin.ts'],
      thresholds: { statements: 95, branches: 90, functions: 95, lines: 95 },
    },
  },
});
