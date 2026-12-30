import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

// ---------------------------------------------------------------------------------------------------------------
// W6S-07 (lean guard): the settlement packages and the RAILGUN SDK must not reach the shipped app. apps/web/scripts
// (the lean build profile) is outside this worker's paths, so this test checks the same thing from here.

/** Settlement packages, the RAILGUN SDK, and relative or path imports of the settlement package sources. */
const SETTLEMENT_REF = /^@ghostpay\/settlement-|^@railgun-community\/|(^|\/)packages\/settlement-|(^|[/'"])settlement-(provider|railgun)(\/|$)/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'test-results', 'playwright-report', '.vite']);
const CODE_OR_CONFIG = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|html)$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions'] as const;

function walkAll(dir: string, skip: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (full === skip || SKIP_DIRS.has(name)) continue;
    if (statSync(full).isDirectory()) out.push(...walkAll(full, skip));
    else if (CODE_OR_CONFIG.test(name)) out.push(full);
  }
  return out;
}

/** Import specifiers plus every quoted string (aliases, optimizeDeps lists, script src, JSON values). */
function references(source: string): string[] {
  const quoted = [...source.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
  return [...specifiers(source), ...quoted];
}

/** Every package name a package.json declares, in any dependency field (nested override keys included). */
function declaredNames(pkg: Record<string, unknown>): string[] {
  const names: string[] = [];
  const collect = (v: unknown): void => {
    if (typeof v !== 'object' || v === null) return;
    for (const [k, x] of Object.entries(v)) {
      names.push(k);
      collect(x);
    }
  };
  for (const f of DEPENDENCY_FIELDS) collect(pkg[f]);
  for (const f of ['bundleDependencies', 'bundledDependencies']) if (Array.isArray(pkg[f])) names.push(...(pkg[f] as unknown[]).map(String));
  return names;
}

/** Offenders in an apps/web-shaped tree, excluding `own` (this folder). */
function settlementOffenders(webRoot: string, own: string): string[] {
  const pkg = JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  const declared = declaredNames(pkg).filter((n) => SETTLEMENT_REF.test(n)).map((n) => `package.json declares ${n}`);
  const used = walkAll(webRoot, own).flatMap((f) => {
    const refs = references(readFileSync(f, 'utf8')).filter((r) => SETTLEMENT_REF.test(r));
    return [...new Set(refs)].map((r) => `${relative(webRoot, f)} -> ${r}`);
  });
  return [...declared, ...used];
}

describe('W6S-07: no settlement package or RAILGUN SDK in apps/web', () => {
  it('W6S-07: apps/web/package.json declares no @ghostpay/settlement-* or @railgun-community/* package in any dependency field', () => {
    const pkg = JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8')) as Record<string, unknown>;
    const names = declaredNames(pkg);
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => SETTLEMENT_REF.test(n))).toEqual([]);
  });

  it('W6S-07: no apps/web code, test or config outside this folder imports or names them', () => {
    const scanned = walkAll(WEB, HERE);
    expect(scanned.length).toBeGreaterThan(300);
    for (const f of ['vite.config.ts', 'package.json', 'index.html', join('scripts', 'localBuildProfile.mjs'), join('src', 'main.tsx')]) expect(scanned).toContain(join(WEB, f));
    expect(scanned.some((f) => f.startsWith(HERE))).toBe(false);
    // The exclusion gate's own test names these paths as rejected fixtures. It may name them, never import them.
    const gateTest = join('scripts', 'localBuildProfile.test.mjs');
    expect(settlementOffenders(WEB, HERE).filter((o) => !o.startsWith(`${gateTest} -> /fixture/`))).toEqual([]);
    expect(specifiers(readFileSync(join(WEB, gateTest), 'utf8')).filter((s) => SETTLEMENT_REF.test(s))).toEqual([]);
  });

  it('W6S-07: the guard finds every kind of reference in a synthetic tree (detector self-test)', () => {
    const root = mkdtempSync(join(tmpdir(), 'w6s07-'));
    try {
      const own = join(root, 'src', 'features', 'future', 'railgun-settlement');
      mkdirSync(own, { recursive: true });
      mkdirSync(join(root, 'node_modules', '@ghostpay', 'settlement-railgun'), { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({
        dependencies: { react: '19.3.1', '@ghostpay/settlement-provider': '0.1.0' },
        devDependencies: { '@railgun-community/wallet': '10.0.0' },
        optionalDependencies: { '@ghostpay/settlement-railgun': '0.1.0' },
        overrides: { viem: { '@railgun-community/engine': '9.9.1' } },
        bundleDependencies: ['@ghostpay/settlement-extra'],
      }));
      writeFileSync(join(root, 'src', 'a.ts'), "import { x } from '@ghostpay/settlement-railgun';\nexport const y = x;\n");
      writeFileSync(join(root, 'src', 'b.test.ts'), "const m = await import('../../packages/settlement-railgun/dist/index.js');\n");
      writeFileSync(join(root, 'vite.config.ts'), "export default { optimizeDeps: { include: ['@railgun-community/wallet'] } };\n");
      writeFileSync(join(root, 'index.html'), '<script type="module" src="/packages/settlement-provider/src/index.ts"></script>\n');
      writeFileSync(join(own, 'ok.ts'), "import '@ghostpay/settlement-railgun';\n");
      writeFileSync(join(root, 'node_modules', '@ghostpay', 'settlement-railgun', 'index.js'), "export * from '@railgun-community/wallet';\n");
      writeFileSync(join(root, 'src', 'clean.ts'), "import { useState } from 'react';\n// The word settlement alone is fine.\nexport const s = 'settlement';\nexport { useState };\n");
      expect(settlementOffenders(root, own).sort()).toEqual([
        'index.html -> /packages/settlement-provider/src/index.ts',
        'package.json -> @ghostpay/settlement-extra',
        'package.json -> @ghostpay/settlement-provider',
        'package.json -> @ghostpay/settlement-railgun',
        'package.json -> @railgun-community/engine',
        'package.json -> @railgun-community/wallet',
        'package.json declares @ghostpay/settlement-extra',
        'package.json declares @ghostpay/settlement-provider',
        'package.json declares @ghostpay/settlement-railgun',
        'package.json declares @railgun-community/engine',
        'package.json declares @railgun-community/wallet',
        'src/a.ts -> @ghostpay/settlement-railgun',
        'src/b.test.ts -> ../../packages/settlement-railgun/dist/index.js',
        'vite.config.ts -> @railgun-community/wallet',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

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
