// Independence and production-isolation guards for the oracle (GP-FINANCIAL-ORACLE requirement B/I).
//
// The oracle (src/oracle/*.ts, non-test) must import only sibling oracle modules and use no floating point. Both properties are
// checked by scanning source text, so the scan must not be fooled in either direction:
//  - comments, string literals, template text and regex bodies are removed first (scrub), so documentation that mentions
//    `Math.floor` or `import('x')` cannot trigger a rule, and a forbidden form cannot hide behind one;
//  - every rule has a negative control below: a synthetic source fed to the same checker that must be flagged;
//  - the constructs the oracle legitimately uses (bigint literals, `Number.isSafeInteger` on the `decimals` parameter, integer
//    division, `+=`, regex literals, template text) have allowed controls, so the rules are not satisfied by flagging everything.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const root = resolve(here, '../../..');
const pkg = JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')) as Record<string, unknown>;
const oracleDir = resolve(here, 'oracle');
const oracleFiles = readdirSync(oracleDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
const readOracle = (f: string): string => readFileSync(join(oracleDir, f), 'utf8');

// ---- scrubber -----------------------------------------------------------------------------------------------------------

interface Scrubbed {
  /** Source with comments removed, each string literal replaced by a `'S<n>'` placeholder, template text and regex bodies dropped. */
  readonly code: string;
  /** Value of the n-th string literal (needed to read module specifiers). */
  readonly strings: readonly string[];
}

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** True when a `/` at this point starts a regex literal rather than a division (decided from the last emitted token). */
function regexMayStart(code: string): boolean {
  const t = code.trimEnd();
  if (t === '') return true;
  const word = /[\w$]+$/.exec(t);
  if (word !== null) return REGEX_AFTER_WORD.has(word[0]);
  return !/[)\]'"`]$/.test(t);
}

function scrub(src: string): Scrubbed {
  const strings: string[] = [];
  /** Brace depth at which each open `${` hands control back to template text. */
  const resume: number[] = [];
  let out = '';
  let depth = 0;
  let i = 0;
  // Consumes template text up to the closing backtick or the next `${`; the text itself is dropped.
  const templateText = (): void => {
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') {
        i += 2;
      } else if (c === '`') {
        out += '`';
        i += 1;
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        out += '${';
        resume.push(depth);
        depth += 1;
        i += 2;
        return;
      } else {
        i += 1;
      }
    }
  };
  while (i < src.length) {
    const c = src[i] ?? '';
    const next = src[i + 1] ?? '';
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      out += ' ';
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      let value = '';
      while (j < src.length && src[j] !== c && src[j] !== '\n') {
        if (src[j] === '\\') {
          value += src[j + 1] ?? '';
          j += 2;
        } else {
          value += src[j] ?? '';
          j += 1;
        }
      }
      out += `'S${String(strings.length)}'`;
      strings.push(value);
      i = j + 1;
    } else if (c === '`') {
      out += '`';
      i += 1;
      templateText();
    } else if (c === '/' && regexMayStart(out)) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== '\n' && (inClass || src[j] !== '/')) {
        if (src[j] === '\\') j += 1;
        else if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        j += 1;
      }
      j += 1;
      while (j < src.length && /[a-z]/.test(src[j] ?? '')) j += 1;
      out += '/R/';
      i = j;
    } else if (c === '}' && resume.length > 0 && resume[resume.length - 1] === depth - 1) {
      depth -= 1;
      resume.pop();
      out += '}';
      i += 1;
      templateText();
    } else {
      if (c === '{') depth += 1;
      if (c === '}') depth -= 1;
      out += c;
      i += 1;
    }
  }
  return { code: out, strings };
}

// ---- independence (imports) ----------------------------------------------------------------------------------------------

const SIBLING = /^\.\/[a-z]+\.js$/;

/** Module specifiers of every `... from '<spec>'` (import and re-export) and every side-effect `import '<spec>'`. */
function specifiersOf(src: string): string[] {
  const { code, strings } = scrub(src);
  return [...code.matchAll(/\b(?:from|import)\s*'S(\d+)'/g)].map((m) => strings[Number(m[1] ?? '')] ?? '?');
}

