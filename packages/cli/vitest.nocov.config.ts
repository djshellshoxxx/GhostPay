import { defineConfig } from 'vitest/config';
import base, { keyDerivationTests } from './vitest.config';

/** Second test pass for the listed key-derivation tests: coverage is off, nothing else changes. */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: keyDerivationTests,
    coverage: { ...base.test?.coverage, enabled: false },
  },
});
