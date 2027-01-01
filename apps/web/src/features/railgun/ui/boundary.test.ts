import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Replaces the W6S-07 dormant gate. That gate said that no app code may name the settlement packages, which was right
 * while the UI was dormant. The opt-in RAILGUN view uses them, so this gate says who may, and keeps the rest closed:
 * only `features/railgun/**` may use `@ghostpay/settlement-*`, only listed files may load the view, always behind the
 * literal build flag, and nothing in apps/web may name the RAILGUN SDK or a prover.
 */
const UI = dirname(fileURLToPath(import.meta.url));
const FEATURE = join(UI, '..');
const SRC = join(FEATURE, '..', '..');
const WEB = join(SRC, '..');
const FLAG_TEST = "import.meta.env.VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN === '1'";

/** Files outside the feature that may load it. Each one does it with `import()` behind the literal flag. */
const LOADERS: Readonly<Record<string, readonly string[]>> = {
  'src/App.tsx': ['./features/railgun/RailgunView'],
};

/** Module specifiers from static imports, re-exports, dynamic import() and require(). */
function specifiers(source: string): string[] {
  const re = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  return [...source.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
}

/** Settlement packages, by name or by a path to their sources. */
const SETTLEMENT_REF = /^@ghostpay\/settlement-|(^|\/)packages\/settlement-|(^|[/'"])settlement-(provider|railgun)(\/|$)/;
/** The SDK, its prover and the runtime project. These belong to tools/, never to apps/web. */
const SDK_REF = /^@railgun-community\/|(^|\/)tools\/railgun-|^(snarkjs|ffjavascript|circomlibjs|wasmcurves)(\/|$)/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'test-results', 'playwright-report', '.vite']);
const CODE_OR_CONFIG = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|html)$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions'] as const;

