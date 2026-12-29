import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Structural "no clearnet" tripwire for the CLI (TOR-WP3).
 *
 * The CLI's only network path is `payment-context.ts`: it builds every RPC client, and over Tor it wraps the
 * `createTorTransport` factory that `node-io.ts` injects. This test walks the production sources of `packages/cli/src`
 * with the TypeScript AST and fails when any other file
 *   (a) imports a network or process module, or uses `fetch`, `XMLHttpRequest`, `WebSocket` or `EventSource`;
 *   (b) calls `createClient(`;
 *   (c) references `rpcTransport`, `fetchTransport`, `createTorTransportFactory` or `createResilientTorTransport`
 *       outside the files that own them;
 *   (d) defines an `--online` or Tor command (spreads `ONLINE_OPTS` or `TOR_OPTS`) without importing `payment-context.js`.
 *
 * It is a source-level tripwire, not proof of runtime isolation: a name built at runtime or a dependency's own network
 * use is not seen. A failure means a new egress path appeared and docs/privacy/network-egress-inventory.json and
 * docs/operators/tor-compatibility.md need review BEFORE any list below is edited. Rule (d) is nearly tautological
 * (spreading the option tables needs the import), so it documents the convention rather than guarding it; the negative
 * controls at the bottom keep the whole scanner from passing vacuously.
 */

/** Modules whose import is refused anywhere in CLI production code. */
const FORBIDDEN_MODULES: ReadonlySet<string> = new Set([
  'net', 'http', 'https', 'http2', 'tls', 'dns', 'dns/promises', 'dgram', 'child_process', 'undici', 'ws',
]);
/** Package roots refused with any subpath (`undici/types`, `ws/lib/...`). */
const FORBIDDEN_ROOTS: ReadonlySet<string> = new Set(['undici', 'ws']);

const NETWORK_IDENTIFIERS: ReadonlySet<string> = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource']);
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['window', 'globalThis', 'self', 'global']);

/**
 * Network identifiers a file may use, keyed by path relative to `packages/cli/src`. EMPTY on purpose: `node-io.ts`
 * wires `fetchTransport` and `createTorTransportFactory`, which are different identifiers (see OWNED_NAMES) and are
 * not the global `fetch`. Every entry added here needs a review comment naming who approved it and why.
 */
const NETWORK_IDENTIFIER_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {};

/** Identifiers that may appear only in the listed files (relative to `packages/cli/src`). */
const OWNED_NAMES: readonly { readonly rule: string; readonly names: ReadonlySet<string>; readonly files: ReadonlySet<string> }[] = [
  { rule: 'rpc-transport-ref', names: new Set(['rpcTransport']), files: new Set(['io.ts', 'node-io.ts', 'payment-context.ts']) },
  { rule: 'transport-wiring-ref', names: new Set(['fetchTransport', 'createTorTransportFactory']), files: new Set(['node-io.ts']) },
  { rule: 'resilient-transport-ref', names: new Set(['createResilientTorTransport']), files: new Set(['payment-context.ts']) },
];

/** Files allowed to build RPC clients. */
const CLIENT_FACTORY_FILES: ReadonlySet<string> = new Set(['payment-context.ts']);
const OPTION_TABLES: ReadonlySet<string> = new Set(['ONLINE_OPTS', 'TOR_OPTS']);
const CHOKE_POINT_IMPORT = /(?:^|\/)payment-context\.js$/;

interface Finding {
  readonly file: string;
  readonly rule: string;
  readonly detail: string;
}

/** What the scanner observed, so the real-tree run can prove it is not blind. */
interface Facts {
  readonly createClientCalls: number;
  readonly ownedNameRefs: Readonly<Record<string, number>>;
  readonly optionTableSpreads: number;
  readonly importsChokePoint: boolean;
}

function forbiddenModule(specifier: string): boolean {
  const bare = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  return FORBIDDEN_MODULES.has(bare) || FORBIDDEN_ROOTS.has(bare.split('/')[0] ?? '');
}

