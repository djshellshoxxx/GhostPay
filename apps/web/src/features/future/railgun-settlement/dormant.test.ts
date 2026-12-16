import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', '..', '..');
const WEB = join(SRC, '..');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

/** Module specifiers from static imports, re-exports, dynamic import() and require(). */
function specifiers(source: string): string[] {
  const re = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  return [...source.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
}

describe('dormant RAILGUN settlement UI', () => {
  it('is not imported by App, AppLean, AppShell, main, state, views or any other non-test source outside its folder', () => {
    const entryPoints = ['App.tsx', 'AppLean.tsx', 'AppShell.tsx', 'main.tsx', 'state.tsx'].map((f) => join(SRC, f));
    for (const f of entryPoints) expect(statSync(f).isFile(), f).toBe(true);
    const outside = walk(SRC).filter((f) => !f.startsWith(HERE) && !/\.test\.|\.testutil\./.test(f));
    expect(outside.length).toBeGreaterThan(50);
    expect(outside).toEqual(expect.arrayContaining(entryPoints));
    const offenders = outside.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      const viaImport = specifiers(text).filter((s) => /railgun-settlement/.test(s));
      const viaGlob = /import\.meta\.glob\s*\(/.test(text) && /features\/future|railgun/.test(text);
      return [...viaImport.map((s) => `${relative(WEB, f)} -> ${s}`), ...(viaGlob ? [`${relative(WEB, f)} -> import.meta.glob`] : [])];
    });
    expect(offenders).toEqual([]);
    // Route-like HTML entry points must not reference it either.
    for (const html of ['index.html', 'help.html', 'privacy.html']) expect(readFileSync(join(WEB, html), 'utf8')).not.toMatch(/railgun-settlement/);
  });

  it('imports no SDK, prover, settlement package or network code, only React, local files and the shared Notice', () => {
    const own = walk(HERE).filter((f) => !/\.test\.|\.testutil\./.test(f));
    expect(own.length).toBeGreaterThanOrEqual(7);
    const allowed = /^(react|\.\/[A-Za-z-]+(\.css)?|\.\.\/\.\.\/\.\.\/components\/Common)$/;
    const bad = own.flatMap((f) => specifiers(readFileSync(f, 'utf8')).filter((s) => !allowed.test(s)).map((s) => `${relative(HERE, f)} -> ${s}`));
    expect(bad).toEqual([]);
    for (const f of own) expect(readFileSync(f, 'utf8'), f).not.toMatch(/\bfetch\s*\(|new\s+Worker|WebAssembly\.|indexedDB\.|localStorage\.|['"]snarkjs|@railgun-community|@ghostpay\//);
  });

  it('adds no dependency to apps/web/package.json', () => {
    const pkg = JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    expect(names.filter((n) => /railgun|snarkjs|settlement|level-js|ffjavascript|circom/i.test(n))).toEqual([]);
  });
});
