#!/usr/bin/env node
/**
 * Real-browser smoke test for @ghostpay/metadata-hardening (CI job `metadata-hardening-smoke`, also runnable by hand).
 *
 * Usage: node scripts/browser-smoke.mjs [--browser chromium|firefox|webkit]   (default chromium)
 *
 * Bundles `dist/index.js` for the browser, loads it in the chosen headless engine and checks that
 *   A. deterministic results are byte-identical to Node's,
 *   B. `findUnsafeAnchors` agrees with the engine's own HTML parser (DOMParser) on every rule it applies (`<a>`, `<area>`
 *      and `<form>` targets, `<base target>`, `formtarget`, `referrerpolicy`, `<meta name="referrer">`); where the input
 *      ends inside a comment, raw text or
 *      after `<plaintext>`, the lint must also end with `UNMODELLED_CONTENT` (it did not read on); the oracle descends into
 *      `template.content`, and where engines and older parsers disagree (raw-text start tags inside `<select>`, or after
 *      `<col>` in a `<template>`) the lint must contain every finding of the engine and report `UNMODELLED_CONTENT`,
 *   C. `verifySri` is never MORE permissive than the engine's Subresource Integrity enforcement: whenever it
 *      returns true, the engine loads the matching file AND blocks a tampered one (the value really pins the file),
 *   D. a `buildCsp` string is accepted by the engine without parse warnings and enforced,
 *   E. none of this makes a network request.
 * The checks and their strictness are identical for every engine. Only engine mechanics differ: how the engine
 * words CSP console diagnostics, and whether `blockedURI` is a URL or an origin (host names are compared, never
 * prefixes). Where an engine really differs (for example stricter or looser SRI than ours), the difference is
 * printed under `notes`; a case where we accept and the engine blocks is always a failure.
 *
 * Needs: `npm run build` first; `vite` and Playwright with the engine installed (CI runs
 * `playwright install --with-deps <engine>`). No dependency is added to this package.
 * Optional: MH_SMOKE_EXECUTABLE_PATH points at a browser binary to use instead of Playwright's managed one
 * (local runs only; unset in CI).
 * Exit code: 0 pass, 1 failure, 2 prerequisites missing (a skip is NOT a pass; CI treats 2 as failure).
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const distEntry = join(pkgDir, 'dist/index.js');
const ORIGIN = 'https://app.test';

if (!existsSync(distEntry)) {
  console.error('SKIP: run `npm run build` in packages/metadata-hardening first');
  process.exit(2);
}
const argv = process.argv.slice(2);
const bi = argv.indexOf('--browser');
const engine = bi === -1 ? 'chromium' : argv[bi + 1];
if (!['chromium', 'firefox', 'webkit'].includes(engine) || argv.length !== (bi === -1 ? 0 : 2)) {
  console.error('usage: browser-smoke.mjs [--browser chromium|firefox|webkit]');
  process.exit(2);
}
let browserType;
let build;
try {
  browserType = require('playwright')[engine];
  ({ build } = await import(pathToFileURL(require.resolve('vite', { paths: [pkgDir] })).href));
} catch (e) {
  console.error(`SKIP: playwright and vite must be resolvable (${e instanceof Error ? e.message.split('\n')[0] : e})`);
  process.exit(2);
}

const mh = await import(pathToFileURL(distEntry).href);
const built = await build({
  root: pkgDir,
  configFile: false,
  logLevel: 'error',
  build: { write: false, minify: false, lib: { entry: distEntry, name: 'MH', formats: ['iife'], fileName: 'mh' } },
});
const bundle = (Array.isArray(built) ? built[0] : built).output[0].code;

const failures = [];
const notes = [];
const ok = (cond, msg) => {
  if (!cond) failures.push(msg);
};

/**
 * The shared deterministic scenario. A real, self-contained function: Node calls it directly and
 * the page receives `String(scenario)`. No outer variable may be referenced.
 */
