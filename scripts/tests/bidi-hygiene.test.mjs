// node --test scripts/tests/bidi-hygiene.test.mjs
// Raw bidirectional-control characters in source are a Trojan Source vector and invisible in review (#226). Write them as
// \uXXXX escapes. Locale JSON and docs are the explicit allowlist: they carry real RTL text and spec quotations.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// U+202A-202E, U+2066-2069, U+200E, U+200F, U+061C
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/u;
const CHECKED = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/;
// Explicit allowlist: locale catalogs (real RTL strings) and documentation. Never source files.
const ALLOWED = [/^apps\/web\/locales\/[^/]+\.json$/, /\.md$/];

function bidiHits(path, text) {
  if (!CHECKED.test(path) || ALLOWED.some((a) => a.test(path))) return [];
  const hits = [];
  text.split('\n').forEach((line, i) => {
    const m = BIDI.exec(line);
    if (m) hits.push(`${path}:${String(i + 1)} U+${m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  });
  return hits;
}

test('detector flags every bidi control in a source file and ignores the allowlist', () => {
  for (const cp of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c]) {
    assert.equal(bidiHits('x.ts', `a${String.fromCodePoint(cp)}b`).length, 1, cp.toString(16));
  }
  assert.deepEqual(bidiHits('x.ts', 'a\\u202eb and ​ zero-width'), [], 'escapes and non-bidi characters pass');
  assert.deepEqual(bidiHits('apps/web/locales/ar.json', 'a\u200fb'), []);
  assert.deepEqual(bidiHits('docs/x.md', 'a\u202eb'), []);
  assert.equal(bidiHits('apps/web/src/x.tsx', 'a\u202eb').length, 1);
});

test('no tracked source file contains a raw bidi control character', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const hits = [];
  for (const f of files) {
    if (!CHECKED.test(f) || ALLOWED.some((a) => a.test(f))) continue;
    let text;
    try {
      text = readFileSync(resolve(root, f), 'utf8');
    } catch {
      continue; // deleted in the working tree
    }
    hits.push(...bidiHits(f, text));
  }
  assert.deepEqual(hits, [], 'use \\uXXXX escapes instead of raw bidi characters');
});
