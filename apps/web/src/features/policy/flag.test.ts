import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPolicyFeatureEnabled, POLICY_FLAG } from './flag';

afterEach(() => { vi.unstubAllEnvs(); });

describe('isPolicyFeatureEnabled', () => {
  it('requires the exact opt-in value', () => {
    expect(isPolicyFeatureEnabled({})).toBe(false);
    expect(isPolicyFeatureEnabled({ [POLICY_FLAG]: '0' })).toBe(false);
    expect(isPolicyFeatureEnabled({ [POLICY_FLAG]: 'true' })).toBe(false);
    expect(isPolicyFeatureEnabled({ [POLICY_FLAG]: '1' })).toBe(true);
  });

  it('uses the build flag when no override is supplied', () => {
    vi.stubEnv(POLICY_FLAG, undefined);
    expect(isPolicyFeatureEnabled()).toBe(false);
    vi.stubEnv(POLICY_FLAG, '1');
    expect(isPolicyFeatureEnabled()).toBe(true);
    expect(isPolicyFeatureEnabled({})).toBe(false);
  });

  it('keeps unreferenced build environment values out of the emitted module', async () => {
    const unusedValue = 'ghostpay-unused-policy-build-value';
    vi.stubEnv(POLICY_FLAG, '0');
    vi.stubEnv('VITE_GHOSTPAY_POLICY_TEST_UNUSED', unusedValue);

    const result = await build({
      configFile: false,
      envFile: false,
      logLevel: 'silent',
      build: {
        lib: { entry: fileURLToPath(new URL('./flag.ts', import.meta.url)), formats: ['es'] },
        minify: false,
        write: false,
      },
    });

    const bundle = Array.isArray(result) ? result[0] : result;
    if (bundle === undefined || !('output' in bundle)) throw new Error('Expected a built ES module');
    const chunk = bundle.output.find((item) => item.type === 'chunk' && item.isEntry);
    if (chunk?.type !== 'chunk') throw new Error('Expected an entry chunk');
    expect(chunk.code.includes(unusedValue)).toBe(false);
  });
});