function scenario(MH) {
  const rng = (seed) => {
    let s = seed >>> 0 || 1;
    return {
      getRandomValues(a) {
        const v = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
        for (let i = 0; i < v.length; i++) {
          s ^= s << 13; s >>>= 0;
          s ^= s >>> 17;
          s ^= s << 5; s >>>= 0;
          v[i] = s & 255;
        }
        return a;
      },
    };
  };
  const seed = new Uint8Array(32).map((_, i) => i + 1);
  const bytes = new TextEncoder().encode('window.__sri = 1;');
  const keys = MH.deriveInvoiceKeys(seed, 3, { chainId: 31337 });
  return {
    endpoint: [MH.parseEndpoint('https://b\u00fccher.example//'), MH.parseEndpoint('HTTPS://RPC.Example:443/Path/')],
    csp: MH.buildCsp(['https://b.example', 'wss://c.example:8443', 'http://127.0.0.1:8545', 'https://b\u00fccher.example']),
    sri: ['sha256', 'sha384', 'sha512'].map((a) => MH.sriDigest(bytes, a)),
    round: String(MH.roundGross(123456789012345678n, { chainId: 31337, amountPolicyMode: 'fiat_quote', maxSlippageBps: 100 }).amount),
    noise: String(MH.addAmountNoise(10n ** 18n, { chainId: 31337, maxBps: 50 }, rng(5)).amount),
    gas: String(MH.bucketGasLimit(21000n, { chainId: 31337, headroomBps: 2000 })),
    pad: MH.padBody({ memo: '\u65e5\u672c\u8a9e \ud83d\ude00 \u00fcn\u00efc\u00f6d\u00e9', n: 1 }, undefined, rng(9)),
    meta: keys.metaAddress,
    signer: MH.publicKeyHex(keys.signer.publicKey),
    release: MH.planRelease(
      [{ id: 'a', deadlineSec: 1e9 }, { id: 'b', deadlineSec: 1e9 }, { id: 'c', deadlineSec: 1e9 }],
      { chainId: 31337, nowMs: 0, windowSec: 60 },
      rng(11),
    ),
    time: [MH.coarsenExpiry(1700000001, { chainId: 31337 }), MH.coarsenQuoteTimestamp(1700000001, 1700000009, { chainId: 31337 })],
    order: MH.orderInputs('regtest', [{ txid: 'bb'.repeat(32), vout: 1 }, { txid: 'aa'.repeat(32), vout: 7 }, { txid: 'aa'.repeat(32), vout: 2 }], 'bip69').order,
    settings: MH.parseHardeningJson(JSON.stringify(MH.hardenedSettings())),
    scan: MH.alignedScanRange({ chainId: 31337, wantedFrom: 12345, head: 15000 }, rng(13)),
    typed: (() => {
      try {
        MH.roundGross('5', { chainId: 31337, amountPolicyMode: 'fiat_quote', maxSlippageBps: 1 });
        return 'no throw';
      } catch (e) {
        return `${e.name}:${e.code}`;
      }
    })(),
  };
}
const json = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));

