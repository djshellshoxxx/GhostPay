import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The two RAILGUN ports stay apart (DESIGN section 13). `external-pools-railgun` hands keys through its caller; this
// package never does. Only constants and ABIs are shared, in one direction.

const PACKAGES = new URL('../../', import.meta.url);
const SHARED = ['SNARK_SCALAR_FIELD', 'erc20Abi', 'railgunAbi'];

/** Text without comments. Code that is only named in a comment is not used. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
/** Every module a file names: static, side-effect and dynamic imports, re-exports, `require`, and module mocks. */
const modules = (text: string): string[] => [...code(text).matchAll(/(?:(?<![.\w])(?:from|import|require)|\.(?:mock|doMock|importActual))\s*(?:<[^>]*>)?\s*\(?\s*(['"`])([^'"`\s]+)\1/g)].map((m) => m[2] as string);
/** Names a file takes from an external-pools package. `*` stands for anything but a named import of the public entry. */
function poolNames(text: string): string[] {
  const names: string[] = [];
  let named = 0;
  for (const m of code(text).matchAll(/\b(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])@ghostpay\/external-pools-railgun\2/g)) {
    named++;
    for (const n of (m[1] as string).split(',')) if (n.trim() !== '') names.push(n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0] as string);
  }
  return modules(text).filter((s) => s.includes('external-pools')).length === named ? names : [...names, '*'];
}
const DOM = /\b(?:MessagePort|MessageEvent|MessageChannel|BroadcastChannel|Worker|SharedWorker|Window|Document|EventTarget|Navigator|Storage|Element|HTML\w+|IDB\w+|CryptoKey|Transferable|StructuredSerializeOptions)\b/;

interface Source { readonly file: string; readonly text: string }
function sources(name: string): Source[] {
  return ['src/', 'scripts/'].flatMap((d) => {
    const dir = new URL(`${name}/${d}`, PACKAGES);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.[cm]?[jt]sx?$/.test(f)).map((f) => ({ file: `${name}/${d}${f}`, text: readFileSync(new URL(f, dir), 'utf8') }));
  });
}
const dependencies = (name: string): string[] => {
  const p = JSON.parse(readFileSync(new URL(`${name}/package.json`, PACKAGES), 'utf8')) as Record<string, Record<string, string> | undefined>;
  return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(p[k] ?? {}));
};
const here = sources('settlement-railgun').filter((s) => !s.file.endsWith('/boundary.test.ts'));
const pools = readdirSync(PACKAGES).filter((n) => n.startsWith('external-pools'));

describe('the two RAILGUN ports stay apart', () => {
  it('this package takes only two ABIs and the field size from external-pools-railgun', () => {
    expect(here.length).toBeGreaterThan(20);
    expect([...new Set(here.flatMap((s) => poolNames(s.text)))].sort()).toEqual(SHARED);
    expect(here.filter((s) => poolNames(s.text).some((n) => !SHARED.includes(n))).map((s) => s.file)).toEqual([]);
    expect(dependencies('settlement-railgun').filter((d) => d.includes('external-pools'))).toEqual(['@ghostpay/external-pools-railgun']);
  });
  it('external-pools packages import nothing from settlement packages', () => {
    expect(pools).toEqual(['external-pools', 'external-pools-privacypools', 'external-pools-railgun']);
    for (const p of pools) {
      const files = sources(p);
      expect(files.length).toBeGreaterThan(0);
      expect(files.filter((s) => modules(s.text).some((m) => m.includes('settlement-'))).map((s) => s.file)).toEqual([]);
      expect(dependencies(p).filter((d) => d.includes('settlement-'))).toEqual([]);
    }
  });
  it('the runtime client names no DOM type and no SDK package', () => {
    const runtime = here.filter((s) => s.file.includes('/src/runtime/') && !/\.(?:test|testutil)\.ts$/.test(s.file));
    expect(runtime.map((s) => s.file.split('/').at(-1)).sort()).toEqual(['client.ts', 'index.ts', 'json-rpc-reader.ts', 'protocol.ts', 'restore-port.ts']);
    expect(runtime.filter((s) => DOM.test(code(s.text))).map((s) => s.file)).toEqual([]);
    expect(runtime.flatMap((s) => modules(s.text)).filter((m) => !m.startsWith('.'))).toEqual([]);
  });
});

describe('detector self-test', () => {
  it('sees every way to import', () => {
    const seen = `import a from 'm1'; import 'm2'; import type { T } from "m3"; export * from 'm4'; export { x } from 'm5'; await import('m6'); require('m7'); vi.mock('m8'); await import(\`m9\`);
      import {
        b,
      } from 'm10'; vi.mock<object>('m11'); // import 'no1'
      /* import 'no2' */ const ops = ['wallet.import', 'wallet.load'];`;
    expect(modules(seen)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11']);
  });
  it('names what is taken from the pool package, and marks every other form', () => {
    const p = '@ghostpay/external-pools-railgun';
    expect(poolNames(`import { railgunAbi, type RailgunWalletPort as W } from '${p}';`)).toEqual(['railgunAbi', 'RailgunWalletPort']);
    expect(poolNames(`import type { RailgunWalletPort } from '${p}';`)).toEqual(['RailgunWalletPort']);
    expect(poolNames(`export { createRailgunPool } from '${p}';`)).toEqual(['createRailgunPool']);
    for (const t of [`import * as all from '${p}';`, `import def from '${p}';`, `export * from '${p}';`, `await import('${p}');`, `import { railgunAbi } from '${p}/src/abi.js';`, "import { x } from '../../external-pools-railgun/src/adapter.js';", "import { y } from '@ghostpay/external-pools';"]) {
      expect(poolNames(t)).toEqual(['*']);
    }
    expect(poolNames("import { address } from './util.js';")).toEqual([]);
  });
  it('sees DOM types in code and not in comments', () => {
    expect(DOM.test(code('const p: MessagePort = x;'))).toBe(true);
    expect(DOM.test(code('/** A browser `MessagePort` fits. */ const p = 1; // MessageEvent'))).toBe(false);
  });
});
