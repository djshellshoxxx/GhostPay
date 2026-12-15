// From packages/confidential-amounts, run vitest run --config src/future/p13/settlement/qualification/vitest.config.mjs.
// The opt-in suite reads checked-out source. The default build and coverage configs exclude *.testutil.ts.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    disableConsoleIntercept: true,
    reporters: ['verbose'],
    include: ['src/future/p13/settlement/qualification/campaign.testutil.ts'],
    testTimeout: 180_000,
    maxWorkers: 1,
  },
});