const ANCHOR_CORPUS = [
  '<a title="x>y" target="_blank">z</a>',
  '<a href="/a" target="_blank" rel="noopener" rel="noopener noreferrer">dup rel</a>',
  '<a target="_self" target="_blank">dup target</a>',
  '<a target="_blank" rel="noopener noreferrer">nbsp</a>',
  '<A HREF="/" TARGET="_BLANK" REL="NOREFERRER NOOPENER">upper</A>',
  '<a target="_blank"rel="noopener noreferrer">no space</a>',
  '<a/target=_blank>slash</a>',
  '<a-foo target="_blank">custom</a-foo><abbr target="_blank">abbr</abbr>',
  '<a data-target="_blank" data-rel="noopener noreferrer" href="/">decoys</a><a href="/2" target="_blank" data-rel="noopener noreferrer">x</a>',
  '<a href=/x target=_blank rel=noopener noreferrer>unquoted</a>',
  '<a\nhref="/n"\n\ttarget="_blank"\r\nrel="noreferrer\tnoopener"\n>ws</a>',
  '<a target="_blank2">prefix</a><a target="_blank " rel="">trailing space</a>',
  '<a href="https://bücher.example/日本?q=😀" title="Ünïcödé > ok" target="_blank">unicode</a>',
  '<p>text</p><a href="/1">1</a><a href="/2" target="_blank">2</a><a href="/3" target="_blank" rel="noreferrer noopener">3</a>',
  '<a target="_blank" rel="noopener noreferrer"',
  '<!-- <a href="x --><a target="_blank" href="y">l</a>',
  '<script>x="<a y=\'";</script><a target="_blank" href="/">z</a>',
  '<style>a::after{content:"<a target=_blank>"}</style><a target="_blank">',
  '<textarea><a target="_blank"></textarea><a target="_blank">',
  '<title><a target="_blank"></title><a target="_blank">',
  '<SCRIPT><a target=_blank></ScRiPt ><a target=_blank>',
  '<div title="<a target=_blank>"></div><a target="_blank">',
  '<!DOCTYPE html><a target=_blank>',
  '<?xml version="1.0"?><a target=_blank>',
  '<!--><a target=_blank>',
  '<!---><a target=_blank>',
  '<!-- x --!><a target=_blank>',
  '</a title=">"><a target="_blank">',
  '</ x><a target="_blank">',
  '<a target="&#95;blank">',
  '<a target="&#x5f;blank" rel="noopener noreferrer">',
  'a < b <a target="_blank"> 1<2',
  '<form action="/x" target="_blank"><input name="q"></form><form target="w" rel="noopener"></form><form target="_self"></form>',
  '<FORM TARGET=_BLANK REL="NOREFERRER NOOPENER"></FORM><a href="/" target="_blank">after a form</a>',
  '<map><area href="/a" target="_blank"><area href="/b" target="_blank" rel="noreferrer"></map>',
  '<base target="_blank"><a href="/">x</a>',
  '<img src="/i.png" referrerpolicy="unsafe-url"><a href="/" referrerpolicy="origin" target="_blank" rel="noopener noreferrer">x</a>',
  '<img referrerpolicy="NO-REFERRER"><img referrerpolicy="no-referrer "><iframe src="/f" referrerpolicy=""></iframe><script src="/s.js" referrerpolicy="same-origin"></script>',
  '<link rel="stylesheet" href="/c.css" referrerpolicy="strict-origin"><img referrerpolicy="no-referrer" referrerpolicy="unsafe-url">',
  '<head><meta name="referrer" content="unsafe-url"><meta name="REFERRER" content="never"><meta name="referrer" content=""><meta name="description" content="origin"><meta name="referrer"></head><a href="/" target="_blank" rel="noopener noreferrer">x</a>',
  '<p>t</p><meta name=referrer content=Origin referrerpolicy=unsafe-url><meta name="referrer" content="no-referrer" content="always">',
  '<meta name="&#114;eferrer" content="unsafe-url"><meta name="&#x52;EFERRER" content="no-referrer"><meta name="refe&#x72;rer" content="origin">',
  '<form rel="noopener noreferrer" action="/f"><button formtarget="_blank">a</button><input type="submit" formtarget="_self"><input type="image" formtarget="W"><button formtarget="">c</button></form><div formtarget="_blank"></div>',
  // Template content is a separate document fragment: the oracle below descends into it, and the lint counts links there.
  '<template><a target="_blank" href="/x">t</a><input formtarget="_blank"></template><a target="_blank" href="/y">after</a>',
  '<template><template><form target="_blank"></form></template></template><area target="x"><base target="_blank">',
];
/**
 * Input that ends inside a comment, raw text or RCDATA, or after `<plaintext>`: the parser reads the rest as text, so
 * the expected findings are the parser's for the part before it plus a final `UNMODELLED_CONTENT` at the next link
 * ordinal (WS-4: the lint stopped reading markup there and must say so).
 */
