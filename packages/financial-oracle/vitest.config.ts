import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

// Coverage gates the oracle itself (src/oracle). Differential, fuzz and stress files are tests.
export default defineConfig({
  resolve: {
    alias: {
      '@ghostpay/core-crypto': here('../core-crypto/src/index.ts'),
      '@ghostpay/invoice-schema': here('../invoice-schema/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 120_000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/oracle/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.testutil.ts', 'src/oracle/index.ts'],
      thresholds: { statements: 100, branches: 95, functions: 100, lines: 100 },
    },
  },
});
