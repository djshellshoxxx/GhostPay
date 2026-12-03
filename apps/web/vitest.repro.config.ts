import { configDefaults, defineConfig } from 'vitest/config';
import base from './vite.config';

/**
 * Private-path bypass reproductions (docs/handoffs/PRIVATE_PATH_ENFORCEMENT_20261203.md). They assert the required
 * behaviour and FAIL on the current source by design, so they are excluded from `npm test`: the default include is
 * `src/**\/*.test.*` and these are `src/test/repro/*.repro.tsx`. Run with `npx vitest run --config vitest.repro.config.ts`.
 * When a bypass is fixed, move its case into the default suite.
 */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['src/test/repro/**/*.repro.{ts,tsx}'],
    exclude: [...configDefaults.exclude],
    coverage: { ...base.test?.coverage, enabled: false },
  },
});