const UNTERMINATED_CORPUS = [
  '<!-- <a target="_blank">',
  '<a target="_blank">x</a><script>x<a target=_blank href=x>',
  '<a href="/">1</a><style><a target=_blank>',
  '<textarea><a target=_blank>',
  '<title><a target=_blank>',
  '<plaintext><a target=_blank>',
  '<a href="/">1</a><!-- <a target=_blank>',
  '<form target="_blank"></form><!-- <a target=_blank>',
];
/**
 * A raw-text start tag inside an open `<select>`: parsers disagree. Older tree builders (parse5 8.0.1, browsers before
 * the 2025 customizable-select change) ignore the tag, so its content is markup and a link after `</select>` is live;
 * current engines read it as raw text. The lint reports `UNMODELLED_CONTENT` and scans the content as markup, so for
 * these the check is not equality with the engine's parser but: every finding the engine's own parser has is also in the
 * lint's result (never fail open), and the lint says `UNMODELLED_CONTENT`.
 */
const SELECT_CORPUS = [
  '<select><style></select><a href="https://x.example/" target="_blank">go</a><style></style>',
  '<select><title></select><a target=_blank>x</a><title></title>',
  '<select><xmp></select><a target=_blank>x</a></xmp>',
  '<select><iframe></select><a target=_blank>x</a></iframe>',
  '<select><noembed></select><input formtarget=_blank></noembed>',
  '<select><noframes></select><base target=_blank><a href="/">x</a></noframes>',
  '<select><option>a<style></select><img referrerpolicy=unsafe-url><style></style>',
  '<select><style></style></select><a target=_blank>x</a>',
  // A </select> inside a template, or inside the ignored element itself, does not end the select (review finding 2026-12-09).
  '<select><template></select></template><style></select><a target=_blank href=//x>t</a></style>',
  '<select><template></select></template><title></select><a target=_blank href=//x>t</a></title>',
  '<select><style></select><title></style><a target=_blank></title>',
  // Second review 2026-12-09, engine-neutral: parse5 8.0.1 builds a live a[target], formtarget input or base target from each
  // of these (scripting off for the first three, scripting on for the fourth), the three engines read the style, xmp and title
  // as text and build nothing, so the engine check is "no finding missed" and the lint must report UNMODELLED_CONTENT. The first
  // three: a select that died with its template must not decide the next select; the fourth: the noscript content (text when
  // scripting is on) must not lower the template depth for the text after it.
  '<template><select></template><select><template></select></template><style></select><a target=_blank href=x></style>',
  '<template><select></template><select><template></select></template><xmp></select><input formtarget=o></xmp>',
  '<template><select></template><template><select></template><select><template></select></template><title></select><base target=_blank></title>',
  '<select><template><noscript></template></noscript></select></template><style></select><a target=_blank href=x></style>',
];
/**
 * WEB-8: after a `<col>` that is a direct child of a `<template>` every start tag but `<col>` and `<template>` is
 * ignored, in every engine, so a raw-text or `script` start tag there is not raw text and the markup after it is live
 * template content (inert until cloned). The oracle descends into `template.content`. Same check as the select rows:
 * the lint's result must contain every finding of the engine's parser and say `UNMODELLED_CONTENT`. The two inputs
 * after the first three pin the open-template count (an inner </template>, a stray </template> before the first one).
 */
const TEMPLATE_CORPUS = [
  '<template><col><style><template><input formtarget=o</style>',
  '<template><col><script><template><input formtarget=o</script>',
  '<template><col><textarea><template><input formtarget=o</textarea>',
  '<template><col><template></template><style><template><input formtarget=o</style>',
  '</template><template><col><style><template><input formtarget=o</style>',
  '<template><col><style><a target=_blank></style>',
];
const SRI_SCRIPT = 'window.__sri = (window.__sri || 0) + 1;';
/** Served for the tamper check: its hash appears in no integrity value below. */
const SRI_TAMPERED = 'window.__sri = -1;';

