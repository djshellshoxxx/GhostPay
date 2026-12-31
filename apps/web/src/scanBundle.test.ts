import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ALLOWED_URLS, hasViteEnvObject, PRESERVED_CODE_MARKERS, scanBundle, scanOptionsFromEnv } from '../scripts/scan-bundle.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const GOOD_HTML = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'"><meta name="referrer" content="no-referrer"><script type="module" src="./assets/a.js"></script><link rel="stylesheet" href="./assets/a.css"></head><body></body></html>`;
const GOOD_HEADERS = `/*\n  Content-Security-Policy: default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n  Permissions-Policy: camera=()\n`;

function build(files: Record<string, string> = {}, opts: { html?: string; headers?: string | null } = {}): { dist: string; src: string; cfg: string } {
  const root = mkdtempSync(join(tmpdir(), 'gp-scan-'));
  dirs.push(root);
  const dist = join(root, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), opts.html ?? GOOD_HTML);
  if (opts.headers !== null) writeFileSync(join(dist, '_headers'), opts.headers ?? GOOD_HEADERS);
  writeFileSync(join(dist, 'assets/a.js'), 'console.log(1)');
  writeFileSync(join(dist, 'assets/a.css'), 'body{color:red}');
  for (const [name, text] of Object.entries(files)) {
    const p = join(root, name);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text);
  }
  writeFileSync(join(root, 'vite.config.ts'), files['vite.config.ts'] ?? 'export default { build: { sourcemap: false } }');
  return { dist, src: join(root, 'src'), cfg: join(root, 'vite.config.ts') };
}

const scan = (b: ReturnType<typeof build>): string[] => scanBundle(b.dist, b.src, b.cfg);

