import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANNED_MODULES, scanNodeSource } from './node-scan.mjs';

const scan = (code) => scanNodeSource(code);

test('lists static, dynamic and require imports with their specifiers', () => {
  const r = scan(`import a from 'node:crypto'; import { b } from "@noble/curves/secp256k1.js"; export * from './x.js'; const c = await import('node:fs'); const d = require('node:path');`);
  assert.deepEqual(r.imports.map((i) => [i.specifier, i.kind]), [['node:crypto', 'static'], ['@noble/curves/secp256k1.js', 'static'], ['./x.js', 'static'], ['node:fs', 'dynamic'], ['node:path', 'require']]);
});

test('flags every network-capable or process-spawning module, with or without the node: prefix', () => {
  for (const name of BANNED_MODULES) {
    for (const specifier of [name, `node:${name}`]) {
      const r = scan(`import x from '${specifier}';`);
      assert.deepEqual(r.bannedImports, [specifier], specifier);
    }
  }
  assert.ok(BANNED_MODULES.includes('http') && BANNED_MODULES.includes('net') && BANNED_MODULES.includes('dns') && BANNED_MODULES.includes('child_process'));
});

test('flags a computed specifier because it cannot be checked statically', () => {
  assert.deepEqual(scan('const m = await import(name);').unresolvedImports.length, 1);
  assert.deepEqual(scan('const m = require(a + b);').unresolvedImports.length, 1);
});

test('flags network globals and environment or binding access only when used as such', () => {
  const r = scan(`await fetch('x'); new WebSocket('y'); const e = process.env.X; process.binding('tcp_wrap'); globalThis.fetch;`);
  assert.deepEqual([...new Set(r.networkIdentifiers)].sort(), ['WebSocket', 'fetch']);
  assert.equal(r.environmentAccess, 1);
  assert.equal(r.bindingAccess, 1);
  const quiet = scan(`const o = { fetch: 1 }; function WebSocket() {} const fetched = 2; // fetch\nconst s = 'fetch(x)';`);
  assert.deepEqual(quiet.networkIdentifiers, []);
});

test('a clean module with only crypto and file imports reports nothing banned', () => {
  const r = scan(`import { createDecipheriv } from 'node:crypto'; import { readSync } from 'node:fs'; export const f = () => createDecipheriv;`);
  assert.deepEqual([r.bannedImports, r.unresolvedImports, r.networkIdentifiers], [[], [], []]);
});