const executablePath = process.env.MH_SMOKE_EXECUTABLE_PATH || undefined;
let browser;
try {
  browser = await browserType.launch({ ...(engine === 'chromium' ? { args: ['--no-sandbox'] } : {}), ...(executablePath ? { executablePath } : {}) });
} catch (e) {
  console.error(`SKIP: cannot launch ${engine} (${e instanceof Error ? e.message.split('\n')[0] : e}); run \`playwright install ${engine}\``);
  process.exit(2);
}
try {
  const context = await browser.newContext();
  const routed = [];
  const html = (extraHead = '') => `<!doctype html><html><head><meta charset="utf-8">${extraHead}<title>mh</title></head><body></body></html>`;
  await context.route('**/*', (route) => {
    const url = route.request().url();
    routed.push(url);
    if (url === `${ORIGIN}/` || url === `${ORIGIN}/csp` || url === `${ORIGIN}/csp-control`) {
      // /csp-control carries a deliberately broken policy: it proves this engine reports CSP parse problems at all.
      const meta = url.endsWith('/csp')
        ? `<meta http-equiv="Content-Security-Policy" content="${mh.buildCsp(['https://allowed.example'])}">`
        : url.endsWith('/csp-control')
          ? '<meta http-equiv="Content-Security-Policy" content="script-src \'self\'; no-such-directive x">'
          : '';
      return route.fulfill({ status: 200, contentType: 'text/html', body: html(meta) });
    }
    if (url.startsWith(`${ORIGIN}/sri.js`)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: SRI_SCRIPT });
    if (url.startsWith(`${ORIGIN}/sri-tampered.js`)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: SRI_TAMPERED });
    return route.abort();
  });
  await context.addInitScript({ content: `${bundle}\nwindow.__MH = MH;` });
  const consoleProblems = [];

  // ---- A. parity with Node, E. no network
  const page = await context.newPage();
  page.on('console', (m) => ['error', 'warning'].includes(m.type()) && consoleProblems.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => consoleProblems.push(`pageerror: ${e.message}`));
  await page.goto(`${ORIGIN}/`);
  const baseline = routed.length;
  const inPage = await page.evaluate(`(${String(scenario)})(window.__MH)`);
  const inNode = scenario(mh);
  ok(json(inPage) === json(inNode), `A: browser and Node results differ:\n  browser ${json(inPage).slice(0, 400)}\n  node    ${json(inNode).slice(0, 400)}`);
  ok(inPage.typed === 'MetadataHardeningError:INVALID_INPUT', `A: wrong-type input did not give a typed error in the browser (${inPage.typed})`);
  const padBytes = new TextEncoder().encode(inPage.pad).length;
  ok([1024, 2048, 4096].includes(padBytes), `A: padded body is ${padBytes} bytes, not a bucket`);
  const real = await page.evaluate(`(() => { const MH = window.__MH; const wire = MH.padBody({ a: 1 }); const u = new Uint8Array(32); crypto.getRandomValues(u); return { len: new TextEncoder().encode(wire).length, rb: String(MH.randomBelow(1000n)), tag: MH.encodeViewTagByte(7, MH.parseTagMode('mask:3')) }; })()`);
  ok([1024, 2048, 4096].includes(real.len) && Number(real.rb) < 1000 && real.tag >= 0 && real.tag < 256, 'A: real browser CSPRNG path failed');
  ok(routed.length === baseline, `E: library calls caused ${routed.length - baseline} network request(s): ${routed.slice(baseline).join(', ')}`);

  // ---- B. anchor lint vs the browser's HTML parser
  const rows = await page.evaluate(`((corpus, unterminated, selects, templates) => [...corpus.map((h) => [h, false]), ...unterminated.map((h) => [h, true]), ...selects.map((h) => [h, 'select']), ...templates.map((h) => [h, 'template'])].map(([html, cut]) => {
    const ascii = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const newContext = (t) => t !== null && !['', '_self', '_top', '_parent'].includes(ascii(t)); // any other value can open a new context
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const oracle = [];
    let index = 0; // ordinal among a, area and form elements, in document order
    // Every element in document order, template content included (it is a separate fragment, not a child list).
    const elements = (root) => [...root.querySelectorAll('*')].flatMap((el) => (el.localName === 'template' ? [el, ...elements(el.content)] : [el]));
    for (const el of elements(doc)) {
      const policy = el.getAttribute('referrerpolicy');
      if (policy !== null && ascii(policy) !== 'no-referrer') oracle.push({ index, reason: 'REFERRER_POLICY' });
      if (el.localName === 'meta' && ascii(el.getAttribute('name') ?? '') === 'referrer') {
        const content = el.getAttribute('content'); // the document policy; never is the legacy no-referrer
        if (content !== null && content !== '' && !['no-referrer', 'never'].includes(ascii(content))) oracle.push({ index, reason: 'REFERRER_POLICY' });
      }
      if (['button', 'input'].includes(el.localName) && newContext(el.getAttribute('formtarget'))) oracle.push({ index, reason: 'FORM_TARGET' });
      if (el.localName === 'base' && newContext(el.getAttribute('target'))) oracle.push({ index, reason: 'BASE_TARGET' });
      if (!['a', 'area', 'form'].includes(el.localName)) continue;
      const i = index++;
      if (!newContext(el.getAttribute('target'))) continue;
      const rel = el.getAttribute('rel');
      if (rel === null) {
        oracle.push({ index: i, reason: 'MISSING_REL' });
        continue;
      }
      const tokens = ascii(rel).split(/[ \\t\\n\\f\\r]+/);
      if (!tokens.includes('noreferrer')) oracle.push({ index: i, reason: 'MISSING_NOREFERRER' });
      else if (!tokens.includes('noopener')) oracle.push({ index: i, reason: 'MISSING_NOOPENER' });
    }
    if (cut === true) oracle.push({ index, reason: 'UNMODELLED_CONTENT' });
    return { html, select: cut === 'select' || cut === 'template', kind: cut, oracle, ours: window.__MH.findUnsafeAnchors(html) };
  }))(${json(ANCHOR_CORPUS)}, ${json(UNTERMINATED_CORPUS)}, ${json(SELECT_CORPUS)}, ${json(TEMPLATE_CORPUS)})`);
  for (const r of rows) {
    const nodeResult = mh.findUnsafeAnchors(r.html);
    if (r.select) {
      const ours = r.ours.map(json);
      const where = r.kind === 'template' ? 'after <col> in a <template> (template content included)' : 'inside <select>';
      ok(r.oracle.every((f) => ours.includes(json(f))), `B: lint misses a finding of the HTML parser ${where} for ${JSON.stringify(r.html)}: parser ${json(r.oracle)} vs lint ${json(r.ours)}`);
      ok(r.ours.some((f) => f.reason === 'UNMODELLED_CONTENT'), `B: lint does not report UNMODELLED_CONTENT for a raw-text start tag ${where}: ${JSON.stringify(r.html)}`);
      if (r.oracle.length !== r.ours.length) notes.push(`B: ${r.kind} case ${JSON.stringify(r.html)}: ${engine} parser ${r.oracle.length} finding(s), lint ${r.ours.length} (lint reads both ways)`);
    } else ok(json(r.oracle) === json(r.ours), `B: anchor lint disagrees with the HTML parser for ${JSON.stringify(r.html)}: parser ${json(r.oracle)} vs lint ${json(r.ours)}`);
    ok(json(nodeResult) === json(r.ours), `B: Node and browser anchor results differ for ${JSON.stringify(r.html)}`);
  }

  // ---- C. SRI: never more permissive than the engine
  // Every case loads the matching file and a tampered one. Where verifySri says true, the engine must load the
  // first AND block the second: a value the engine ignores (for example an algorithm name it does not recognise)
  // loads both, which is no pinning at all.
  // The engine may log its own warnings for the deliberately malformed integrity values below.
  const problemsBeforeSri = consoleProblems.length;
  page.removeAllListeners('console');
  const sriRows = await page.evaluate(`(async () => {
    const MH = window.__MH;
    const good = new TextEncoder().encode(${JSON.stringify(SRI_SCRIPT)});
    const other = new TextEncoder().encode('window.__sri = 2;');
    const g256 = MH.sriDigest(good, 'sha256'), g384 = MH.sriDigest(good, 'sha384'), g512 = MH.sriDigest(good, 'sha512');
    const b256 = MH.sriDigest(other, 'sha256'), b384 = MH.sriDigest(other, 'sha384'), b512 = MH.sriDigest(other, 'sha512');
    const key = 'ed25519-AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
    const cases = {
      'sha384 match': g384, 'sha256 match': g256, 'sha512 match': g512, 'sha384 mismatch': b384,
      'strongest wrong, weaker right': b512 + ' ' + g384, 'strongest right, weaker wrong': g512 + ' ' + b384,
      'two hashes one right': b384 + ' ' + g384, 'malformed strongest + valid weaker': 'sha512-!!! ' + g384,
      'bare algorithm + valid weaker': 'sha512 ' + g384, 'uppercase algorithm': g384.replace('sha384', 'SHA384'),
      'unknown algorithm + valid': 'md5-AAAA ' + g384, 'unknown algorithm only': 'md5-AAAA', 'empty': '',
      'options after ?': g384 + '?ct=text/javascript', 'tab separated': b256 + '\\t' + g256,
      'lowercased hash': g384.toLowerCase(), 'nbsp separated': 'sha384-AAAA\\u00a0' + g384,
      'mixed-case algorithm': g256.replace('sha256', 'Sha256'), 'dashed alias': g384.replace('sha384', 'sha-384'),
      'dashed strongest wrong + canonical weaker right': b512.replace('sha512', 'sha-512') + ' ' + g384,
      'canonical weaker right + dashed stronger wrong': g256 + ' ' + b384.replace('sha384', 'sha-384'),
      'uppercase strongest wrong + canonical weaker right': b512.replace('sha512', 'SHA512') + ' ' + g384,
      'signature key + valid hash': key + ' ' + g384, 'uppercase signature key + valid hash': key.replace('ed25519', 'ED25519') + ' ' + g384,
    };
    const load = (file, integrity) => new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = '${ORIGIN}/' + file + '?n=' + n++;
      s.integrity = integrity;
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
    const out = [];
    let n = 0;
    for (const [name, integrity] of Object.entries(cases)) {
      const engineGood = await load('sri.js', integrity);
      const engineTampered = await load('sri-tampered.js', integrity);
      out.push({ name, integrity: integrity.slice(0, 40), engineGood, engineTampered, ours: MH.verifySri(good, integrity) });
    }
    return out;
  })()`);
  for (const r of sriRows) {
    if (r.ours && !r.engineGood) failures.push(`C: verifySri accepted but ${engine} blocked the matching file: ${r.name}`);
    else if (r.ours && r.engineTampered) failures.push(`C: verifySri accepted but ${engine} also loaded a tampered file (not pinned): ${r.name}`);
    else if (r.ours !== r.engineGood) notes.push(`C: stricter than ${engine} (fail closed): "${r.name}" ${engine}=${r.engineGood} ours=${r.ours}${r.engineTampered ? `; ${engine} loads any file for this value` : ''}`);
  }
  ok(sriRows.filter((r) => r.ours).length >= 8, `C: too few accepted SRI cases to show pinning (${sriRows.filter((r) => r.ours).length})`);

  // ---- D. CSP accepted and enforced
  const cspPage = await context.newPage();
  const cspConsole = [];
  cspPage.on('console', (m) => cspConsole.push(`${m.type()}: ${m.text()}`));
  await cspPage.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(`${e.violatedDirective}|${e.blockedURI}`));
  });
  await cspPage.goto(`${ORIGIN}/csp`);
  const before = routed.length;
  const cspResult = await cspPage.evaluate(async () => {
    const tryFetch = (u) => fetch(u).then(() => 'ok', (e) => `rejected:${e.name}`);
    const allowed = await tryFetch('https://allowed.example/x');
    const blocked = await tryFetch('https://blocked.example/x');
    const s = document.createElement('script');
    s.textContent = 'window.__inline = true';
    document.body.appendChild(s);
    await new Promise((r) => setTimeout(r, 200)); // violation events are queued tasks
    return { allowed, blocked, inline: window.__inline === true, violations: window.__violations };
  });
  // Compare parsed host names, never URL prefixes: this is a test of which hosts were contacted.
  // `blockedURI` is a full URL in Chromium and may be an origin or bare host in other engines; both forms are parsed.
  const hostOf = (u) => {
    for (const candidate of [u, `https://${u}`]) {
      try {
        return new URL(candidate).hostname;
      } catch {
        // try the next form
      }
    }
    return '';
  };
  const reachedHosts = new Set(routed.slice(before).map(hostOf));
  ok(reachedHosts.has('allowed.example'), 'D: a listed connect origin never reached the network layer');
  ok(!reachedHosts.has('blocked.example'), 'D: CSP did not stop a request to an unlisted origin');
  ok(
    cspResult.violations.some((v) => {
      const [directive = '', blockedUri = ''] = v.split('|');
      return directive.startsWith('connect-src') && hostOf(blockedUri) === 'blocked.example';
    }),
    `D: no connect-src violation recorded (${cspResult.violations.join(', ')})`,
  );
  ok(cspResult.inline === false, 'D: inline script ran despite script-src self');
  // Engines word parse diagnostics differently (Chromium "ignored/unrecognized", Firefox "Couldn't process unknown
  // directive", WebKit "Unrecognized Content-Security-Policy directive"); enforcement messages are not parse problems.
  const isCspParseProblem = (m) =>
    /ignor|unrecogni[sz]ed|invalid|unknown directive|couldn.t process|could not parse|not (a )?(valid|supported|allowed)|directive.*not/i.test(m) &&
    !/refused to|blocked the loading|violat/i.test(m);
  ok(!cspConsole.some(isCspParseProblem), `D: ${engine} reported CSP parse problems: ${cspConsole.join(' | ')}`);
  // Control: the detector must see a known-bad policy, otherwise "no warnings" above proves nothing on this engine.
  const ctlConsole = [];
  const ctlPage = await context.newPage();
  ctlPage.on('console', (m) => ctlConsole.push(`${m.type()}: ${m.text()}`));
  await ctlPage.goto(`${ORIGIN}/csp-control`);
  await ctlPage.waitForTimeout(200);
  const detectorLive = ctlConsole.some(isCspParseProblem);
  if (!detectorLive) notes.push(`D: ${engine} did not surface a console message for a deliberately invalid CSP via Playwright, so the "no parse warnings" check is vacuous here; enforcement (connect-src, inline script) is still asserted. Seen: ${JSON.stringify(ctlConsole)}`);

  ok(problemsBeforeSri === 0, `console problems before the SRI cases: ${consoleProblems.slice(0, problemsBeforeSri).join(' | ')}`);
  const version = browser.version();
  console.log(JSON.stringify({ browser: `${engine} ${version}`, cspParseDetectorLive: detectorLive, A: 'parity', B: rows.length, C: sriRows.length, D: cspResult, notes, failures }, null, 2));
} finally {
  await browser.close();
}
process.exit(failures.length === 0 ? 0 : 1);
