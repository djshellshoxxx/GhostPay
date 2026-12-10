import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cacheDir = mkdtempSync(join(tmpdir(), 'ghostpay-c07-vite-'));
process.once('exit', () => rmSync(cacheDir, { recursive: true, force: true }));

export default {
  cacheDir,
  test: {
    include: ['scripts/qualification/c07/stress/journal.campaign.mjs'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 1,
    testTimeout: 900000,
    cache: false,
    execArgv: process.env.GP_C07_COOLDOWN === '1' ? ['--expose-gc'] : [],
  },
};
