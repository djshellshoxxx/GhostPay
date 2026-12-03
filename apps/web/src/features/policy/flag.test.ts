// Reads source files, so it needs no DOM; the checker is a TypeScript AST walk, not a regular expression.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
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

  it('reads the named flag from the build environment by default', () => {
    vi.stubEnv(POLICY_FLAG, '1');
    expect(isPolicyFeatureEnabled()).toBe(true);
    vi.stubEnv(POLICY_FLAG, '');
    expect(isPolicyFeatureEnabled()).toBe(false);
  });
});

function scriptKind(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * 1-based lines of every use of `import.meta.env` other than dotted named access (`import.meta.env.VITE_X`).
 * Vite 8 replaces only dotted named access one key at a time. Any other use inlines the whole build environment into
 * the bundle. That includes bracket access even with a string literal (`import.meta.env['VITE_X']`), a computed or
 * template key, a spread, an alias, or passing the object. Comments and string contents are never code, so they
 * cannot trip or hide the check; whitespace, newlines and `?.` between the parts are part of the same node.
 */
function wholeEnvUses(path: string, text: string): readonly number[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node)
      && ts.isMetaProperty(node.expression)
      && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
      && node.expression.name.text === 'meta'
      && node.name.text === 'env'
    ) {
      const parent = node.parent;
      const named = ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.questionDotToken === undefined;
      if (!named) lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

describe('whole build environment checker', () => {
  const flagged = [
    "const v = import.meta.env['VITE_X'];",
    'const v = import.meta.env[k];',
    'const v = import.meta.env[`VITE_X`];',
    'const e = { ...import.meta.env };',
    'const e = import.meta.env;',
    'f(import.meta.env);',
    'function g(env = import.meta.env) { return env; }',
    'const v = import.meta .env.VITE_X; const w = import.meta .env;',
    'const e = import.meta\n  .env;',
    'const e = import.meta?.env;',
    'const v = import.meta.env?.VITE_X;',
    "const s = 'a//b'; const e = import.meta.env;",
    'const e = /* note */ import.meta.env;',
  ];
  const allowed = [
    'const v = import.meta.env.VITE_X;',
    'const m = import.meta.env.MODE;',
    'const v = import.meta\n  .env\n  .VITE_X;',
    '// import.meta.env is documented here\nconst a = 1;',
    "const s = 'import.meta.env';",
    'const note = `import.meta.env[x]`;',
  ];

  it.each(flagged)('flags every use other than dotted named access: %s', (source) => {
    expect(wholeEnvUses('fixture.ts', source).length).toBeGreaterThan(0);
  });

  it.each(allowed)('allows dotted named access and text that is not code: %s', (source) => {
    expect(wholeEnvUses('fixture.ts', source)).toEqual([]);
  });

  it('reads TSX and JavaScript sources too', () => {
    expect(wholeEnvUses('fixture.tsx', 'const C = () => <p>{String(import.meta.env.MODE)}</p>; const e = import.meta.env;')).toEqual([1]);
    expect(wholeEnvUses('fixture.js', 'export const e = import.meta.env;')).toEqual([1]);
  });
});

const webRoot = resolve(__dirname, '..', '..', '..');
const SCANNED = [
  join(webRoot, 'src'),
  // Workspace packages that vite.config.ts aliases into the bundle from source.
  resolve(webRoot, '..', '..', 'packages', 'ux-vault', 'src'),
  resolve(webRoot, '..', '..', 'packages', 'invoice-schema', 'src'),
  resolve(webRoot, '..', '..', 'packages', 'qr-exchange', 'src'),
];

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (/\.(ts|tsx|js|jsx|mts|cts)$/.test(entry) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry)) yield path;
  }
}

describe('application source', () => {
  it('never passes, spreads, aliases or defaults the whole build environment', () => {
    const offenders = SCANNED.flatMap((root) => [...sources(root)].flatMap((path) =>
      wholeEnvUses(path, readFileSync(path, 'utf8')).map((line) => `${relative(webRoot, path)}:${String(line)}`)));
    expect(offenders).toEqual([]);
  });
});
