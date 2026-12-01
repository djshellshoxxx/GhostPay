import { vi } from 'vitest';

// This suite permits no network at all. Inject in-memory transport ports in each feature campaign.
// Test code is trusted repository code: this is an accidental-egress guard, not a hostile-code sandbox.
const { deny, block } = vi.hoisted(() => {
  const deny = () => { throw new Error('QUALIFICATION_NETWORK_FORBIDDEN'); };
  const block = (actual: Record<string, unknown>, names: string[]) => {
    const overrides = Object.fromEntries(names.map((name) => [name, deny]));
    return { ...actual, ...overrides, default: { ...(actual.default as object), ...overrides } };
  };
  return { deny, block };
});
vi.stubGlobal('fetch', deny);
vi.stubGlobal('WebSocket', class { constructor() { deny(); } });
vi.mock('node:http', async (original) => block(await original<typeof import('node:http')>(), ['request', 'get']));
vi.mock('node:https', async (original) => block(await original<typeof import('node:https')>(), ['request', 'get']));
vi.mock('node:net', async (original) => block(await original<typeof import('node:net')>(), ['connect', 'createConnection']));
vi.mock('node:tls', async (original) => block(await original<typeof import('node:tls')>(), ['connect']));