describe('scan-bundle', () => {
  it('permits the exact independently approved Pages origin only as a direct origin comparison', () => {
    const approved = 'https://djshellshoxxx.github.io';
    const b = build({ 'dist/assets/a.js': `function authorized(){return globalThis.origin === "${approved}"}` });
    expect(scanBundle(b.dist, b.src, b.cfg)).toContainEqual(expect.stringContaining('unexpected origin'));
    expect(scanBundle(b.dist, b.src, b.cfg, approved)).toEqual([]);
    for (const operation of [`fetch("${approved}")`, `fetch("${approved}/collect")`,
      'globalThis.origin === "https://other.github.io"', `globalThis.origin === "${approved}/GhostPay/"`]) {
      writeFileSync(join(b.dist, 'assets/a.js'), `globalThis.origin === "${approved}"; ${operation}`);
      expect(scanBundle(b.dist, b.src, b.cfg, approved)).toContainEqual(expect.stringContaining('unexpected origin'));
    }
  });

  it('rejects an inlined Vite env object, minified or not, in scripts and HTML', () => {
    const minified = 'const e={BASE_URL:"./",DEV:!1,MODE:"production",PROD:!0,SSR:!1,VITE_SECRET:"zz"};f(e)';
    const unminified = 'const env = {\n  "BASE_URL": "/",\n  "MODE": "production",\n  "DEV": false,\n  "PROD": true,\n  "SSR": false\n};';
    const reordered = 'x={PROD:!0,SSR:!1,MODE:"production",DEV:!1,BASE_URL:"./"}';
    const template = 'x={`BASE_URL`:1,\'MODE\':2,"DEV":3,PROD:4}';
    for (const text of [minified, unminified, reordered, template]) {
      const b = build({ 'dist/assets/a.js': text });
      expect(scan(b)).toContainEqual(expect.stringContaining('Vite import.meta.env object inlined'));
    }
    const inHtml = build({}, { html: GOOD_HTML.replace('</body>', '<!-- {BASE_URL:"/",DEV:!1,MODE:"x",PROD:!0} --></body>') });
    expect(scan(inHtml)).toContainEqual(expect.stringContaining('Vite import.meta.env object inlined'));
    expect(scan(build({ 'dist/assets/b.mjs': minified }))).toContainEqual(expect.stringContaining('b.mjs'));
  });

  it('allows named VITE_ values and unrelated objects that are not the Vite env object', () => {
    for (const text of ['x={VITE_EMBED_IFRAME:"1"}', 'x={MODE:"a",DEV:1}', 'x={BASE_URL:"/",PROD:!0}', 'const m=a.MODE;const d=a.DEV;const p=a.PROD;a.BASE_URL',
      `${'y'.repeat(900)}{MODE:1}${'z'.repeat(900)}{BASE_URL:1,DEV:2,PROD:3}`]) {
      expect(hasViteEnvObject(text)).toBe(false);
    }
    const b = build({ 'dist/assets/a.js': 'x={VITE_EMBED_IFRAME:"1"}' });
    expect(scan(b)).toEqual([]);
    expect(scan(build({ 'dist/build-info.json': '{"BASE_URL":"/","MODE":"production","DEV":false,"PROD":true}' }))).toEqual([]);
  });

  it('passes a clean build', () => {
    expect(scan(build())).toEqual([]);
  });

  it('keeps the actual branded app entry compatible with the bundle privacy gate', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    expect(scan(build({}, { html }))).toEqual([]);
  });

  it('rejects the CDL destination in the app entry and executable bundle', () => {
    const destination = 'https://djshellshoxxx.github.io/circuitdriftlabs/';
    const html = GOOD_HTML.replace('</body>', `<a href="${destination}" rel="noreferrer">Circuit Drift Labs</a></body>`);
    expect(scan(build({}, { html }))).toContainEqual(expect.stringContaining('unexpected origin'));
    expect(scan(build({ 'dist/assets/a.js': `fetch("${destination}")` }))).toContainEqual(expect.stringContaining('unexpected origin'));
  });

  it('fails when dist is missing', () => {
    expect(scanBundle('/nonexistent-dist')[0]).toMatch(/not found/);
  });

  it.each([
    ['eval', 'dist/assets/a.js', 'var x = eval("1")', /eval/],
    ['new Function', 'dist/assets/a.js', 'var f = new Function("return 1")', /new Function/],
    ['Function()', 'dist/assets/a.js', 'var f = Function("return 1")', /Function\(\)/],
    ['string timers', 'dist/assets/a.js', 'setTimeout("alert(1)", 5)', /string/],
    ['document.write', 'dist/assets/a.js', 'document.write("x")', /document\.write/],
    ['innerHTML assignment', 'dist/assets/a.js', 'el.innerHTML = x', /innerHTML/],
    ['outerHTML assignment', 'dist/assets/a.js', 'el.outerHTML = x', /outerHTML/],
    ['insertAdjacentHTML', 'dist/assets/a.js', 'el.insertAdjacentHTML("beforeend", x)', /insertAdjacentHTML/],
    ['dangerouslySetInnerHTML prop', 'dist/assets/a.js', 'h("div",{dangerouslySetInnerHTML:{__html:x}})', /dangerouslySetInnerHTML/],
    ['importScripts', 'dist/assets/a.js', 'importScripts("x.js")', /importScripts/],
    ['Math.random', 'dist/assets/a.js', 'var r = Math.random()', /Math\.random/],
    ['unknown https host', 'dist/assets/a.js', 'fetch("https://tracker.example/x")', /unexpected origin or hostname "https:\/\/tracker\.example/],
    ['http literal', 'dist/assets/a.js', 'var u="http://insecure.example/"', /unexpected origin/],
    ['websocket host', 'dist/assets/a.js', 'new WebSocket("wss://evil.example")', /unexpected origin/],
    ['source map reference', 'dist/assets/a.js', 'x\n//# sourceMappingURL=a.js.map', /sourceMappingURL/],
    ['source map file', 'dist/assets/a.js.map', '{}', /source map emitted/],
    ['css import', 'dist/assets/a.css', '@import url(x.css);', /@import/],
    ['css remote url', 'dist/assets/a.css', 'a{background:url(https://x.test/a.png)}', /remote url\(\)|unexpected origin/],
    ['css font-face', 'dist/assets/a.css', '@font-face{font-family:x}', /font-face/],
    ['worker with fetch', 'dist/assets/scanner.worker-1.js', 'fetch("/x")', /network API "fetch\("/],
    ['worker with websocket', 'dist/assets/scanner.worker-1.js', 'new WebSocket(u)', /WebSocket/],
    ['shipped manifest', 'dist/deployments/84532.json', '{}', /manifest is shipped/],
    ['dangerouslySetInnerHTML in src', 'src/Bad.tsx', 'export const A = () => <div dangerouslySetInnerHTML={{__html: x}} />;', /src\/Bad\.tsx: dangerouslySetInnerHTML/],
    ['innerHTML in src', 'src/Bad.ts', 'el.innerHTML = "x";', /src\/Bad\.ts: innerHTML/],
    ['eval in src', 'src/Bad.ts', 'eval("1");', /eval\/new Function/],
    ['sourcemap enabled', 'vite.config.ts', 'export default { build: { sourcemap: true } }', /sourcemap is enabled/],
    ['hidden sourcemap', 'vite.config.ts', "export default { build: { sourcemap: 'hidden' } }", /sourcemap is enabled/],
    // Release boundary (audit L8-04): fixed strings of preserved code that one stray import would pull into the bundle.
    ['preserved PIR client', 'dist/assets/a.js', 'throw new E("TRANSPORT","PIR server request failed")', /preserved-code marker "PIR server request failed"/],
    ['preserved pir2 scan source', 'dist/assets/a.js', 'throw new S("OUT_OF_RANGE","window outside the PIR shard")', /preserved-code marker "window outside the PIR shard"/],
    ['preserved light-client source', 'dist/assets/a.js', 'throw new S("HEAD_MISMATCH","light client could not confirm a block hash")', /preserved-code marker "light client could not confirm/],
    ['preserved quorum source', 'dist/assets/a.js', 'throw new S("SOURCE_DISAGREE","sources disagree on the announcement set")', /preserved-code marker "sources disagree on the announcement set"/],
    ['preserved scan-mode claims', 'dist/assets/a.js', 'var c={label:"Two-server PIR scanning (research PoC, testnet only)"}', /preserved-code marker "Two-server PIR scanning/],
    ['preserved prover', 'dist/assets/a.js', 'var p={protocol:"groth16"}', /preserved-code marker "groth16"/],
    ['preserved external pools', 'dist/assets/a.js', 'var id="privacy-pools"', /preserved-code marker "privacy-pools"/],
    // SEC-14: the legacy unsigned-dev text-manifest path must not reach any build (lean or full).
    ['legacy unsigned-dev manifest acceptance', 'dist/assets/a.js', 'var w="UNSIGNED DEV MANIFEST: no release key is pinned, so this deployment manifest is not authenticated. Testnet use only"', /legacy text-manifest marker "no release key is pinned/],
    ['legacy text-manifest signing domain', 'dist/assets/a.js', 'var d="GhostPay-deployment-manifest-v1\\n"', /legacy text-manifest marker "GhostPay-deployment-manifest-v1"/],
    ['preserved code in the worker', 'dist/assets/scanner.worker-1.js', 'throw Error("PIR server request failed")', /scanner\.worker-1\.js: preserved-code marker/],
  ])('fails on %s', (_name, file, content, re) => {
    const b = build({ [file]: content });
    const problems = scan(b);
    expect(problems.join('\n')).toMatch(re);
    expect(problems.length).toBeGreaterThan(0);
  });

  it('ignores violations only present in test files and comments in source', () => {
    const b = build({ 'src/a.test.ts': 'el.innerHTML = "x"', 'src/Ok.ts': '// el.innerHTML = x\n/* eval("1") */\nexport const a = 1;' });
    expect(scan(b)).toEqual([]);
  });

  it('does not let a URL string literal hide same-line src sinks from the comment stripper', () => {
    const b = build({ 'src/Hide.ts': 'const u = "https://x.example/a"; el.innerHTML = y;\nconst v = `http://x`; eval("1");\n' });
    const out = scan(b).join('\n');
    expect(out).toMatch(/src\/Hide\.ts: innerHTML/);
    expect(out).toMatch(/src\/Hide\.ts: eval/);
  });

  it.each([
    ['nested template', 'Hidden.ts', 'const t = `${`//`}`; el.innerHTML = x;\n', 'innerHTML/outerHTML assignment'],
    ['regex after a condition', 'Hidden.ts', 'if (a) /\\/*/.test(b); el.innerHTML = c; const r = /x*/;\n', 'innerHTML/outerHTML assignment'],
    ['JSX URL text', 'Hidden.tsx', 'export const A = () => <a>https://x.y</a>; eval(z);\n', 'eval/new Function'],
    ['compound assignment', 'Hidden.ts', 'el.innerHTML += x;\n', 'innerHTML/outerHTML assignment'],
    ['string-keyed assignment', 'Hidden.ts', 'el["outerHTML"] = x;\n', 'innerHTML/outerHTML assignment'],
    ['parenthesised eval', 'Hidden.ts', '(0, eval)("1");\n', 'eval/new Function'],
    ['parenthesised constructor', 'Hidden.ts', 'new (Function)("return 1");\n', 'eval/new Function'],
    ['comment-separated property', 'Hidden.ts', 'el /* first */ . /* second */ innerHTML = x;\n', 'innerHTML/outerHTML assignment'],
    ['unparsable TypeScript', 'Hidden.ts', 'const = = = ;\n', 'could not be parsed'],
  ])('rejects source sinks or parse failures after %s', (_name, file, text, problem) => {
    expect(scan(build({ [`src/${file}`]: text }))).toContain(`src/${file}: ${problem}`);
  });

  it('does not mistake inert sink-looking strings, regex literals or JSX text for executable sinks', () => {
    const b = build({
      'src/Safe.tsx': 'const text = "el.innerHTML = x; eval(1); new Function(1)"; const r = /el.innerHTML = x/; export const A = () => <span>eval(x)</span>;\n',
      'src/Compare.ts': 'if (a === b) { x.innerHTML == y; }\n',
    });
    expect(scan(b)).toEqual([]);
  });

  it('allows the documented React DOM fingerprints but not extra innerHTML assignments', () => {
    const react = 'o.innerHTML=`<script><\\/script>`;\n?.__html!==n&&(e.innerHTML=n);case`innerHTML`:break;case`dangerouslySetInnerHTML`:if(r!=null){}n.dangerouslySetInnerHTML!=null';
    expect(scan(build({ 'dist/assets/a.js': react }))).toEqual([]);
    expect(scan(build({ 'dist/assets/a.js': `${react}\nx.innerHTML=userText;` })).join()).toMatch(/innerHTML assignment/);
    expect(scan(build({ 'dist/assets/a.js': 'var k=Math.random().toString(36).slice(2)' }))).toEqual([]);
  });

  it('allows only the documented inert URLs', () => {
    for (const a of ALLOWED_URLS) {
      expect(a.reason.length).toBeGreaterThan(10);
      expect(scan(build({ 'dist/assets/a.js': `var u="${a.prefix}x"` }))).toEqual([]);
    }
    expect(scan(build({ 'dist/assets/a.js': 'var s="https://"' }))).toEqual([]);
  });

  it('checks index.html for inline code, remote resources and the CSP/referrer meta tags', () => {
    const bad = (html: string): string => scan(build({}, { html })).join('\n');
    expect(bad(GOOD_HTML.replace('<script type="module" src="./assets/a.js"></script>', '<script>alert(1)</script>'))).toMatch(/inline <script>/);
    expect(bad(GOOD_HTML.replace('src="./assets/a.js"', 'src="https://cdn.example/a.js"'))).toMatch(/remote script/);
    expect(bad(GOOD_HTML.replace('</body>', '<style>a{}</style></body>'))).toMatch(/inline <style>/);
    expect(bad(GOOD_HTML.replace('<body>', '<body style="color:red">'))).toMatch(/inline style attribute/);
    expect(bad(GOOD_HTML.replace('<body>', '<body onload="x()">'))).toMatch(/inline event handler/);
    expect(bad(GOOD_HTML.replace('href="./assets/a.css"', 'href="https://fonts.example/a.css"'))).toMatch(/remote <link>/);
    expect(bad(GOOD_HTML.replace(/<meta http-equiv[^>]*>/, ''))).toMatch(/meta CSP missing/);
    expect(bad(GOOD_HTML.replace('<meta name="referrer" content="no-referrer">', ''))).toMatch(/referrer/);
    expect(bad(GOOD_HTML.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"))).toMatch(/unsafe-inline/);
    expect(bad(GOOD_HTML.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"))).toMatch(/unsafe-inline styles/);
    expect(bad(GOOD_HTML.replace('<script type="module" src="./assets/a.js"></script>', '<script src="./a.js">alert(1)</script>'))).toMatch(/both src and inline/);
  });

  it('still finds inline scripts whose end tag carries whitespace or attributes, or that are never closed', () => {
    const bad = (html: string): string => scan(build({}, { html })).join('\n');
    const module = '<script type="module" src="./assets/a.js"></script>';
    // HTML parsers end a script element at `</script` followed by whitespace, `/` or `>`.
    for (const end of ['</script >', '</SCRIPT\t>', '</script foo="bar">', '</script\n>']) {
      expect(bad(GOOD_HTML.replace(module, `<script>alert(1)${end}`))).toMatch(/inline <script>/);
    }
    expect(bad(GOOD_HTML.replace(module, `<script src="./a.js">alert(1)</script >`))).toMatch(/both src and inline/);
    // An unterminated element is not a parsable external script either.
    expect(scan(build({}, { html: GOOD_HTML.replace(module, '<script>alert(1)') }))).toContain('index.html: unterminated <script>');
    expect(scan(build())).toEqual([]);
  });

  // Every HTML entry of the output gets the inline-code and CSP checks, not just index.html.
  it.each(['help.html', 'privacy.html', 'nested/extra.html', 'custom.HTM'])('checks %s like index.html', (name) => {
    const help = GOOD_HTML.replace('<script type="module" src="./assets/a.js"></script>', '');
    expect(scan(build({ [`dist/${name}`]: help }))).toEqual([]);
    const bad = (html: string): string => scan(build({ [`dist/${name}`]: html })).join('\n');
    expect(bad(help.replace('</body>', '<script>alert(1)</script></body>'))).toContain(`${name}: inline <script>`);
    expect(bad(help.replace(/<meta http-equiv[^>]*>/, ''))).toContain(`${name}: meta CSP missing`);
    expect(bad(help.replace('<body>', '<body onload="x()">'))).toContain(`${name}: inline event handler attribute`);
    expect(bad(help.replace('</body>', '<style>a{}</style></body>'))).toContain(`${name}: inline <style>`);
    expect(bad(help.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"))).toContain(`${name}: CSP allows unsafe-inline/eval scripts`);
    expect(bad(help.replace('</head>', '<script src="https://cdn.example/a.js"></script></head>'))).toContain(`${name}: remote script`);
  });

  // Static help pages link to external documentation as plain navigation; anything else external still fails.
  it('allows external https navigation links in pages other than index.html, but no external resources', () => {
    const help = GOOD_HTML.replace('<script type="module" src="./assets/a.js"></script>', '');
    const page = (body: string): string[] => scan(build({ 'dist/help.html': help.replace('<body></body>', `<body>${body}</body>`) }));
    expect(page('<a href="https://github.com/example/GhostPay" rel="noopener noreferrer">source</a> <a href="https://eips.ethereum.org/EIPS/eip-5564">EIP</a>')).toEqual([]);
    expect(page('<img src="https://tracker.example/p.png">').join()).toMatch(/help\.html: unexpected origin or hostname "https:\/\/tracker\.example/);
    expect(page('<a href="http://insecure.example/">x</a>').join()).toMatch(/help\.html: unexpected origin/);
    expect(page('<p>see https://tracker.example/x</p>').join()).toMatch(/help\.html: unexpected origin/);
    expect(page('<a href="https://ok.example/"><img src="https://tracker.example/p.png"></a>').join()).toMatch(/help\.html: unexpected origin or hostname "https:\/\/tracker\.example/);
    // index.html stays strict: an external navigation link fails there.
    const indexWith = (body: string): string => scan(build({}, { html: GOOD_HTML.replace('<body></body>', `<body>${body}</body>`) })).join();
    expect(indexWith('<a href="https://github.com/example">x</a>')).toMatch(/index\.html: unexpected origin/);
  });

  it('keeps the actual static pages compatible with the gate, naming the shared Pages origin only as the reviewed guide text', () => {
    const real = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    const text = '<code>https://djshellshoxxx.github.io</code>';
    expect(real('help.html')).toContain(text);
    expect(scan(build({ 'dist/help.html': real('help.html'), 'dist/privacy.html': real('privacy.html') }))).toEqual([]);
    const help = GOOD_HTML.replace('<script type="module" src="./assets/a.js"></script>', '');
    const page = (name: string, body: string): string => scan(build({ [`dist/${name}`]: help.replace('<body></body>', `<body>${body}</body>`) })).join();
    expect(page('help.html', text)).toBe('');
    expect(page('privacy.html', text)).toMatch(/privacy\.html: unexpected origin/);
    expect(page('nested/help.html', text)).toMatch(/nested\/help\.html: unexpected origin/);
    expect(page('help.html', '<p>https://djshellshoxxx.github.io</p>')).toMatch(/help\.html: unexpected origin/);
    expect(page('help.html', '<code>https://djshellshoxxx.github.io.example</code>')).toMatch(/help\.html: unexpected origin/);
    expect(page('help.html', '<img src="https://djshellshoxxx.github.io/p.png">')).toMatch(/help\.html: unexpected origin/);
  });

  it('requires a hardened _headers file', () => {
    expect(scan(build({}, { headers: null })).join()).toMatch(/_headers missing/);
    expect(scan(build({}, { headers: '/*\n  X: y\n' })).join()).toMatch(/_headers: missing default-src/);
    expect(scan(build({}, { headers: `${GOOD_HEADERS}  Content-Security-Policy: script-src 'unsafe-eval'\n` })).join()).toMatch(/unsafe-inline\/eval/);
  });
});

// GP-1230-S8-RAILGUN, threat T15. The settlement packages carry the two family and key-format words below, so the one
// opt-in chunk of a flagged full build may hold them. Nothing else is relaxed.
describe('scan-bundle RAILGUN view allowance', () => {
  const CHUNK = 'dist/assets/RailgunView-Ab_9-x.js';
  const BOTH = 'var p={protocol:"groth16"},id="privacy-pools"';
  const scanWith = (b: ReturnType<typeof build>, railgunView: unknown): string[] =>
    scanBundle(b.dist, b.src, b.cfg, undefined, { railgunView: railgunView as boolean });

  it('RT-G02 a default bundle that holds groth16 or privacy-pools fails, in the RailgunView chunk too', () => {
    for (const file of ['dist/assets/a.js', CHUNK]) {
      const out = scan(build({ [file]: BOTH })).join('\n');
      expect(out).toMatch(/preserved-code marker "groth16"/);
      expect(out).toMatch(/preserved-code marker "privacy-pools"/);
    }
  });

  it('RT-G03 a flagged full build may hold exactly the two markers in assets/RailgunView-<hash>.js', () => {
    expect(scanWith(build({ [CHUNK]: BOTH }), true)).toEqual([]);
  });

  it('RT-G03 only the boolean true turns the allowance on', () => {
    for (const value of [false, undefined, '1', 1, 'true']) {
      expect(scanWith(build({ [CHUNK]: BOTH }), value)).toHaveLength(2);
    }
  });

  it.each([
    'dist/assets/a.js',
    'dist/assets/index-RailgunView-abc.js',
    'dist/assets/RailgunView.js',
    'dist/assets/RailgunView-.js',
    'dist/assets/RailgunView-abc.mjs',
    'dist/assets/RailgunView-abc.def.js',
    'dist/assets/railgunview-abc.js',
    'dist/assets/nested/RailgunView-abc.js',
    'dist/RailgunView-abc.js',
    'dist/other/assets/RailgunView-abc.js',
    'dist/assets/RailgunSession-abc.js',
  ])('RT-G03 the flag does not excuse the markers in %s', (file) => {
    const out = scanWith(build({ [file]: BOTH }), true).join('\n');
    expect(out).toMatch(/preserved-code marker "groth16"/);
    expect(out).toMatch(/preserved-code marker "privacy-pools"/);
  });

  it('RT-G03 a marker outside the chunk still fails while the chunk is excused', () => {
    const out = scanWith(build({ [CHUNK]: BOTH, 'dist/assets/index-abc.js': BOTH }), true);
    expect(out).toHaveLength(2);
    for (const line of out) expect(line).toContain('assets/index-abc.js');
  });

  it.each([
    ['a legacy manifest marker', 'var d="GhostPay-deployment-manifest-v1"', /legacy text-manifest marker/],
    ['eval', 'eval("1")', /eval/],
    ['new Function', 'new Function("return 1")', /new Function/],
    ['innerHTML', 'el.innerHTML = x', /innerHTML/],
    ['importScripts', 'importScripts("x.js")', /importScripts/],
    ['Math.random', 'var r=Math.random()', /Math\.random/],
    ['an unknown host', 'fetch("https://tracker.example/x")', /unexpected origin/],
    ['a documentation link', 'var u="https://abitype.dev/x"', /unexpected origin/],
    ['a source map reference', '//# sourceMappingURL=x.map', /sourceMappingURL/],
  ])('RT-G03 every other rule stays active for the excused chunk: %s', (_name, content, re) => {
    const out = scanWith(build({ [CHUNK]: `${BOTH};\n${content}` }), true).join('\n');
    expect(out).toMatch(re);
    expect(out).not.toMatch(/"groth16"|"privacy-pools"/);
  });

  // The five other markers are spelled out, so that removing one from the scanner fails here as well.
  const EXCUSED = ['groth16', 'privacy-pools'];
  const OTHER_MARKERS = [
    'PIR server request failed',
    'window outside the PIR shard',
    'light client could not confirm a block hash',
    'sources disagree on the announcement set',
    'Two-server PIR scanning (research PoC',
  ];

  it('WP6-V2 the scanner knows these seven preserved-code markers', () => {
    expect(PRESERVED_CODE_MARKERS.map((m) => m.marker)).toEqual(expect.arrayContaining([...EXCUSED, ...OTHER_MARKERS]));
  });

  it.each(PRESERVED_CODE_MARKERS.map((m) => m.marker).filter((m) => !EXCUSED.includes(m)))('WP6-V2 the excused chunk still fails on the marker "%s"', (marker) => {
    const out = scanWith(build({ [CHUNK]: `${BOTH};\nthrow Error(${JSON.stringify(marker)})` }), true);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(`preserved-code marker "${marker}"`);
  });

  it('RT-G03 the command line turns the allowance on only for the flag "1" in a build that is not lean', () => {
    const flag = 'VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN';
    const profile = 'GHOSTPAY_LOCAL_BUILD_PROFILE';
    expect(scanOptionsFromEnv({ [flag]: '1' })).toEqual({ railgunView: true });
    expect(scanOptionsFromEnv({ [flag]: '1', [profile]: 'full' })).toEqual({ railgunView: true });
    expect(scanOptionsFromEnv({ [flag]: '1', [profile]: 'lean' })).toEqual({ railgunView: false });
    for (const value of [undefined, '', '0', 'true', ' 1', '1 ', 'yes']) {
      expect(scanOptionsFromEnv({ [flag]: value })).toEqual({ railgunView: false });
    }
    expect(() => scanOptionsFromEnv({ [flag]: '1', [profile]: 'Lean' })).toThrow(/GHOSTPAY_LOCAL_BUILD_PROFILE/);
  });

  it('WP6-V1 a build that records a commit for a tarball, a site or an image never gets the allowance', () => {
    const env = { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: '1', GHOSTPAY_LOCAL_BUILD_PROFILE: 'full' };
    for (const commit of ['a'.repeat(40), 'abcdef0', 'x']) {
      expect(scanOptionsFromEnv({ ...env, GP_COMMIT: commit })).toEqual({ railgunView: false });
      expect(scanOptionsFromEnv({ ...env, GP_COMMIT: commit, GHOSTPAY_PAGES_DEV: '1' })).toEqual({ railgunView: false });
    }
    expect(scanOptionsFromEnv({ ...env, GP_COMMIT: '' })).toEqual({ railgunView: true });
  });

  it.each([
    'railgun-runtime/index.html',
    'railgun-runtime/manifest.json',
    'railgun-runtime/artifacts/01x02/zkey',
    'nested/Railgun-Runtime/a.bin',
    'railgun-local.json',
    'nested/RAILGUN-LOCAL.JSON',
  ])('WP6-V1 no web build holds the runtime file %s, with or without the allowance', (file) => {
    const b = build({ [`dist/${file}`]: file.endsWith('.html') ? GOOD_HTML : '{}' });
    const expected = [`${file}: RAILGUN runtime file in the web build (it is served from its own folder and never published)`];
    expect(scan(b)).toEqual(expected);
    expect(scanWith(b, true)).toEqual(expected);
  });

  it.each([
    ['WebAssembly', 'other/01x02/a', '\0asm\x01\0\0\0'],
    ['a proving key', 'other/01x02/b', 'zkey\x01\0\0\0'],
    ['constraints', 'assets/c.bin', 'r1cs\x01\0\0\0'],
    ['a witness', 'd.txt', 'wtns\x02\0\0\0'],
  ])('WP6-V1 no web build holds %s, whatever the file is called', (_name, file, content) => {
    const b = build({ [`dist/${file}`]: content });
    const expected = [`${file}: WebAssembly or circuit file in the web build (none is part of it)`];
    expect(scan(b)).toEqual(expected);
    expect(scanWith(b, true)).toEqual(expected);
  });

  it('WP6-V1 a file with a similar name is not a runtime file', () => {
    expect(scan(build({ 'dist/railgun-runtime.txt': 'x', 'dist/my-railgun-local.json': '{}', 'dist/railgun-local.json.txt': 'x' }))).toEqual([]);
  });
});

// WP6-V2: the options above only matter if the command line passes the right ones. `npm run build` runs exactly this file
// after vite, so these cases run a byte-identical copy of it in its own app root.
describe('scan-bundle command line, RAILGUN view allowance', () => {
  const webRoot = fileURLToPath(new URL('..', import.meta.url));
  const FLAG = { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: '1' };
  const CHUNK = 'dist/assets/RailgunView-Ab_9-x.js';
  const BOTH = 'var p={protocol:"groth16"},id="privacy-pools"';

  function installed(name: string): string {
    for (const base of [join(webRoot, 'node_modules'), join(webRoot, '..', '..', 'node_modules')]) {
      if (existsSync(join(base, name))) return realpathSync(join(base, name));
    }
    throw new Error(`${name} is not installed`);
  }

  function run(files: Record<string, string>, env: Record<string, string>): { status: number | null; output: string } {
    // The script compares its own path with argv[1], so the root must not contain a symlink.
    const root = realpathSync(join(build(files).dist, '..'));
    mkdirSync(join(root, 'scripts'));
    for (const name of ['scan-bundle.mjs', 'localBuildProfile.mjs', 'stoppedProducts.mjs', 'validate-deployments.mjs']) {
      copyFileSync(join(webRoot, 'scripts', name), join(root, 'scripts', name));
    }
    mkdirSync(join(root, 'deployments'));
    mkdirSync(join(root, 'node_modules', '@ghostpay'), { recursive: true });
    for (const name of ['typescript', '@ghostpay/chain-adapters']) symlinkSync(installed(name), join(root, 'node_modules', name), 'dir');
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'scan-bundle.mjs')], { cwd: root, encoding: 'utf8', env: { PATH: process.env['PATH'], ...env } });
    return { status: r.status, output: `${r.stdout}${r.stderr}` };
  }

  it('is what the build runs first, and a refusal stops the build', () => {
    const pkg = JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    // The steps after it are pinned in buildScripts.test.ts.
    expect(pkg.scripts['postbuild']?.split(' && ')[0]).toBe('node scripts/scan-bundle.mjs');
  });

  it.each<[string, Record<string, string>]>([
    ['the flag "1" and no profile', FLAG],
    ['the flag "1" and the full profile', { ...FLAG, GHOSTPAY_LOCAL_BUILD_PROFILE: 'full' }],
  ])('WP6-V2 passes with both markers in the chunk for %s', (_name, env) => {
    const r = run({ [CHUNK]: BOTH }, env);
    expect(r.output).toMatch(/Bundle scan passed/);
    expect(r.status).toBe(0);
  }, 60_000);

  it.each<[string, Record<string, string>]>([
    ['no flag', {}],
    ['no flag in the full profile', { GHOSTPAY_LOCAL_BUILD_PROFILE: 'full' }],
    ['another flag value', { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: 'true' }],
    ['the flag in a lean build', { ...FLAG, GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean' }],
    ['the flag in a build that records a commit', { ...FLAG, GHOSTPAY_LOCAL_BUILD_PROFILE: 'full', GP_COMMIT: 'a'.repeat(40) }],
  ])('WP6-V2 fails on both markers in the chunk for %s', (_name, env) => {
    const r = run({ [CHUNK]: BOTH }, env);
    expect(r.status).toBe(1);
    expect(r.output).toMatch(/RailgunView-Ab_9-x\.js: preserved-code marker "groth16"/);
    expect(r.output).toMatch(/RailgunView-Ab_9-x\.js: preserved-code marker "privacy-pools"/);
  }, 60_000);

  it('WP6-V1 fails on a runtime file in a flagged full build', () => {
    const r = run({ [CHUNK]: BOTH, 'dist/railgun-local.json': '{}', 'dist/railgun-runtime/manifest.json': '{}' }, { ...FLAG, GHOSTPAY_LOCAL_BUILD_PROFILE: 'full' });
    expect(r.status).toBe(1);
    expect(r.output).toMatch(/railgun-local\.json: RAILGUN runtime file/);
    expect(r.output).toMatch(/railgun-runtime\/manifest\.json: RAILGUN runtime file/);
    expect(r.output).not.toMatch(/preserved-code marker/);
  }, 60_000);
});
