// Node environment: reads source files, so it needs no DOM.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPolicyFeatureEnabled, POLICY_FLAG } from './flag';

afterEach(() => { vi.unstubAllEnvs(); });

describe('isPolicyFeatureEnabled', () => {
  it('is off unless the build sets the flag to exactly 1', () => {
    expect(isPolicyFeatureEnabled({})).toBe(false);
    expect(isPolicyFeatureEnabled({ [POLICY_FLAG]: '0' })).toBe(false);
    expect(isPolicyFeatureEnabled({ [POLICY_FLAG]: 'true' })).toBe(false);
    expect(isPolicyFeatureEnabled({ [POLICY_FLAG]: '1' })).toBe(true);
  });

  it('reads only the named flag from the build environment by default', () => {
    vi.stubEnv(POLICY_FLAG, '1');
    expect(isPolicyFeatureEnabled()).toBe(true);
    vi.stubEnv(POLICY_FLAG, '');
    expect(isPolicyFeatureEnabled()).toBe(false);
  });
});

/** Strip comments so a documented warning cannot trip the scan; strings are kept (a quoted use still counts). */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) yield path;
  }
}

describe('whole build environment', () => {
  it('is never passed, spread, aliased or defaulted in application source', () => {
    // `import.meta.env.VITE_X` and `import.meta.env['VITE_X']` are replaced one value at a time. Any other use keeps
    // the whole object, so Vite inlines every VITE_* value into the importing bundle.
    const wholeUse = /import\.meta\.env(?![.[\w])/;
    const offenders = [...sources(join(__dirname, '..', '..'))].filter((file) => wholeUse.test(code(readFileSync(file, 'utf8'))));
    expect(offenders).toEqual([]);
  });
});