/** True for `window`, `(globalThis as T)`, `globalThis.window`, `self!`, ...: casts and parentheses are unwrapped. */
function isGlobalObject(e: ts.Expression): boolean {
  let x: ts.Expression = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
  if (ts.isIdentifier(x)) return GLOBAL_OBJECTS.has(x.text);
  if (ts.isPropertyAccessExpression(x) && GLOBAL_OBJECTS.has(x.name.text)) return isGlobalObject(x.expression);
  return false;
}

/**
 * True when `node` is only a name (a member after a dot, a property key, a declared name), not a use of a value.
 * Destructuring and shorthand properties (`const { fetch } = globalThis`, `{ fetch }`) read the value, so they count as uses.
 */
function isNameOnly(node: ts.Identifier): boolean {
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p)) return p.name === node;
  if (ts.isQualifiedName(p)) return p.right === node;
  if (
    ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p) ||
    ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isFunctionDeclaration(p)
  ) return p.name === node;
  return false;
}

function stringSpecifier(arg: ts.Expression | undefined): string | undefined {
  return arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

/**
 * Scans one production source file.
 *
 * @param file Path relative to `packages/cli/src`, with `/` separators (it selects the allowlists).
 * @param text Source text.
 * @param allowlist Network identifiers a file may use (the production table by default).
 */
function inspect(
  file: string,
  text: string,
  allowlist: Readonly<Record<string, readonly string[]>> = NETWORK_IDENTIFIER_ALLOWLIST,
): { readonly findings: Finding[]; readonly facts: Facts } {
  // Always parse as an ES module (the CLI is ESM): without an import or export, `await (x).fetch()` would parse as a
  // call of an identifier named `await` and hide the member access from the checks below.
  const sf = ts.createSourceFile(
    file,
    text,
    {
      languageVersion: ts.ScriptTarget.Latest,
      setExternalModuleIndicator: (f) => {
        (f as { externalModuleIndicator?: ts.Node }).externalModuleIndicator = f;
      },
    },
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings: Finding[] = [];
  const add = (rule: string, detail: string): void => void findings.push({ file, rule, detail });
  const allowedNetwork = new Set(allowlist[file] ?? []);
  let createClientCalls = 0;
  let optionTableSpreads = 0;
  let importsChokePoint = false;
  const ownedNameRefs: Record<string, number> = {};

  const checkModule = (specifier: string | undefined, via: string): void => {
    if (specifier === undefined) return;
    if (forbiddenModule(specifier)) add('forbidden-import', `${via} of ${specifier}`);
    if (CHOKE_POINT_IMPORT.test(specifier)) importsChokePoint = true;
  };

  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) checkModule(stringSpecifier(n.moduleSpecifier), 'import');
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined) checkModule(stringSpecifier(n.moduleSpecifier), 'export-from');
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      checkModule(stringSpecifier(n.moduleReference.expression), 'import-equals');
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamicImport) {
        const spec = stringSpecifier(n.arguments[0]);
        if (spec === undefined) add('dynamic-module-unverifiable', `${isRequire ? 'require' : 'import()'} with a non-literal specifier`);
        else checkModule(spec, isRequire ? 'require' : 'import()');
      }
      const calleeName = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      if (calleeName === 'createClient') {
        createClientCalls++;
        if (!CLIENT_FACTORY_FILES.has(file)) add('create-client', 'createClient( outside the Tor-aware choke point');
      }
    } else if (ts.isSpreadAssignment(n)) {
      const e = n.expression;
      const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined;
      if (name !== undefined && OPTION_TABLES.has(name)) optionTableSpreads++;
    } else if (ts.isElementAccessExpression(n)) {
      const key = stringSpecifier(n.argumentExpression);
      if (key !== undefined && NETWORK_IDENTIFIERS.has(key) && !allowedNetwork.has(key)) add('network-identifier', `[${JSON.stringify(key)}] access`);
    }

    if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
      checkModule(stringSpecifier(n.argument.literal), 'import-type');
      return;
    }
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return; // `typeof fetch` and other types are not uses
    if (ts.isIdentifier(n)) {
      const text = n.text;
      if (NETWORK_IDENTIFIERS.has(text) && !allowedNetwork.has(text)) {
        const p = n.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === n) {
          if (isGlobalObject(p.expression)) add('network-identifier', `global ${text}`);
        } else if (!isNameOnly(n) && !ts.isImportSpecifier(p) && !ts.isExportSpecifier(p)) add('network-identifier', `use of ${text}`);
      }
      for (const owned of OWNED_NAMES) {
        if (!owned.names.has(text)) continue;
        ownedNameRefs[text] = (ownedNameRefs[text] ?? 0) + 1;
        if (!owned.files.has(file)) add(owned.rule, `${text} referenced outside ${[...owned.files].join(', ')}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  if (optionTableSpreads > 0 && !importsChokePoint && !CLIENT_FACTORY_FILES.has(file)) {
    add('online-command-without-choke-point', 'spreads ONLINE_OPTS/TOR_OPTS without importing payment-context.js');
  }
  return { findings, facts: { createClientCalls, ownedNameRefs, optionTableSpreads, importsChokePoint } };
}

// ---------------------------------------------------------------------------------------------------------------
// Real tree
// ---------------------------------------------------------------------------------------------------------------
const CLI_SRC = fileURLToPath(new URL('.', import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

/** Production sources only: no tests and no test helpers (they legitimately build transports and fixtures). */
function productionSources(): { readonly file: string; readonly text: string }[] {
  return walk(CLI_SRC)
    .map((abs) => ({ file: relative(CLI_SRC, abs).split(sep).join('/'), abs }))
    .filter(({ file }) => /\.(ts|tsx)$/.test(file) && !/\.test\.|\.testutil\./.test(file))
    .map(({ file, abs }) => ({ file, text: readFileSync(abs, 'utf8') }));
}

describe('CLI network egress tripwire (TOR-WP3)', () => {
  const sources = productionSources();
  const scanned = new Map(sources.map(({ file, text }) => [file, inspect(file, text)]));

  it('traverses the real production tree (not vacuous)', () => {
    expect(sources.length).toBeGreaterThan(30);
    for (const must of ['payment-context.ts', 'node-io.ts', 'io.ts', 'run.ts', 'commands/chain.ts', 'commands/scan.ts', 'commands/payment.ts']) {
      expect(scanned.has(must), must).toBe(true);
    }
    expect(sources.some(({ file }) => /\.test\.|\.testutil\./.test(file))).toBe(false);
  });

  it('no production file imports a network or process module, or uses fetch/XMLHttpRequest/WebSocket/EventSource', () => {
    const hits = [...scanned.values()].flatMap((r) => r.findings).filter((f) => f.rule === 'forbidden-import' || f.rule === 'network-identifier' || f.rule === 'dynamic-module-unverifiable');
    expect(hits, 'a new egress primitive needs review of docs/privacy/network-egress-inventory.json first').toEqual([]);
  });

  it('createClient( is called only in payment-context.ts, which does call it', () => {
    expect([...scanned.values()].flatMap((r) => r.findings).filter((f) => f.rule === 'create-client')).toEqual([]);
    expect(scanned.get('payment-context.ts')?.facts.createClientCalls).toBeGreaterThanOrEqual(2);
  });

  it('transport handles are referenced only by the files that own them, which do reference them', () => {
    const hits = [...scanned.values()].flatMap((r) => r.findings).filter((f) => OWNED_NAMES.some((o) => o.rule === f.rule));
    expect(hits).toEqual([]);
    const refs = (file: string, name: string): number => scanned.get(file)?.facts.ownedNameRefs[name] ?? 0;
    expect(refs('io.ts', 'rpcTransport')).toBeGreaterThan(0);
    expect(refs('node-io.ts', 'rpcTransport')).toBeGreaterThan(0);
    expect(refs('payment-context.ts', 'rpcTransport')).toBeGreaterThan(0);
    expect(refs('node-io.ts', 'fetchTransport')).toBeGreaterThan(0);
    expect(refs('node-io.ts', 'createTorTransportFactory')).toBeGreaterThan(0);
    expect(refs('payment-context.ts', 'createResilientTorTransport')).toBeGreaterThan(0);
  });

  it('every command that spreads ONLINE_OPTS or TOR_OPTS lives in a file that imports payment-context.js', () => {
    expect([...scanned.values()].flatMap((r) => r.findings).filter((f) => f.rule === 'online-command-without-choke-point')).toEqual([]);
    const spreaders = [...scanned].filter(([, r]) => r.facts.optionTableSpreads > 0).map(([file]) => file);
    // Not a guard (see the header), but it proves the scanner sees the real command definitions.
    expect(spreaders).toEqual(expect.arrayContaining(['commands/chain.ts', 'commands/scan.ts', 'commands/payment.ts', 'commands/registry.ts', 'commands/receipt.ts', 'commands/reconcile.ts']));
  });

  it('the allowlist stays empty unless someone adds a reviewed entry', () => {
    expect(NETWORK_IDENTIFIER_ALLOWLIST).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Negative controls: planted source MUST be detected, benign source MUST NOT be, so the scanner cannot pass vacuously.
// ---------------------------------------------------------------------------------------------------------------
describe('CLI network egress tripwire negative controls', () => {
  const rules = (file: string, text: string): string[] => inspect(file, text).findings.map((f) => f.rule);

  it.each([
    ["import https from 'node:https';", 'forbidden-import'],
    ["import { request } from 'http';", 'forbidden-import'],
    ["import net from 'node:net';", 'forbidden-import'],
    ["import type { Socket } from 'node:net';", 'forbidden-import'],
    ["import * as tls from 'node:tls';", 'forbidden-import'],
    ["import http2 from 'node:http2';", 'forbidden-import'],
    ["import dns from 'node:dns';", 'forbidden-import'],
    ["import { lookup } from 'node:dns/promises';", 'forbidden-import'],
    ["import dgram from 'node:dgram';", 'forbidden-import'],
    ["import { spawn } from 'node:child_process';", 'forbidden-import'],
    ["import { fetch } from 'undici';", 'forbidden-import'],
    ["import { request } from 'undici/types';", 'forbidden-import'],
    ["import WebSocketClient from 'ws';", 'forbidden-import'],
    ["export * from 'node:tls';", 'forbidden-import'],
    ["export { get } from 'https';", 'forbidden-import'],
    ["const m = await import('node:dgram');", 'forbidden-import'],
    ["const m = require('node:child_process');", 'forbidden-import'],
    ["import legacy = require('ws');", 'forbidden-import'],
    ["type S = import('node:net').Socket;", 'forbidden-import'],
    ['const m = await import(name);', 'dynamic-module-unverifiable'],
    ['const m = require(`node:${x}`);', 'dynamic-module-unverifiable'],
  ])('planted module access is detected: %s', (code, rule) => {
    expect(rules('commands/planted.ts', code)).toContain(rule);
  });

  it.each([
    "await fetch('https://example.invalid/');",
    'const f = fetch;',
    'const f = { go: fetch };',
    'const { go } = { go: globalThis.fetch };',
    "await globalThis.fetch('https://example.invalid/');",
    "await (globalThis as typeof globalThis & { x: 1 }).fetch('https://example.invalid/');",
    "await window['fetch']('https://example.invalid/');",
    "await self.fetch('x');",
    "await global.fetch('x');",
    "const s = new WebSocket('wss://example.invalid/');",
    "const s = new globalThis.WebSocket('wss://example.invalid/');",
    "const s = new EventSource('https://example.invalid/');",
    'const x = new XMLHttpRequest();',
  ])('planted network primitive is detected: %s', (code) => {
    expect(rules('commands/planted.ts', code)).toContain('network-identifier');
  });

  it('the same primitives are detected inside a real production file', () => {
    const real = readFileSync(join(CLI_SRC, 'commands/chain.ts'), 'utf8');
    expect(inspect('commands/chain.ts', real).findings).toEqual([]);
    expect(rules('commands/chain.ts', `${real}\nawait fetch('https://example.invalid/');\n`)).toContain('network-identifier');
    expect(rules('commands/chain.ts', `import https from 'node:https';\n${real}`)).toContain('forbidden-import');
  });

  it('createClient( is flagged outside payment-context.ts and allowed inside it', () => {
    const code = 'const c = await createClient(chain, url, {});';
    expect(rules('commands/planted.ts', code)).toContain('create-client');
    expect(rules('run.ts', 'const c = await api.createClient(chain, url, {});')).toContain('create-client');
    expect(rules('payment-context.ts', code)).not.toContain('create-client');
    expect(inspect('payment-context.ts', code).facts.createClientCalls).toBe(1);
  });

  it.each([
    ['commands/planted.ts', 'const t = ctx.io.rpcTransport;', 'rpc-transport-ref'],
    ['reconcile-session.ts', 'const { rpcTransport } = io;', 'rpc-transport-ref'],
    ['commands/planted.ts', 'const t = fetchTransport;', 'transport-wiring-ref'],
    ['payment-context.ts', 'const f = createTorTransportFactory(cfg);', 'transport-wiring-ref'],
    ['io.ts', 'const f = createTorTransportFactory(cfg);', 'transport-wiring-ref'],
    ['commands/planted.ts', 'const t = createResilientTorTransport(f, "health");', 'resilient-transport-ref'],
    ['node-io.ts', 'const t = createResilientTorTransport(f, "health");', 'resilient-transport-ref'],
  ])('owned name outside its owners is detected: %s %s', (file, code, rule) => {
    expect(rules(file, code)).toContain(rule);
  });

  it.each([
    ['io.ts', 'readonly rpcTransport?: RpcTransport;'],
    ['node-io.ts', 'rpcTransport: fetchTransport, createTorTransport: (c) => createTorTransportFactory(c),'],
    ['payment-context.ts', 'const direct = ctx.io.rpcTransport; const t = createResilientTorTransport(f, p);'],
  ])('owned names inside their owners are accepted: %s', (file, code) => {
    expect(inspect(file, code).findings).toEqual([]);
  });

  it('a command spreading ONLINE_OPTS or TOR_OPTS without importing payment-context.js is flagged; with the import it is not', () => {
    const online = "export const c = { opts: { chain: 'value', ...ONLINE_OPTS } };";
    const tor = "export const c = { opts: { ...TOR_OPTS } };";
    expect(rules('commands/planted.ts', online)).toContain('online-command-without-choke-point');
    expect(rules('commands/planted.ts', tor)).toContain('online-command-without-choke-point');
    expect(rules('commands/planted.ts', `import { other } from '../payment-input.js';\n${online}`)).toContain('online-command-without-choke-point');
    expect(rules('commands/planted.ts', `import { ONLINE_OPTS } from '../payment-context.js';\n${online}`)).toEqual([]);
    expect(rules('commands/planted.ts', `import { TOR_OPTS } from '../payment-context.js';\n${tor}`)).toEqual([]);
    expect(inspect('commands/planted.ts', `import { ONLINE_OPTS } from '../payment-context.js';\n${online}`).facts.optionTableSpreads).toBe(1);
  });

  it('benign source is not flagged: comments, strings, types, property names, injected clients, local modules', () => {
    const benign = [
      "// fetch('https://example.invalid/') and import https from 'node:https'",
      "/* new WebSocket('wss://x') createClient( rpcTransport */",
      "const text = \"fetch(new WebSocket('x'))\";",
      'type F = typeof fetch;',
      'interface Service { fetch: typeof fetch; readonly WebSocket?: string }',
      'const o = { fetch: 1, WebSocket: 2, EventSource: 3 };',
      "const r = await registry.fetch('x');",
      'function f(fetch: number): void { void 0; }',
      "import { createHash } from 'node:crypto';",
      "import { readFile } from 'node:fs/promises';",
      "import { socketLike } from './ws.js';",
      "import { x } from './net-utils.js';",
      "const m = await import('@ghostpay/ux-vault');",
    ].join('\n');
    expect(inspect('commands/planted.ts', benign).findings).toEqual([]);
  });

  it('an allowlist entry is honored only for the named file and identifier', () => {
    const allow = { 'commands/approved.ts': ['fetch'] } as const;
    const planted = "await fetch('https://example.invalid/');";
    expect(inspect('commands/approved.ts', planted, allow).findings).toEqual([]);
    expect(rules('commands/other.ts', planted)).toContain('network-identifier');
    expect(inspect('commands/other.ts', planted, allow).findings.map((f) => f.rule)).toContain('network-identifier');
    expect(inspect('commands/approved.ts', "new WebSocket('wss://x');", allow).findings.map((f) => f.rule)).toContain('network-identifier');
  });
});