function walkAll(dir: string, skip?: string): string[] {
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

/** Files (outside `skip`) with a reference that matches, as `path -> reference`. */
function referencesTo(re: RegExp, webRoot: string, skip?: string): string[] {
  return walkAll(webRoot, skip).flatMap((f) => {
    const refs = references(readFileSync(f, 'utf8')).filter((r) => re.test(r));
    return [...new Set(refs)].map((r) => `${relative(webRoot, f)} -> ${r}`);
  });
}

const manifest = (): Record<string, unknown> => JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8')) as Record<string, unknown>;
const isTestFile = (f: string): boolean => /\.test\.|\.testutil\./.test(f);

describe('RAILGUN boundary: packages', () => {
  it('apps/web declares exactly the two settlement packages, pinned, and no SDK or prover', () => {
    const names = declaredNames(manifest());
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => SETTLEMENT_REF.test(n)).sort()).toEqual(['@ghostpay/settlement-provider', '@ghostpay/settlement-railgun']);
    const deps = manifest().dependencies as Record<string, string>;
    expect([deps['@ghostpay/settlement-provider'], deps['@ghostpay/settlement-railgun']]).toEqual(['0.1.0', '0.1.0']);
    expect(names.filter((n) => SDK_REF.test(n) || /railgun|snarkjs|level-js|ffjavascript|circom/i.test(n))).toEqual(['@ghostpay/settlement-railgun']);
  });

  it('only features/railgun names the settlement packages', () => {
    const outside = walkAll(WEB, FEATURE);
    expect(outside.length).toBeGreaterThan(300);
    for (const f of ['vite.config.ts', 'package.json', 'index.html', join('scripts', 'localBuildProfile.mjs'), join('src', 'main.tsx')]) expect(outside).toContain(join(WEB, f));
    // The exclusion gate's own test names these paths as rejected fixtures. It may name them, never import them.
    const gateTest = join('scripts', 'localBuildProfile.test.mjs');
    const found = referencesTo(SETTLEMENT_REF, WEB, FEATURE)
      .filter((o) => !o.startsWith(`${gateTest} -> /fixture/`) && !o.startsWith('package.json -> @ghostpay/settlement-'));
    expect(found).toEqual([]);
    expect(specifiers(readFileSync(join(WEB, gateTest), 'utf8')).filter((s) => SETTLEMENT_REF.test(s))).toEqual([]);
  });

  it('no file of apps/web names the RAILGUN SDK, a prover or the runtime project, the feature included', () => {
    const own = relative(WEB, fileURLToPath(import.meta.url));
    const gateTest = join('scripts', 'localBuildProfile.test.mjs');
    expect(referencesTo(SDK_REF, WEB).filter((o) => !o.startsWith(`${own} -> `) && !o.startsWith(`${gateTest} -> /fixture/`))).toEqual([]);
  });

  it('the detector finds every kind of reference in a synthetic tree (self-test)', () => {
    const root = mkdtempSync(join(tmpdir(), 'rg-boundary-'));
    try {
      const own = join(root, 'src', 'features', 'railgun');
      mkdirSync(own, { recursive: true });
      mkdirSync(join(root, 'node_modules', '@ghostpay', 'settlement-railgun'), { recursive: true });
      const pkg = {
        dependencies: { react: '19.3.1', '@ghostpay/settlement-provider': '0.1.0' },
        devDependencies: { '@railgun-community/wallet': '10.0.0' },
        overrides: { viem: { '@railgun-community/engine': '9.9.1' } },
        bundleDependencies: ['@ghostpay/settlement-extra'],
      };
      writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
      writeFileSync(join(root, 'src', 'a.ts'), "import { x } from '@ghostpay/settlement-railgun';\nexport const y = x;\n");
      writeFileSync(join(root, 'src', 'b.test.ts'), "const m = await import('../../packages/settlement-railgun/dist/index.js');\n");
      writeFileSync(join(root, 'vite.config.ts'), "export default { optimizeDeps: { include: ['@railgun-community/wallet', 'snarkjs'] } };\n");
      writeFileSync(join(root, 'index.html'), '<script type="module" src="/packages/settlement-provider/src/index.ts"></script>\n');
      writeFileSync(join(own, 'inside.ts'), "import '@ghostpay/settlement-railgun';\nimport '../../../../tools/railgun-runtime/src/worker.mjs';\n");
      writeFileSync(join(root, 'node_modules', '@ghostpay', 'settlement-railgun', 'index.js'), "export * from '@railgun-community/wallet';\n");
      writeFileSync(join(root, 'src', 'clean.ts'), "import { useState } from 'react';\n// The word settlement alone is fine.\nexport const s = 'settlement';\nexport { useState };\n");
      expect(declaredNames(pkg).filter((n) => SETTLEMENT_REF.test(n) || SDK_REF.test(n)).sort()).toEqual([
        '@ghostpay/settlement-extra', '@ghostpay/settlement-provider', '@railgun-community/engine', '@railgun-community/wallet',
      ]);
      expect(referencesTo(SETTLEMENT_REF, root, own).sort()).toEqual([
        'index.html -> /packages/settlement-provider/src/index.ts',
        'package.json -> @ghostpay/settlement-extra',
        'package.json -> @ghostpay/settlement-provider',
        'src/a.ts -> @ghostpay/settlement-railgun',
        'src/b.test.ts -> ../../packages/settlement-railgun/dist/index.js',
      ]);
      expect(referencesTo(SDK_REF, root).sort()).toEqual([
        'package.json -> @railgun-community/engine',
        'package.json -> @railgun-community/wallet',
        'src/features/railgun/inside.ts -> ../../../../tools/railgun-runtime/src/worker.mjs',
        'vite.config.ts -> @railgun-community/wallet',
        'vite.config.ts -> snarkjs',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('RAILGUN boundary: who loads the view', () => {
  it('no other source of the app imports the feature, and each loader uses import() behind the literal flag', () => {
    const outside = walkAll(SRC, FEATURE).filter((f) => /\.(ts|tsx)$/.test(f) && !isTestFile(f));
    expect(outside.length).toBeGreaterThan(50);
    for (const f of ['App.tsx', 'AppLean.tsx', 'AppShell.tsx', 'main.tsx', 'state.tsx']) expect(outside).toContain(join(SRC, f));
    const offenders: string[] = [];
    for (const f of outside) {
      const text = readFileSync(f, 'utf8');
      const rel = relative(WEB, f).split('\\').join('/');
      if (/import\.meta\.glob\s*\(/.test(text) && /features\/(future|railgun)/.test(text)) offenders.push(`${rel} -> import.meta.glob`);
      for (const s of new Set(specifiers(text).filter((x) => /(^|\/)features\/railgun(\/|$)|(^|\/)railgun\//.test(x)))) {
        const dynamicOnly = !new RegExp(`from\\s*['"]${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(text);
        if (LOADERS[rel]?.includes(s) !== true || !dynamicOnly || !text.includes(FLAG_TEST)) offenders.push(`${rel} -> ${s}`);
      }
    }
    expect(offenders).toEqual([]);
    for (const html of ['index.html', 'help.html', 'privacy.html']) expect(readFileSync(join(WEB, html), 'utf8')).not.toMatch(/features\/railgun|railgun-runtime/);
  });
});

describe('RAILGUN boundary: the ui folder', () => {
  it('holds plain components: React, local files and the shared Notice, no network, storage, worker or package import', () => {
    const own = walkAll(UI).filter((f) => !isTestFile(f));
    expect(own.length).toBeGreaterThanOrEqual(7);
    const allowed = /^(react|\.\/[A-Za-z-]+(\.css)?|\.\.\/\.\.\/\.\.\/components\/Common)$/;
    expect(own.flatMap((f) => specifiers(readFileSync(f, 'utf8')).filter((s) => !allowed.test(s)).map((s) => `${relative(UI, f)} -> ${s}`))).toEqual([]);
    for (const f of own) expect(readFileSync(f, 'utf8'), f).not.toMatch(/\bfetch\s*\(|new\s+Worker|WebAssembly\.|indexedDB\.|localStorage\.|['"]snarkjs|@railgun-community|@ghostpay\//);
  });
});
