import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRailgunFeatureEnabled, RAILGUN_FLAG } from './flag';

afterEach(() => { vi.unstubAllEnvs(); });

describe('isRailgunFeatureEnabled', () => {
  it('requires the exact opt-in value', () => {
    expect(isRailgunFeatureEnabled({})).toBe(false);
    expect(isRailgunFeatureEnabled({ [RAILGUN_FLAG]: '0' })).toBe(false);
    expect(isRailgunFeatureEnabled({ [RAILGUN_FLAG]: 'true' })).toBe(false);
    expect(isRailgunFeatureEnabled({ [RAILGUN_FLAG]: '1' })).toBe(true);
  });

  it('uses the build flag when no override is supplied', () => {
    vi.stubEnv(RAILGUN_FLAG, undefined);
    expect(isRailgunFeatureEnabled()).toBe(false);
    vi.stubEnv(RAILGUN_FLAG, '1');
    expect(isRailgunFeatureEnabled()).toBe(true);
    expect(isRailgunFeatureEnabled({})).toBe(false);
  });

  it('keeps unreferenced build environment values out of the emitted module', async () => {
    const unusedValue = 'ghostpay-unused-railgun-build-value';
    vi.stubEnv(RAILGUN_FLAG, '0');
    vi.stubEnv('VITE_GHOSTPAY_RAILGUN_TEST_UNUSED', unusedValue);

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
