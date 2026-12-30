// The recovery module's own restore suites, run with restore sessions in the vault instead of the in-memory reference store.
import { expect, it, vi } from 'vitest';

vi.mock('../../../../../../packages/settlement-railgun/src/recovery/restore.js', async (original) => ({
  ...(await original<object>()), InMemoryRestoreSessionStore: (await import('./ports.testutil')).VaultSessions,
}));

vi.setConfig({ testTimeout: 300_000 }); // the property tests open hundreds of vaults
// One upstream case waits one timer turn (`setTimeout(r, 0)`) for the first attempt to write its session. A real store needs longer.
const later = globalThis.setTimeout;
vi.stubGlobal('setTimeout', ((run: () => void, ms?: number) => later(run, ms === 0 ? 500 : ms)));

await import('../../../../../../packages/settlement-railgun/src/recovery/restore.test.js');
await import('../../../../../../packages/settlement-railgun/src/recovery/remediation-r1.test.js');
await import('../../../../../../packages/settlement-railgun/src/recovery/remediation-r2.test.js');
await import('../../../../../../packages/settlement-railgun/src/recovery/recovery.edge.test.js');

it('the suites above ran on the vault', async () => {
  const upstream = await import('../../../../../../packages/settlement-railgun/src/recovery/restore.js');
  expect(upstream.InMemoryRestoreSessionStore).toBe((await import('./ports.testutil')).VaultSessions);
});
