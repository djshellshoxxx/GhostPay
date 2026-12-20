import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@ghostpay/chain-adapters': here('../../packages/chain-adapters/src/index.ts'),
      '@ghostpay/relayer-guard/secrets': here('../../packages/relayer-guard/src/secrets.ts'),
      '@ghostpay/relayer-guard': here('../../packages/relayer-guard/src/index.ts'),
      '@ghostpay/core-crypto': here('../../packages/core-crypto/src/index.ts'),
      '@ghostpay/invoice-schema': here('../../packages/invoice-schema/src/index.ts'),
      '@ghostpay/net-transport': here('../../packages/net-transport/src/index.ts'),
      '@ghostpay/net-harness': here('../../packages/net-harness/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 60_000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.testutil.ts', 'src/main.ts'],
      thresholds: { statements: 95, branches: 90, functions: 95, lines: 95 },
    },
  },
});
