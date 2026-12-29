import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+'([^']+)'/g;

/** Every module reachable from the wallet entry through relative imports, with its bare imports. */
function reachable(): { files: string[]; bare: string[] } {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const stack = [join(SRC, 'wallet', 'index.ts')];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT_RE)) {
      const spec = m[1] as string;
      if (spec.startsWith('.')) stack.push(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      else bare.add(spec);
    }
  }
  return { files: [...seen].map((f) => f.slice(SRC.length + 1)).sort(), bare: [...bare].sort() };
}

describe('browser-safe wallet entry (P09-A10)', () => {
  it('reaches no Node module and nothing of the sponsor service', () => {
    const { files, bare } = reachable();
    const walletSources = readdirSync(join(SRC, 'wallet'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.testutil.ts'))
      .map((f) => `wallet/${f}`);
    expect(files).toEqual(['chainGuard.ts', 'errors.ts', 'modes.ts', ...walletSources].sort());
    expect(bare).toEqual(['viem']);
  });
});
