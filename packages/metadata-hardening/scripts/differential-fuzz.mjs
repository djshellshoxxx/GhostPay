#!/usr/bin/env node
/**
 * Seeded differential fuzz for @ghostpay/metadata-hardening. Committed evidence for the 2026-12-09 recovery
 * qualification (lane G); NOT run in CI (it takes about a minute and needs parse5).
 *
 * Usage: node scripts/differential-fuzz.mjs [--check anchors|address|all] [--seed N] [--cases N]
 *                                           [--alphabet st|tmpl|sel|small|soup] [--tokens N]
 *
 *   anchors  `findUnsafeAnchors` against parse5's tree (scripting off and on), including template content. Whenever the
 *            lint does NOT report UNMODELLED_CONTENT, every finding the tree implies must be among the lint's reasons;
 *            a missing one is a hit. Alphabets: `st` (select, template, style, title, xmp, col, a, input), `tmpl`
 *            (template, col and raw-text elements), `sel` (select-focused), `small` (a broad token list), `soup`
 *            (random tags with attributes).
 *   address  `assertNoUserAddressFilter` against a naive oracle: a topic is refused iff its 64-digit word contains an
 *            owned address, or a window of at least 32 digits of one that holds a non-zero digit. Low-entropy digit pools
 *            and owned addresses that share their middle digits are included.
 *
 * Deterministic: the same --seed, --cases, --alphabet and --tokens give the same inputs (mulberry32). The campaign
 * that found the lane G defects (64 targets, 455 600 cases per seed, 808 lines) is NOT in the repository.
 *
 * Needs `npm run build` first, and parse5 for `anchors` (hoisted by the workspace install; this package does not
 * declare it, so a missing parse5 is exit 2 and a skip is never a pass). No dependency is added to this package.
 * Exit code: 0 no hit, 1 at least one hit (the first ones are printed), 2 prerequisites missing.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = process.env.MH_DIST ?? join(dirname(fileURLToPath(import.meta.url)), '../dist/index.js'); // MH_DIST: another build, for example the pre-fix one
if (!existsSync(dist)) {
  console.error('SKIP: run `npm run build` in packages/metadata-hardening first');
  process.exit(2);
}
const { findUnsafeAnchors, assertNoUserAddressFilter } = await import(pathToFileURL(dist).href);

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const check = arg('check', 'all');
const seed = Number(arg('seed', '1'));
const cases = Number(arg('cases', '200000'));
const alphabetName = arg('alphabet', 'st');
const tokens = Number(arg('tokens', '16'));
if (!['anchors', 'address', 'all'].includes(check) || !Number.isSafeInteger(seed) || !Number.isSafeInteger(cases) || cases < 1 || !Number.isSafeInteger(tokens) || tokens < 1) {
  console.error('bad arguments (see the header of this file)');
  process.exit(2);
}

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(seed);
const pick = (list) => list[Math.floor(rnd() * list.length)];
const HITS_SHOWN = Number(process.env.HITS_SHOWN ?? 8);
let hits = 0;
const report = (kind, input, detail) => {
  hits++;
  if (hits <= HITS_SHOWN) console.log('HIT', kind, JSON.stringify(input), detail);
};

// ---------- anchors vs parse5 ----------
const ALPHABETS = {
  st: ['<select>', '</select>', '<template>', '</template>', '<style>', '</style>', '<title>', '</title>', '<xmp>', '</xmp>', '<a target=_blank>', '<option>', '<col>', '<input formtarget=o>', 'x'],
  tmpl: ['<template>', '<col>', '<style>', '</style>', '<script>', '</script>', '<xmp>', '</xmp>', '<input formtarget=o>', '<a target=_blank>', '<base target=_blank>', '</template>', '<table>', '<colgroup>', '<tr>', '<td>', '<select>', '</select>', '<option>', '<svg>', '<title>', '</title>', 'x'],
  sel: ['<select>', '</select>', '<option>', '<optgroup>', '<style>', '</style>', '<xmp>', '</xmp>', '<a target=_blank>', '<input formtarget=o>', '<table>', '<td>', '<tr>', '<caption>', '<template>', '</template>', '<col>', '<button>', '<datalist>', '<hr>', '<div>', '<svg>', '<textarea>', '</textarea>', '<script>', '</script>', '<title>', '</title>', '<iframe>', '</iframe>', '<selectedcontent>', 'x'],
  small: ['<select>', '</select>', '<option>', '<style>', '</style>', '<title>', '</title>', '<xmp>', '</xmp>', '<iframe>', '</iframe>', '<noembed>', '<noframes>', '<textarea>', '</textarea>', '<script>', '</script>', '<template>', '</template>', '<col>', '<colgroup>', '<table>', '<tr>', '<td>', '<caption>', '<noscript>', '</noscript>', '<a target=_blank>', '</a>', '<input formtarget=o>', '<base target=_blank>', '<svg>', '</svg>', '<math>', '<mi>', '<frameset>', '<body>', '<html>', '<head>', '<p>', '<div>', '<form target=x>', '<button formtarget=x>', '<keygen>', '<plaintext>', '<!--', '-->', '<img referrerpolicy=unsafe-url>', '<meta name=referrer content=always>', 'x'],
};
// No `frameset`: after it the tree builder ignores every raw-text start tag, so a `referrerpolicy` on a later
// <frameset> is a live attribute that the lint does not see, but frameset and frame elements do not use that attribute
// (a tag soup with it gave 30 such hits in 4M cases, on the donor code too). No other lint rule applies to them.
const SOUP_NAMES = ['html', 'head', 'body', 'table', 'caption', 'colgroup', 'col', 'tbody', 'tr', 'td', 'select', 'option', 'template', 'style', 'script', 'title', 'xmp', 'iframe', 'noscript', 'textarea', 'svg', 'math', 'form', 'button', 'input', 'a', 'a', 'a', 'area', 'base', 'meta', 'img', 'div', 'p'];
const SOUP_ATTRS = ['target=_blank', 'target="_blank"', 'rel=noopener', 'formtarget=o', 'referrerpolicy=unsafe-url', 'name=referrer content=origin', 'href=x', 'srcdoc=x', 'target=_self'];
function soup() {
  let s = '';
  for (let i = 1 + Math.floor(rnd() * tokens); i > 0; i--) {
    const r = rnd();
    if (r < 0.65) {
      s += `<${pick(SOUP_NAMES)}${Array.from({ length: Math.floor(rnd() * 3) }, () => ` ${pick(SOUP_ATTRS)}`).join('')}>`;
    } else if (r < 0.9) s += `</${pick(SOUP_NAMES.concat(['select', 'template']))}>`;
    else s += pick(['text', '<!-- <a target=_blank> -->', '<![CDATA[ x ]]>', '<?pi >', '&amp;']);
  }
  return s;
}
const sameContext = (t) => ['', '_self', '_top', '_parent'].includes(t.toLowerCase());
function treeFindings(root) {
  const out = new Set();
  const walk = (node) => {
    if (node.tagName) {
      const a = {};
      for (const { name, value } of node.attrs ?? []) if (!(name in a)) a[name] = value;
      const tag = node.tagName;
      if ('referrerpolicy' in a && a.referrerpolicy.toLowerCase() !== 'no-referrer') out.add('REFERRER_POLICY');
      if (tag === 'meta' && 'name' in a && a.content) {
        const policy = a.content.toLowerCase();
        if (a.name.toLowerCase() === 'referrer' && policy !== 'no-referrer' && policy !== 'never') out.add('REFERRER_POLICY');
      }
      if ((tag === 'button' || tag === 'input') && 'formtarget' in a && !sameContext(a.formtarget)) out.add('FORM_TARGET');
      if (tag === 'base' && 'target' in a && !sameContext(a.target)) out.add('BASE_TARGET');
      if ((tag === 'a' || tag === 'area' || tag === 'form') && 'target' in a && !sameContext(a.target)) {
        if (!('rel' in a)) out.add('MISSING_REL');
        else {
          const rel = a.rel.toLowerCase().split(/[ \t\n\f\r]+/);
          if (!rel.includes('noreferrer')) out.add('MISSING_NOREFERRER');
          else if (!rel.includes('noopener')) out.add('MISSING_NOOPENER');
        }
      }
    }
    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };
  walk(root);
  return out;
}
async function anchors() {
  let parse5;
  try {
    parse5 = await import('parse5');
  } catch {
    console.error('SKIP: parse5 is not installed (the workspace install hoists it); a skip is not a pass');
    process.exit(2);
  }
  const alphabet = ALPHABETS[alphabetName];
  if (alphabet === undefined && alphabetName !== 'soup') {
    console.error(`unknown alphabet ${alphabetName}`);
    process.exit(2);
  }
  let reported = 0;
  for (let i = 0; i < cases; i++) {
    let html = '';
    if (alphabetName === 'soup') html = soup();
    else for (let n = 2 + Math.floor(rnd() * (tokens - 1)); n > 0; n--) html += pick(alphabet);
    const reasons = new Set(findUnsafeAnchors(html).map((f) => f.reason));
    if (reasons.has('UNMODELLED_CONTENT')) {
      reported++;
      continue;
    }
    for (const scriptingEnabled of [false, true]) {
      const missing = [...treeFindings(parse5.parse(html, { scriptingEnabled }))].filter((r) => !reasons.has(r));
      if (missing.length > 0) report('anchors', html, `scripting=${scriptingEnabled} missing ${missing.join(',')} lint ${[...reasons].join(',') || '(none)'}`);
    }
  }
  console.log(`anchors: seed ${seed} alphabet ${alphabetName} cases ${cases} (UNMODELLED_CONTENT on ${reported}) hits ${hits}`);
}

// ---------- owned-address run vs a naive oracle ----------
function address() {
  const digits = '0123456789abcdef';
  const hex = (n, pool) => Array.from({ length: n }, () => pick(pool)).join('');
  const naive = (word, owned) =>
    owned.some((a) => {
      if (word.includes(a)) return true;
      for (let from = 0; from + 32 <= 40; from++) for (let len = 32; from + len <= 40; len++) {
        const run = a.slice(from, from + len);
        if (/[1-9a-f]/.test(run) && word.includes(run)) return true;
      }
      return false;
    });
  let refused = 0;
  for (let i = 0; i < cases; i++) {
    const pool = pick([digits, '0f', '0123']);
    const base = hex(40, pool);
    const owned = Array.from({ length: 1 + Math.floor(rnd() * 4) }, (_, j) => {
      let a = j > 0 && rnd() < 0.5 ? hex(8, pool) + base.slice(8, 32) + hex(8, pool) : hex(40, pool);
      if (rnd() < 0.15) a = '0'.repeat(Math.floor(rnd() * 36)) + a.slice(Math.floor(rnd() * 36));
      return a.slice(0, 40).padEnd(40, '0');
    });
    const source = pick(owned);
    const length = 20 + Math.floor(rnd() * 21);
    const from = Math.floor(rnd() * (41 - length));
    let run = source.slice(from, from + length);
    if (rnd() < 0.3) {
      const k = Math.floor(rnd() * run.length);
      run = run.slice(0, k) + pick(digits) + run.slice(k + 1);
    }
    const at = Math.floor(rnd() * (65 - run.length));
    const word = ((rnd() < 0.5 ? '0' : pick(pool)).repeat(at) + run).slice(0, 64).padEnd(64, rnd() < 0.5 ? '0' : 'f');
    const topic = rnd() < 0.2 ? `0x${word.replace(/^0+/, '')}` : `0x${word}`;
    const expected = naive(topic.slice(2).padStart(64, '0'), owned);
    let got = false;
    try {
      assertNoUserAddressFilter({ topics: [topic] }, owned.map((a) => `0x${a}`));
    } catch (e) {
      if (e?.code !== 'POLICY_REJECTED') throw e;
      got = true;
    }
    if (got) refused++;
    if (got !== expected) report('address', { topic, owned }, `expected ${expected ? 'refused' : 'allowed'}`);
  }
  console.log(`address: seed ${seed} cases ${cases} (refused ${refused}) hits ${hits}`);
}

if (check === 'anchors' || check === 'all') await anchors();
if (check === 'address' || check === 'all') address();
process.exit(hits === 0 ? 0 : 1);