/** Every reason a source is not limited to static imports of sibling oracle modules; empty when it is. */
function importViolations(src: string): string[] {
  const { code } = scrub(src);
  const out = specifiersOf(src).filter((s) => !SIBLING.test(s)).map((s) => `non-sibling import ${s}`);
  if (/\bimport\s*\(/.test(code)) out.push('dynamic import(');
  if (/\bimport\s*\./.test(code)) out.push('import.meta');
  if (/\brequire\s*\(/.test(code)) out.push('require(');
  if (/\bcreateRequire\b/.test(code)) out.push('createRequire');
  // every remaining `import` keyword must start a static `import ... from '<spec>'` or a side-effect `import '<spec>'`
  for (const m of code.matchAll(/\bimport\b(?!\s*'S\d+')(?![^;()=]*?\bfrom\s*'S\d+')/g)) out.push(`unrecognized import form at ${String(m.index)}`);
  if (/^\s*\/\/\/\s*<reference\b/m.test(src)) out.push('triple-slash reference');
  return out;
}

// ---- no floating point -----------------------------------------------------------------------------------------------------

/** Rules over scrubbed code. Exact-integer oracle code needs none of these; each has a negative control below. */
const FLOAT_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ['parseFloat/parseInt', /\bparse(?:Float|Int)\b/],
  ['Number() coercion', /\bNumber\s*\(/],
  ['Number.<non-integer API>', /\bNumber\s*(?:\[|\.\s*(?!(?:isSafeInteger|isInteger|MAX_SAFE_INTEGER|MIN_SAFE_INTEGER)\b))/],
  ['Math', /\bMath\b/],
  ['toFixed/toPrecision/toExponential', /\bto(?:Fixed|Precision|Exponential)\b/],
  ['float typed array or DataView float accessor', /Float(?:16|32|64)/],
  ['Infinity/NaN', /\b(?:Infinity|NaN)\b/],
  ['decimal-point numeric literal', /(?<![\w$.])(?:\d[\d_]*\.\d*|\.\d[\d_]*)/],
  ['exponent numeric literal', /(?<![\w$.])\d[\d_]*[eE][+-]?\d/],
  // `number` followed (after an optional closing cast parenthesis) by `*`, `/` or `%`: arithmetic on a float-typed value
  ['number arithmetic', /\bnumber\b\s*\)?\s*[*/%]/],
  // a `+` in operand position (after an operator, opening bracket, separator, line start or keyword) that is not `++`/`+=`
  ['unary + coercion', /(?:^|[=(,:?!&|^~<>*%{}[;+-]|\b(?:return|typeof|case|in|of|void|throw|yield|await|delete|new|else|do)\b)\s*(?<!\+)\+(?![+=])/m],
];

function floatViolations(src: string): string[] {
  const { code } = scrub(src);
  const out: string[] = [];
  for (const [name, re] of FLOAT_RULES) {
    const m = re.exec(code);
    if (m !== null) out.push(`${name}: ${m[0].trim()}`);
  }
  return out;
}

// ---- tests -------------------------------------------------------------------------------------------------------------------

describe('oracle independence', () => {
  it('oracle modules import only sibling oracle modules (no production fee or amount code, no dynamic or side-effect imports)', () => {
    expect(oracleFiles.length).toBeGreaterThan(5);
    let siblings = 0;
    for (const f of oracleFiles) {
      expect(importViolations(readOracle(f)), f).toEqual([]);
      siblings += specifiersOf(readOracle(f)).length;
    }
    // positive control: the extractor really sees the oracle's imports (a scan that extracts nothing would pass vacuously)
    expect(specifiersOf(readOracle('ledger.ts'))).toEqual(['./router.js', './sweep.js']);
    expect(siblings).toBeGreaterThan(10);
  });

  it('oracle modules use no floating-point number APIs, float literals or numeric coercion', () => {
    for (const f of oracleFiles) expect(floatViolations(readOracle(f)), f).toEqual([]);
  });

  it('import guard negative controls: each forbidden import form is flagged', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["import { netForGross } from '@ghostpay/chain-adapters';", 'non-sibling import @ghostpay/chain-adapters'],
      ["import type { Fee } from '../../ux-fees/src/index.js';", 'non-sibling import ../../ux-fees/src/index.js'],
      ["import {\n  a,\n  b,\n} from \"@ghostpay/ux-fees\";", 'non-sibling import @ghostpay/ux-fees'],
      ["export * from '@ghostpay/ux-fees';", 'non-sibling import @ghostpay/ux-fees'],
      ["export { feeFor } from './fees/index.js';", 'non-sibling import ./fees/index.js'],
      ["import '@ghostpay/chain-adapters';", 'non-sibling import @ghostpay/chain-adapters'],
      ["const m = await import('@ghostpay/chain-adapters');", 'dynamic import('],
      ["const m = await import('./router.js');", 'dynamic import('],
      ["import('@ghostpay/ux-fees')\nimport { a } from './router.js'", 'dynamic import('],
      ['const m = await import(`@ghostpay/${name}`);', 'dynamic import('],
      ["const r = require('@ghostpay/ux-fees');", 'require('],
      ["import x = require('@ghostpay/ux-fees');", 'require('],
      ["import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);", 'createRequire'],
      ['const u = import.meta.url;', 'import.meta'],
      ['/// <reference types="@ghostpay/ux-fees" />\nexport const a = 1n;', 'triple-slash reference'],
    ];
    for (const [src, want] of cases) expect(importViolations(src), src).toContain(want);
    // the catch-all flags an `import` keyword that starts no recognised static form
    expect(importViolations("import x = require('y');").some((v) => v.startsWith('unrecognized import form'))).toBe(true);
    expect(importViolations("const m = await import('./router.js');").some((v) => v.startsWith('unrecognized import form'))).toBe(true);
  });

  it('float guard negative controls: each forbidden float form is flagged by its rule', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['const v = parseFloat(s);', 'parseFloat/parseInt'],
      ['const v = parseInt(s, 10);', 'parseFloat/parseInt'],
      ['const v = Number.parseInt(s);', 'parseFloat/parseInt'],
      ['const v = Number.parseFloat(s);', 'Number.<non-integer API>'],
      ['const v = Number(s) / 400;', 'Number() coercion'],
      ['const e = Number.EPSILON;', 'Number.<non-integer API>'],
      ["const p = Number['parseFloat'];", 'Number.<non-integer API>'],
      ['const v = Math.trunc(x);', 'Math'],
      ['const v = Math.floor(x);', 'Math'],
      ['const v = Math.max(a, b);', 'Math'],
      ['const s = x.toFixed(2);', 'toFixed/toPrecision/toExponential'],
      ['const s = x.toPrecision(3);', 'toFixed/toPrecision/toExponential'],
      ['const a = new Float64Array(4);', 'float typed array or DataView float accessor'],
      ['const a = new Float32Array(4);', 'float typed array or DataView float accessor'],
      ['const v = view.getFloat64(0);', 'float typed array or DataView float accessor'],
      ['const v = Infinity;', 'Infinity/NaN'],
      ['if (v !== v) return NaN;', 'Infinity/NaN'],
      ['const rate = 0.0025;', 'decimal-point numeric literal'],
      ['const v = 1.5;', 'decimal-point numeric literal'],
      ['const v = .5;', 'decimal-point numeric literal'],
      ['const v = cond ? .5 : 1;', 'decimal-point numeric literal'],
      ['const v = 1.;', 'decimal-point numeric literal'],
      ['const v = 1e3;', 'exponent numeric literal'],
      ['const v = 25E-4;', 'exponent numeric literal'],
      ['const v = 1_000e+2;', 'exponent numeric literal'],
      ['const v = (x as number) * 25;', 'number arithmetic'],
      ['const v = (x as number) / 400;', 'number arithmetic'],
      ['type T = number * 2;', 'number arithmetic'],
      ['const v = +s / 400;', 'unary + coercion'],
      ['return +s;', 'unary + coercion'],
      ['f(+s);', 'unary + coercion'],
      ['const v = a * +s;', 'unary + coercion'],
      ['const v = a + +s;', 'unary + coercion'],
      ['const v = c ? +s : 0;', 'unary + coercion'],
      ['const f = (s: string) => +s;', 'unary + coercion'],
      ['const v = [+s];', 'unary + coercion'],
      ['const t = `${+s}`;', 'unary + coercion'],
      ['+s;', 'unary + coercion'],
    ];
    for (const [src, rule] of cases) {
      expect(floatViolations(src).map((v) => v.slice(0, v.indexOf(':'))), src).toContain(rule);
    }
    // the rules are exercised by the controls above, one rule at a time
    for (const [name] of FLOAT_RULES) expect(cases.some(([, r]) => r === name), `rule ${name} has no negative control`).toBe(true);
  });

  it('allowed controls: integer and bigint code, comments, strings, template text and regex literals do not trigger', () => {
    const allowed = [
      "if (!Number.isSafeInteger(decimals) || decimals < 0) return { kind: 'unsupported', reason: 'x' };",
      'const big = 10n ** 18n + 1_000n + 0x1e3n + 400n; const g = gross * 25n / 10_000n;',
      'let i = 0; i += 1; i++; ++i; const s = a + b; const t = a +\n  b; const n = -x;',
      'const q = a / b; const r = (a + b) / 2n; const w = arr[0].kind; const m1 = m[1] ?? "";',
      'const GRAMMAR = /^(0|[1-9][0-9]*)(?:\\.([0-9]+))?$/; const t = s.replace(/0+$/, "");',
      'const text = `${whole.toString()}.${frac}`; const e = `${String(n)} 1.5 Math.floor import("x")`;',
      "// Math.floor(1.5), parseFloat(s), +s, 1e3, .5, import('x'), require('y'), Float64Array, NaN\nconst a = 1n;",
      "/* Number(s) * 0.0025, toFixed(2), import '@ghostpay/ux-fees' */ const b = 2n;",
      "const s = 'Number.parseInt(1.5) import(\"x\") Math.round +s'; const d = \"it's 2.5e3 Infinity\";",
      "import { a } from './router.js';\nimport type { B } from './spec.js';\nexport * from './sweep.js';",
    ];
    for (const src of allowed) {
      expect(floatViolations(src), src).toEqual([]);
      expect(importViolations(src), src).toEqual([]);
    }
    // the scrubber keeps code: the same forms outside comments and strings are flagged
    expect(floatViolations("const a = 1.5; // fine: '2.5'")).toEqual(['decimal-point numeric literal: 1.5']);
    expect(scrub("const a = 'x'; /* y */ const b = `t${c}u`; // z\nconst r = /[/]/g;").code).toBe("const a = 'S0';   const b = `${c}`; \nconst r = /R/;");
  });
});

describe('production isolation', () => {
  it('is private, has no build script and ships no files', () => {
    expect(pkg['private']).toBe(true);
    expect((pkg['scripts'] as Record<string, string>)['build']).toBeUndefined();
    expect(pkg['main'] ?? pkg['exports'] ?? pkg['files']).toBeUndefined();
    expect(pkg['dependencies']).toBeUndefined();
  });
  it('no other workspace depends on @ghostpay/financial-oracle', () => {
    const offenders: string[] = [];
    for (const group of ['packages', 'apps']) {
      for (const name of readdirSync(join(root, group))) {
        const p = join(root, group, name, 'package.json');
        if (!existsSync(p) || name === 'financial-oracle') continue;
        const m = JSON.parse(readFileSync(p, 'utf8')) as Record<string, Record<string, string> | undefined>;
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          if (m[k]?.['@ghostpay/financial-oracle'] !== undefined) offenders.push(`${group}/${name}:${k}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
