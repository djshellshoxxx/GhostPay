import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const inventory = JSON.parse(readFileSync(resolve(root, 'docs/privacy/network-egress-inventory.json'), 'utf8'));
const sources = new Set(inventory.surfaces.flatMap((surface) => surface.sourcePaths));
const NETWORK_NAMES = new Set(['fetch', 'fetchFn', 'fetchImpl', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'importScripts']);

// This is a source-inventory maintenance check, not proof of runtime isolation. Runtime-computed names,
// extension traffic and arbitrary third-party package behavior need the separate browser/review evidence.
function referencesNetwork(text) {
  const source = ts.createSourceFile('inventory-probe.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let found = false;
  const visit = (node) => {
    if (found || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && NETWORK_NAMES.has(node.text)) {
      const p = node.parent;
      const declaration = (ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertySignature(p) ||
        ts.isMethodSignature(p) || ts.isPropertyDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name === node;
      const propertyKey = ts.isPropertyAssignment(p) && p.name === node;
      if (!declaration && !propertyKey) found = true;
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && NETWORK_NAMES.has(node.argumentExpression.text)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function productionFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'test' ? [] : productionFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.|\.testutil\./.test(entry.name) ? [path] : [];
  });
}

test('network inventory has unique complete records and references existing sources and tests', () => {
  assert.equal(inventory.schemaVersion, 1);
  assert.match(inventory.source.baseCommit, /^[0-9a-f]{40}$/);
  assert.ok(inventory.surfaces.length >= 30, 'expected the full browser surface inventory');
  assert.equal(new Set(inventory.surfaces.map((surface) => surface.id)).size, inventory.surfaces.length);
  for (const surface of inventory.surfaces) {
    assert.match(surface.id, /^[a-z][a-z0-9-]+$/);
    for (const key of ['trigger', 'destination', 'transport', 'authorization', 'privatePath', 'failureBehavior', 'ownership', 'status']) {
      assert.equal(typeof surface[key], 'string', `${surface.id}: ${key}`);
      assert.ok(surface[key].length > 0, `${surface.id}: empty ${key}`);
    }
    assert.equal(typeof surface.automatic, 'boolean', `${surface.id}: automatic`);
    for (const key of ['flows', 'sourcePaths', 'symbols', 'sensitiveData', 'profile']) assert.ok(Array.isArray(surface[key]), `${surface.id}: ${key}`);
    assert.ok(surface.sourcePaths.length > 0, `${surface.id}: no sources`);
    for (const path of [...surface.sourcePaths, ...(surface.testPaths ?? [])]) {
      assert.ok(!path.startsWith('/') && !path.split('/').includes('..'), `${surface.id}: path must be repository-relative`);
      assert.ok(existsSync(resolve(root, path)), `${surface.id}: missing ${path}`);
    }
    assert.ok(surface.profile.length > 0 && surface.profile.every((profile) => ['full', 'lean'].includes(profile)));
  }
});

test('every explicit production web network reference is represented in the inventory', () => {
  const files = productionFiles(resolve(root, 'apps/web/src'));
  assert.ok(files.length > 50, 'source traversal must not be empty');
  const missing = files.filter((path) => referencesNetwork(readFileSync(path, 'utf8')))
    .map((path) => relative(root, path).replaceAll('\\', '/')).filter((path) => !sources.has(path));
  assert.deepEqual(missing, [], 'review and inventory a new network dispatcher before allowing it');
});

test('shipped SDK and transport boundaries are represented, with library-only adapters distinguished', () => {
  for (const path of [
    'packages/net-transport/src/fetchTransport.ts', 'packages/chain-adapters/src/rpc.ts',
    'packages/solana-stealth/src/rpc.ts', 'packages/tron-adapter/src/rpc.ts',
    'packages/btc-silent-payments/src/scan/grpcWebUnary.ts', 'apps/web/src/features/btc/esplora.ts',
  ]) assert.ok(sources.has(path), `missing transport: ${path}`);
  assert.ok(inventory.nonShippedAdapters.some((item) => item.path === 'packages/net-transport/src/fetchAdapter.ts'));
  assert.ok(inventory.policyScopeStatement.includes('does not implement universal private-path enforcement'));
});

test('the recovery inventory distinguishes payment-address checks from local seller-key backup', () => {
  const recovery = inventory.surfaces.find((surface) =>
    surface.sourcePaths.includes('apps/web/src/lib/paymentKeyExport.ts') &&
    surface.symbols.includes('exportPaymentArchive'));
  assert.ok(recovery, 'missing payment recovery-export RPC disclosure');
  assert.equal(recovery.automatic, false);
  assert.equal(recovery.transport, 'json-rpc-http');
  assert.ok(recovery.symbols.includes('exportEncryptedPayment'));
  assert.ok(recovery.symbols.includes('exportRawPrivateKey'));
  assert.match(recovery.destination, /eth_getCode/);
  assert.match(recovery.destination, /latest/);
});

test('inventory detector recognizes calls and aliases without flagging type declarations or comments', () => {
  for (const text of ['fetch("/")', 'const send = globalThis.fetch', 'service.fetchFn("/")', 'new WebSocket("wss://invalid")', 'self["fetch"]("/")']) {
    assert.equal(referencesNetwork(text), true, text);
  }
  for (const text of ['type F = typeof fetch;', 'interface Service { fetchFn: typeof fetch; }', '// fetch("/")', 'const text = "fetch";']) {
    assert.equal(referencesNetwork(text), false, text);
  }
});

// Package code reached from apps/web: an identifier that names a network API counts only when it is the API itself
// (a bare name, or a property of globalThis/window/self). `inner.fetch(...)` on an injected source object delegates and
// is not a dispatch; the app-side caller that supplies the transport is covered by the apps/web test above.
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self']);
function dispatchesDirectly(text) {
  const source = ts.createSourceFile('package-probe.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  const visit = (node) => {
    if (found || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && NETWORK_NAMES.has(node.text)) {
      const p = node.parent;
      const declaration = (ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) ||
        ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name === node;
      const propertyKey = ts.isPropertyAssignment(p) && p.name === node;
      const member = ts.isPropertyAccessExpression(p) && p.name === node;
      const globalMember = member && ts.isIdentifier(p.expression) && GLOBAL_OBJECTS.has(p.expression.text);
      if (!declaration && !propertyKey && (!member || globalMember)) found = true;
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && NETWORK_NAMES.has(node.argumentExpression.text)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Resolves `@ghostpay/<name>[/<subpath>]` through the package's export map to its TypeScript source. */
function workspaceSource(specifier) {
  const match = /^@ghostpay\/([^/]+)(\/.+)?$/.exec(specifier);
  if (!match) return undefined;
  const manifest = resolve(root, 'packages', match[1], 'package.json');
  if (!existsSync(manifest)) return undefined;
  const target = JSON.parse(readFileSync(manifest, 'utf8')).exports?.[`.${match[2] ?? ''}`];
  const entry = typeof target === 'string' ? target : target?.default ?? target?.import;
  if (typeof entry !== 'string') return undefined;
  const path = resolve(dirname(manifest), entry.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'));
  return existsSync(path) ? path : undefined;
}

function relativeSource(from, specifier) {
  const base = resolve(dirname(from), specifier);
  return [base, base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), `${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts')]
    .find((path) => /\.tsx?$/.test(path) && existsSync(path));
}

/** Production package files statically reachable (value imports, re-exports, dynamic imports) from apps/web/src. */
function reachablePackageFiles() {
  const seen = new Set();
  const queue = productionFiles(resolve(root, 'apps/web/src'));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const follow = (specifier) => {
      const next = specifier.startsWith('.') ? relativeSource(file, specifier) : workspaceSource(specifier);
      if (next !== undefined && !/\.test\.|\.testutil\./.test(next)) queue.push(next);
    };
    const visit = (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly && node.importClause?.isTypeOnly !== true) follow(node.moduleSpecifier.text);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined &&
        ts.isStringLiteralLike(node.arguments[0])) follow(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...seen].map((path) => relative(root, path).replaceAll('\\', '/')).filter((path) => path.startsWith('packages/'));
}

test('every package file the web app reaches that dispatches network requests itself is inventoried', () => {
  const reached = reachablePackageFiles();
  assert.ok(reached.length > 50, 'workspace import resolution must not be empty');
  assert.ok(reached.includes('packages/chain-adapters/src/rpc.ts'), 'the EVM RPC transport must be reached');
  const missing = reached.filter((path) => dispatchesDirectly(readFileSync(resolve(root, path), 'utf8')) && !sources.has(path));
  assert.deepEqual(missing.sort(), [], 'inventory a package network dispatcher the web app can load before allowing it');
});

test('package dispatch detector separates direct dispatch from delegation to an injected source', () => {
  for (const text of ['await fetch(url)', 'const f = opts.fetch ?? globalThis.fetch', 'window.fetch(url)', 'new EventSource(u)', 'self["fetch"](u)']) {
    assert.equal(dispatchesDirectly(text), true, text);
  }
  for (const text of ['return o.inner.fetch(req, signal)', 'class S { async fetch(req) { return 1; } }', 'type T = typeof fetch;', '// fetch(url)']) {
    assert.equal(dispatchesDirectly(text), false, text);
  }
});

test('each named code symbol of a surface still exists in that surface\'s sources', () => {
  // Descriptive symbols (with spaces, such as "HTML resource loader") name a mechanism, not code.
  const stale = [];
  for (const surface of inventory.surfaces) {
    const text = surface.sourcePaths.map((path) => readFileSync(resolve(root, path), 'utf8')).join('\n');
    for (const symbol of surface.symbols.filter((name) => !/\s/.test(name))) {
      const name = symbol.split('.').pop();
      if (!new RegExp(`\\b${name}\\b`).test(text)) stale.push(`${surface.id}: ${symbol}`);
    }
  }
  assert.deepEqual(stale, [], 'rename or remove inventory symbols that no longer exist');
});

test('recorded audits name an exact base commit and an existing record', () => {
  for (const audit of inventory.source.audits ?? []) {
    assert.match(audit.baseCommit, /^[0-9a-f]{40}$/);
    assert.match(audit.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(existsSync(resolve(root, audit.record)), `missing audit record ${audit.record}`);
  }
});
