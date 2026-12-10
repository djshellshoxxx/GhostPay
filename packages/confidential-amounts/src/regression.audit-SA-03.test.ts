/**
 * SA-03 regression (audit 2026-12-09; was the failing-first repro): the chain guard and the default CT-1 manifest are exported as mutable objects
 * (`MAINNET_CHAIN_IDS`, `BACKEND_CHAINS`, `CT1_MANIFEST`, and the `origins` array inside the otherwise frozen
 * `CT1_FHE_KEY_PINS`). Any code in the same realm that imports the package entry (an app helper that "extends" a list,
 * a sort/splice on the exported array, a compromised dependency) silently changes which chains are refused and which
 * router/token the default `ZamaBackend` trusts. `CT1_FHE_KEY_PINS`, `ZAMA_SDK_PROVENANCE` and `PINNED_MANIFEST_DIGESTS`
 * are frozen, so the omission is inconsistent. The test only asserts the security constants are deep-frozen; it never
 * mutates the shared module state (other test files in the same worker would see it).
 * Command: npx --no -- vitest run src/regression.audit-SA-03.test.ts --coverage=false
 */
import { describe, expect, it } from 'vitest';
import { BACKEND_CHAINS, CT1_MANIFEST, MAINNET_CHAIN_IDS } from './index.js';
import { CT1_FHE_KEY_PINS } from './backends/zama-artifacts.js';

function deepFrozen(v: unknown, seen = new Set<unknown>()): boolean {
  if (v === null || typeof v !== 'object' || seen.has(v)) return true;
  seen.add(v);
  if (!Object.isFrozen(v)) return false;
  return Object.values(v).every((x) => deepFrozen(x, seen));
}

describe('SA-03 regression: exported chain guard and default manifest are deep-frozen', () => {
  it('MAINNET_CHAIN_IDS is frozen (a push/splice must not reopen mainnet)', () => {
    expect(Object.isFrozen(MAINNET_CHAIN_IDS)).toBe(true);
  });

  it('BACKEND_CHAINS and each list in it are frozen', () => {
    expect(deepFrozen(BACKEND_CHAINS)).toBe(true);
  });

  it('CT1_MANIFEST is deep-frozen (router/token pins, relayer and protocol addresses)', () => {
    expect(deepFrozen(CT1_MANIFEST)).toBe(true);
  });

  it('CT1_FHE_KEY_PINS is deep-frozen, including the origins list', () => {
    expect(deepFrozen(CT1_FHE_KEY_PINS)).toBe(true);
  });
});
