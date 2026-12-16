import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * What the app relies on from the browser runtime, pinned so a change cannot quietly add a dependency that Tor Browser
 * (or any browser with strict settings) may refuse. These are source and policy checks in Node. They are not Tor Browser
 * evidence: they show what GhostPay asks of the browser, not how Tor Browser answers.
 *
 *  - No WebAssembly: Safer and Safest limit some script features, and the page policy has no `wasm-unsafe-eval`.
 *  - Only same-origin worker files: the policy is `worker-src 'self'`, so a `blob:` worker would be refused.
 *  - The page policy allows no eval and no inline script.
 */
const SRC = fileURLToPath(new URL('.', import.meta.url));
const WEB_ROOT = join(SRC, '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sources = walk(SRC)
  .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.|\.testutil\.|(^|[\\/])test[\\/]/.test(file))
  .map((file) => ({ file: relative(SRC, file).split(sep).join('/'), sf: ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS) }));

/** Identifiers read anywhere in the file (not comments or string text). */
function identifiers(sf: ts.SourceFile): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function workerConstructions(sf: ts.SourceFile): ts.NewExpression[] {
  const out: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && /^(?:Shared)?Worker$/.test(node.expression.text)) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function policy(text: string): Map<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  for (const part of text.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name !== undefined && name !== '') map.set(name, values);
  }
  return map;
}

describe('runtime assumptions (source and policy; not Tor Browser evidence)', () => {
  it('scans a realistic number of production files (guards against a path mistake making these checks vacuous)', () => {
    expect(sources.length).toBeGreaterThan(200);
  });

  it('no production code uses WebAssembly outside the capability probe', () => {
    const users = sources
      .filter(({ file }) => !file.startsWith('lib/browserCapabilities/'))
      .filter(({ sf }) => identifiers(sf).some((id) => id.text === 'WebAssembly'))
      .map(({ file }) => file);
    expect(users).toEqual([]);
  });

  it('every Worker is built from a bundled same-origin file URL, never from a blob or data URL', () => {
    const constructions = sources.flatMap(({ file, sf }) => workerConstructions(sf).map((node) => ({ file, node, sf })));
    // The scanner worker and the Bitcoin scan worker. A new worker must be reviewed against worker-src 'self'.
    expect(constructions.map(({ file }) => file).sort()).toEqual(['features/btc/scanWorkerClient.ts', 'lib/workerFactory.ts']);
    for (const { node, sf } of constructions) {
      const source = node.arguments?.[0];
      expect(source).toBeDefined();
      const text = source!.getText(sf);
      expect(text).toMatch(/^new URL\('\.\/[\w.-]+\.ts', import\.meta\.url\)$/);
      expect(text).not.toMatch(/blob:|data:|createObjectURL/);
    }
  });

  it.each([
    ['index.html', (): string => /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(readFileSync(join(WEB_ROOT, 'index.html'), 'utf8'))?.[1] ?? ''],
    ['public/_headers', (): string => /Content-Security-Policy:\s*(.+)/.exec(readFileSync(join(WEB_ROOT, 'public', '_headers'), 'utf8'))?.[1] ?? ''],
  ])('%s: scripts and workers are same-origin only, with no eval, inline script or WebAssembly compile', (_name, load) => {
    const csp = policy(load());
    expect(csp.get('script-src')).toEqual(["'self'"]);
    expect(csp.get('worker-src')).toEqual(["'self'"]);
    for (const [directive, values] of csp) {
      expect(values, directive).not.toContain("'unsafe-eval'");
      expect(values, directive).not.toContain("'wasm-unsafe-eval'");
      if (directive === 'script-src' || directive === 'worker-src' || directive === 'default-src') {
        expect(values, directive).not.toContain("'unsafe-inline'");
        expect(values, directive).not.toContain('blob:');
        expect(values, directive).not.toContain('data:');
      }
    }
  });
});
