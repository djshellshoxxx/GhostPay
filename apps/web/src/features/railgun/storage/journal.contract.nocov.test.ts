// The settlement provider's own journal suites, run against the vault instead of the in-memory reference port.
import { expect, it, vi } from 'vitest';

vi.mock('../../../../../../packages/settlement-provider/src/journal.js', async (original) => ({
  ...(await original<object>()), InMemoryIntentJournal: (await import('./ports.testutil')).VaultJournal,
}));

vi.setConfig({ testTimeout: 300_000 }); // the property tests open hundreds of vaults
await import('../../../../../../packages/settlement-provider/src/journal.test.js');
await import('../../../../../../packages/settlement-provider/src/remediation-r1.test.js');
await import('../../../../../../packages/settlement-provider/src/remediation-r2.test.js');
await import('../../../../../../packages/settlement-provider/src/integration-r1.test.js');

it('the suites above ran on the vault', async () => {
  const upstream = await import('../../../../../../packages/settlement-provider/src/journal.js');
  expect(upstream.InMemoryIntentJournal).toBe((await import('./ports.testutil')).VaultJournal);
});
