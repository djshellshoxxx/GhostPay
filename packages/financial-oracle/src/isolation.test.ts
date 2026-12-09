// Independence and production-isolation guards for the oracle (GP-FINANCIAL-ORACLE requirement B/I).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const root = resolve(here, '../../..');
const pkg = JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')) as Record<string, unknown>;

function importsOf(file: string): string[] {
  const src = readFileSync(file, 'utf8');
  return [...src.matchAll(/(?:^|\n)\s*(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
}

describe('oracle independence', () => {
  it('oracle modules import only sibling oracle modules (no production fee or amount code)', () => {
    const dir = resolve(here, 'oracle');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      for (const spec of importsOf(join(dir, f))) expect(spec, `${f} imports ${spec}`).toMatch(/^\.\/[a-z]+\.js$/);
    }
  });
  it('oracle modules use no floating-point number APIs on amounts', () => {
    const dir = resolve(here, 'oracle');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/parseFloat|Number\(|Math\.(round|floor|ceil|pow)|toFixed|\bnumber\b\s*\*/);
    }
  });
});

describe('production isolation', () => {
  it('is private, has no build script and ships no files', () => {
    expect(pkg['private']).toBe(true);
    expect((pkg['scripts'] as Record<string, string>)['build']).toBeUndefined();
    expect(pkg['main'] ?? pkg['exports'] ?? pkg['files']).toBeUndefined();
    expect(pkg['dependencies']).toBeUndefined();
  });
  it('no other workspace depends on @ghostpay/financial-oracle', () => {
    const offenders: string[] = [];
    for (const group of ['packages', 'apps']) {
      for (const name of readdirSync(join(root, group))) {
        const p = join(root, group, name, 'package.json');
        if (!existsSync(p) || name === 'financial-oracle') continue;
        const m = JSON.parse(readFileSync(p, 'utf8')) as Record<string, Record<string, string> | undefined>;
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          if (m[k]?.['@ghostpay/financial-oracle'] !== undefined) offenders.push(`${group}/${name}:${k}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
