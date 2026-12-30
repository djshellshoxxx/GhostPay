// node --test scripts/tests/bidi-hygiene.test.mjs
// Raw bidirectional control characters are invisible in review and can make code read differently from how it runs
// ("Trojan Source", #226). Shipped source must write them as \uXXXX escapes.
// Not checked: tests, which use the raw characters as input, and docs/ with its audit samples.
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
const SKIPPED = [/\.(?:test|spec|matrix|testutil)\.[cm]?[jt]sx?$/, /^docs\//];
const checked = (path) => CHECKED.test(path) && !SKIPPED.some((s) => s.test(path));

function bidiHits(path, text) {
  if (!checked(path)) return [];
  const hits = [];
  text.split('\n').forEach((line, i) => {
    const m = BIDI.exec(line);
    if (m) hits.push(`${path}:${String(i + 1)} U+${m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  });
  return hits;
}

test('detector flags every bidi control in shipped source and skips the rest', () => {
  for (const cp of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c]) {
    assert.equal(bidiHits('x.ts', `a${String.fromCodePoint(cp)}b`).length, 1, cp.toString(16));
  }
  assert.deepEqual(bidiHits('x.ts', 'a\\u202eb and \u200b zero-width'), [], 'escapes and non-bidi characters pass');
  assert.deepEqual(bidiHits('apps/web/locales/ar.json', 'a\u200fb'), []);
  assert.deepEqual(bidiHits('docs/x.mjs', 'a\u202eb'), []);
  assert.deepEqual(bidiHits('apps/web/src/x.test.tsx', 'a\u202eb'), []);
  assert.equal(bidiHits('apps/web/src/x.tsx', 'a\u202eb').length, 1);
});

test('no shipped source file contains a raw bidi control character', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const hits = [];
  for (const f of files) {
    if (!checked(f)) continue;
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
