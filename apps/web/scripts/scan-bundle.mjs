#!/usr/bin/env node
// Post-build scan of apps/web/dist (npm run build -> postbuild). Fails the build on dynamic code, HTML injection,
// unexpected origins/hostnames, source maps, inline script/style, network APIs inside the scanner worker, or markers
// of preserved code that the lean beta does not ship.
// React DOM's own internals contain a few innerHTML / dangerouslySetInnerHTML strings; those are matched by explicit
// fingerprints below (and the application source is separately forbidden from using them, enforced by ESLint and by
// the source scan here). Anything else fails.
import ts from 'typescript';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILE_ENV, parseProfile } from './localBuildProfile.mjs';
import { parseReleaseKeys, validateDeployments } from './validate-deployments.mjs';

/** Hosts/URLs that may appear as inert string literals. None is ever fetched; each has a reason. */
export const ALLOWED_URLS = [
  { prefix: 'http://www.w3.org/2000/svg', reason: 'SVG XML namespace identifier (React DOM, QR code library)' },
  { prefix: 'http://www.w3.org/1999/xlink', reason: 'XLink XML namespace identifier (React DOM)' },
  { prefix: 'http://www.w3.org/XML/1998/namespace', reason: 'XML namespace identifier (React DOM)' },
  { prefix: 'http://www.w3.org/1998/Math/MathML', reason: 'MathML namespace identifier (React DOM)' },
  { prefix: 'https://react.dev/errors/', reason: 'React production error-decoder text in a thrown message' },
  { prefix: 'https://viem.sh', reason: 'viem error documentation link inside error message text' },
  { prefix: 'https://4byte.sourcify.dev/', reason: 'viem error hint text ("you can look up the signature here")' },
];

/**
 * Inert markup that names an origin as visible text on one static page. Matched exactly, tag included, on that page only,
 * so the same origin in a resource or any other text still fails. (Links are allowed separately, see scanHtmlDocument.)
 */
const ALLOWED_PAGE_TEXT = {
  // The guide warns that this origin is shared with the account's other Pages sites.
  'help.html': ['<code>https://djshellshoxxx.github.io</code>'],
};

/** React DOM internals that legitimately contain these substrings (name-agnostic fingerprints). */
const REACT_INNERHTML_OK = [
  /\.innerHTML=`<script><\\\/script>`/g, // React creates a <script> element through a div
  /__html[!=]==?\w+&&\(\w+\.innerHTML=\w+\)/g, // React applying the dangerouslySetInnerHTML prop (never passed by this app)
  /case`innerHTML`:/g, // prop-name switch
];

const FORBIDDEN_JS = [
  { name: 'eval', re: /(?<![.\w$])eval\s*\(/g },
  { name: 'new Function', re: /new\s+Function\s*\(/g },
  { name: 'Function()', re: /(?<![.\w$])Function\s*\(/g },
  { name: 'setTimeout/setInterval with string', re: /\bset(?:Timeout|Interval)\s*\(\s*["'`]/g },
  { name: 'document.write', re: /document\s*\.\s*write(?:ln)?\s*\(/g },
  { name: 'insertAdjacentHTML', re: /insertAdjacentHTML/g },
  { name: 'outerHTML assignment', re: /\.outerHTML\s*=(?!=)/g },
  { name: 'dangerouslySetInnerHTML prop use', re: /dangerouslySetInnerHTML\s*[:=](?!=)/g },
  { name: 'importScripts', re: /importScripts\s*\(/g },
  { name: 'Math.random outside React keys', re: /Math\.random\s*\(\s*\)(?!\.toString\(36\)\.slice\(2\))/g },
];

const WORKER_FORBIDDEN = ['fetch(', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'importScripts', 'navigator.serviceWorker'];

/**
 * Release boundary of the lean beta (audit L8-04): fixed strings from preserved code that is not shipped. One import of a
 * preserved factory (ESLint also forbids those in apps/web) would pull its module, and with it the marker, into the bundle.
 */
export const PRESERVED_CODE_MARKERS = [
  { marker: 'PIR server request failed', reason: '@ghostpay/pir-two-server client' },
  { marker: 'window outside the PIR shard', reason: '@ghostpay/scan-source createPir2Source / createScanSource' },
  { marker: 'light client could not confirm a block hash', reason: '@ghostpay/scan-source createLightSource' },
  { marker: 'sources disagree on the announcement set', reason: '@ghostpay/scan-source createQuorumSource' },
  { marker: 'Two-server PIR scanning (research PoC', reason: '@ghostpay/scan-source SCAN_MODE_CLAIMS / describeScanMode' },
  { marker: 'groth16', reason: 'zero-knowledge pool prover' },
  { marker: 'privacy-pools', reason: '@ghostpay/external-pools exit route' },
];

/**
 * The one exception (GP-1230-S8-RAILGUN, see apps/web/DEVIATIONS.md): the settlement packages name the proof system and
 * the other provider families, so the lazy view chunk of an opt-in full build may hold these two markers. Nothing else
 * in that chunk is excused, and no other file is.
 */
const RAILGUN_VIEW_CHUNK = /^assets\/RailgunView-[A-Za-z0-9_-]+\.js$/;
const RAILGUN_VIEW_MARKERS = new Set(['groth16', 'privacy-pools']);

/**
 * GP-1230-S8-RAILGUN, T15: the runtime (GPL-3.0 code and circuit files) and its loopback config are served from their own
 * folder on the user's machine. No web build holds them, in any profile, with or without the exception above. The same rule
 * is in scripts/release/verify-paused-exclusions.mjs and scripts/pages/verify-pages-site.mjs, which only see lean builds.
 */
const RAILGUN_LOCAL_ONLY = /(?:^|\/)(?:railgun-runtime\/|railgun-local\.json$)/i;
/** First four bytes of WebAssembly, proving key, constraint and witness files: the circuit files under any other name. */
const CIRCUIT_MAGIC = new Set(['\0asm', 'zkey', 'r1cs', 'wtns']);

/**
 * Options for the command line run: the exception needs the view flag set to exactly "1", a build that is not lean, and
 * no recorded commit. scripts/release-build.sh always exports GP_COMMIT, so no release tarball gets the exception.
 */
export function scanOptionsFromEnv(env) {
  const lean = parseProfile(env[PROFILE_ENV]) === 'lean';
  const recordsCommit = (env['GP_COMMIT'] ?? '') !== '';
  return { railgunView: env['VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN'] === '1' && !lean && !recordsCommit };
}

/**
 * Legacy text-manifest scheme (SEC-14 / D-09): sha256/ed25519 text signatures under this domain, and unsigned-dev
 * acceptance on testnets. The app trusts only bundled, release-signed manifests; neither string may reach any build.
 */
const LEGACY_MANIFEST_MARKERS = [
  // The acceptance-path warning itself; the views' generic "UNSIGNED DEV MANIFEST: testnet only." label is display text.
  { marker: 'no release key is pinned, so this deployment manifest is not authenticated', reason: 'unsigned-dev manifest acceptance (chain-adapters UNSIGNED_DEV_WARNING)' },
  { marker: 'GhostPay-deployment-manifest-v1', reason: 'legacy text-manifest signing domain (chain-adapters MANIFEST_SIGNING_DOMAIN)' },
];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function countMatches(text, re) {
  return [...text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))].length;
}

function scanInnerHtml(text, label, problems) {
  const all = countMatches(text, /\.innerHTML\s*=(?!=)/g);
  let allowed = 0;
  for (const fp of REACT_INNERHTML_OK.slice(0, 2)) allowed += countMatches(text, fp);
  if (all > allowed) problems.push(`${label}: ${String(all - allowed)} innerHTML assignment(s) outside the known React DOM fingerprints`);
}

// The configured Pages origin is data for a same-origin comparison, never an egress destination.
// Check the compiled syntax at each occurrence; another use of the identical URL must still fail.
function approvedComparisons(text, origin) {
  const file = ts.createSourceFile('bundle.js', text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const positions = new Set();
  const check = (property, literal) => {
    if (ts.isPropertyAccessExpression(property) && ts.isIdentifier(property.expression) &&
        property.expression.text === 'globalThis' && property.name.text === 'origin' &&
        ts.isStringLiteralLike(literal) && literal.text === origin) positions.add(literal.getStart(file) + 1);
  };
  const visit = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      check(node.left, node.right);
      check(node.right, node.left);
    }
    ts.forEachChild(node, visit);
  };
  if (file.parseDiagnostics.length === 0) visit(file);
  return positions;
}

function scanHosts(text, label, problems, approvedOrigin) {
  let comparisons;
  for (const m of text.matchAll(/\b(?:https?|wss?):\/\/([A-Za-z0-9][A-Za-z0-9.-]*)?[^\s"'`<>)\\]*/g)) {
    const full = m[0];
    if (m[1] === undefined) continue; // a bare "https://" scheme literal used for prefix checks
    if (full === approvedOrigin && /\.m?js$/.test(label)) {
      comparisons ??= approvedComparisons(text, approvedOrigin);
      if (comparisons.has(m.index)) continue;
    }
    if (!ALLOWED_URLS.some((a) => full.startsWith(a.prefix))) problems.push(`${label}: unexpected origin or hostname "${full.slice(0, 80)}"`);
  }
}

/** Inline-code, remote-resource and CSP/referrer checks for one emitted HTML document. */
function scanHtmlDocument(html, label, problems) {
  // Visit every script start tag. An HTML parser ends a script element at `</script` followed by whitespace, `/`
  // or `>` (any case), so the end tag may carry whitespace or junk attributes; an element with no end tag runs to
  // the end of the document. Neither form may escape the inline-code checks.
  const scriptStart = /<script\b([^>]*)>/gi;
  const scriptEnd = /<\/script(?=[\s/>])[^>]*>/gi;
  for (let start = scriptStart.exec(html); start !== null; start = scriptStart.exec(html)) {
    const attrs = start[1];
    scriptEnd.lastIndex = scriptStart.lastIndex;
    const end = scriptEnd.exec(html);
    const body = html.slice(scriptStart.lastIndex, end === null ? html.length : end.index);
    if (end === null) problems.push(`${label}: unterminated <script>`);
    if (!/\bsrc\s*=/.test(attrs)) problems.push(`${label}: inline <script>`);
    else if (body.trim() !== '') problems.push(`${label}: script with both src and inline body`);
    if (/\bsrc\s*=\s*["']?(?:https?:)?\/\//.test(attrs)) problems.push(`${label}: remote script`);
    if (end === null) break;
    scriptStart.lastIndex = scriptEnd.lastIndex;
  }
  if (/<style\b/i.test(html)) problems.push(`${label}: inline <style>`);
  if (/\sstyle\s*=/i.test(html)) problems.push(`${label}: inline style attribute`);
  if (/\son[a-z]+\s*=/i.test(html)) problems.push(`${label}: inline event handler attribute`);
  if (/<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i.test(html)) problems.push(`${label}: remote <link>`);
  if (!/http-equiv="Content-Security-Policy"/.test(html)) problems.push(`${label}: meta CSP missing`);
  if (!/name="referrer"\s+content="no-referrer"/.test(html)) problems.push(`${label}: meta referrer no-referrer missing`);
  if (/script-src[^;"]*'unsafe-(?:inline|eval)'/.test(html)) problems.push(`${label}: CSP allows unsafe-inline/eval scripts`);
  if (/style-src[^;"]*'unsafe-inline'/.test(html)) problems.push(`${label}: CSP allows unsafe-inline styles`);
  // The app entry is strict: only ALLOWED_URLS may appear. Static pages (help, privacy) may also link out with plain
  // https <a href> navigation. Only that href value and the exact ALLOWED_PAGE_TEXT are masked, so any other lowercase
  // http(s) or ws(s) URL that scanHosts recognizes (img/script/link source, text, http: links) still fails.
  let scanned = html;
  if (label !== 'index.html') {
    for (const text of ALLOWED_PAGE_TEXT[label] ?? []) scanned = scanned.replaceAll(text, '<code></code>');
    scanned = scanned.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])https:\/\/[^"'<>\s]*\2/gi, '$1$2#$2');
  }
  scanHosts(scanned, label, problems);
}

/**
 * Scan a source file for forbidden sinks using the TypeScript AST, so comment-like text inside strings, templates,
 * regular expressions or JSX cannot erase adjacent executable sinks. This checks syntax, not alias/data flow.
 * Fails closed: a file that does not parse is reported.
 * @returns Problem kinds found, e.g. `dangerouslySetInnerHTML`, `innerHTML/outerHTML assignment`, `eval/new Function`.
 */
export function scanSourceSinks(text, fileName) {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ESNext, true, kind);
  const found = new Set();
  if (sf.parseDiagnostics.length > 0) found.add('could not be parsed');
  const calleeIdent = (e) => {
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) return calleeIdent(e.right);
    return ts.isIdentifier(e) ? e.text : undefined;
  };
  const visit = (n) => {
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === 'dangerouslySetInnerHTML') found.add('dangerouslySetInnerHTML');
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const l = n.left;
      const name = ts.isPropertyAccessExpression(l) ? l.name.text : ts.isElementAccessExpression(l) && ts.isStringLiteralLike(l.argumentExpression) ? l.argumentExpression.text : undefined;
      if (name === 'innerHTML' || name === 'outerHTML') found.add('innerHTML/outerHTML assignment');
    }
    if (ts.isCallExpression(n) && calleeIdent(n.expression) === 'eval') found.add('eval/new Function');
    if (ts.isNewExpression(n) && calleeIdent(n.expression) === 'Function') found.add('eval/new Function');
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...found];
}

/**
 * Vite builds its whole `import.meta.env` object as `{BASE_URL, MODE, DEV, PROD, SSR, ...every VITE_* value}`.
 * Any source that passes, spreads or indexes `import.meta.env` (instead of reading one dotted name) makes that object
 * appear in the emitted bundle together with every `VITE_*` value, whether or not the build sets any. The four fixed
 * keys are the fingerprint: all of BASE_URL, MODE, DEV and PROD as object keys within one short window, in any order,
 * quoted or not (minified `{BASE_URL:"./",DEV:!1,...}` or unminified `{"BASE_URL":"/",...}`). Individual
 * `VITE_*` names are deliberately not banned: a legitimate object such as `{VITE_EMBED_IFRAME:...}` is one named value.
 */
const ENV_OBJECT_KEY = /(?<![\w$.])["'`]?MODE["'`]?\s*:/g;
const ENV_OBJECT_WINDOW = 400;
export function hasViteEnvObject(text) {
  for (const m of text.matchAll(ENV_OBJECT_KEY)) {
    const around = text.slice(Math.max(0, m.index - ENV_OBJECT_WINDOW), m.index + ENV_OBJECT_WINDOW);
    if ((/(?<![\w$.])["'`]?BASE_URL["'`]?\s*:/.test(around)) && (/(?<![\w$.])["'`]?DEV["'`]?\s*:/.test(around))
      && (/(?<![\w$.])["'`]?PROD["'`]?\s*:/.test(around))) return true;
  }
  return false;
}

/** Scans a built `dist` directory (and optionally the app source tree) and returns a list of problems. */
export function scanBundle(distDir, srcDir, viteConfigPath, approvedOrigin, options = {}) {
  const problems = [];
  if (!existsSync(distDir)) return [`dist directory not found: ${distDir}`];
  const files = walk(distDir);
  const rel = (f) => relative(distDir, f).split(sep).join('/');

  for (const f of files) {
    const r = rel(f);
    if (r.endsWith('.map')) problems.push(`${r}: source map emitted`);
    if (RAILGUN_LOCAL_ONLY.test(r)) problems.push(`${r}: RAILGUN runtime file in the web build (it is served from its own folder and never published)`);
    if (CIRCUIT_MAGIC.has(readFileSync(f).toString('latin1', 0, 4))) problems.push(`${r}: WebAssembly or circuit file in the web build (none is part of it)`);
    if (/\.(js|mjs|html)$/.test(r) && hasViteEnvObject(readFileSync(f, 'utf8'))) {
      problems.push(`${r}: Vite import.meta.env object inlined (a source passes or indexes the whole env, leaking every VITE_* value)`);
    }
    if (/\.(js|mjs|css)$/.test(r)) {
      const text = readFileSync(f, 'utf8');
      if (/sourceMappingURL/.test(text)) problems.push(`${r}: sourceMappingURL reference`);
      scanHosts(text, r, problems, approvedOrigin);
      if (r.endsWith('.css')) {
        if (/@import/.test(text)) problems.push(`${r}: @import in CSS`);
        if (/url\(\s*["']?(?:https?:)?\/\//.test(text)) problems.push(`${r}: remote url() in CSS`);
        if (/font-face/.test(text)) problems.push(`${r}: @font-face present (no remote fonts allowed)`);
      } else {
        for (const { name, re } of FORBIDDEN_JS) {
          const n = countMatches(text, re);
          if (n > 0) problems.push(`${r}: ${name} (${String(n)} occurrence${n === 1 ? '' : 's'})`);
        }
        scanInnerHtml(text, r, problems);
        for (const { marker, reason } of PRESERVED_CODE_MARKERS) {
          if (options.railgunView === true && RAILGUN_VIEW_MARKERS.has(marker) && RAILGUN_VIEW_CHUNK.test(r)) continue;
          if (text.includes(marker)) problems.push(`${r}: preserved-code marker "${marker}" (${reason}) is not part of the lean beta`);
        }
        for (const { marker, reason } of LEGACY_MANIFEST_MARKERS) {
          if (text.includes(marker)) problems.push(`${r}: legacy text-manifest marker "${marker}" (${reason}) must not ship`);
        }
        if (/worker/i.test(r)) {
          for (const w of WORKER_FORBIDDEN) if (text.includes(w)) problems.push(`${r}: scanner worker contains network API "${w}"`);
        }
      }
    }
  }

  // Every emitted HTML document: index.html, help.html, privacy.html and any other page.
  if (!existsSync(join(distDir, 'index.html'))) problems.push('index.html missing');
  for (const f of files) {
    const r = rel(f);
    if (/\.html?$/i.test(r)) scanHtmlDocument(readFileSync(f, 'utf8'), r, problems);
  }

  const headersPath = join(distDir, '_headers');
  if (!existsSync(headersPath)) problems.push('_headers missing');
  else {
    const h = readFileSync(headersPath, 'utf8');
    for (const need of ["default-src 'self'", "script-src 'self'", "object-src 'none'", "frame-ancestors 'none'", 'Referrer-Policy: no-referrer', 'X-Content-Type-Options: nosniff', 'Permissions-Policy']) {
      if (!h.includes(need)) problems.push(`_headers: missing ${need}`);
    }
    if (/'unsafe-(?:inline|eval)'/.test(h)) problems.push('_headers: unsafe-inline/eval in CSP');
  }

  if (existsSync(join(distDir, 'deployments'))) {
    for (const f of walk(join(distDir, 'deployments'))) {
      if (/\.json$/i.test(f)) problems.push(`deployments/${relative(join(distDir, 'deployments'), f)}: a manifest is shipped (none may be)`);
    }
  }

  if (viteConfigPath !== undefined && existsSync(viteConfigPath)) {
    const cfg = readFileSync(viteConfigPath, 'utf8');
    if (/sourcemap\s*:\s*(?:true|['"](?:inline|hidden)['"])/.test(cfg)) problems.push('vite.config: build.sourcemap is enabled');
  }

  if (srcDir !== undefined && existsSync(srcDir)) {
    for (const f of walk(srcDir)) {
      const r = relative(srcDir, f).split(sep).join('/');
      if (!/\.(ts|tsx)$/.test(r) || /\.test\.|\/test\//.test(r)) continue;
      for (const kind of scanSourceSinks(readFileSync(f, 'utf8'), r)) problems.push(`src/${r}: ${kind}`);
    }
  }
  return problems;
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const deploymentDir = process.env['GHOSTPAY_DEPLOYMENTS_DIR'] === undefined
    ? join(root, 'deployments')
    : resolve(process.env['GHOSTPAY_DEPLOYMENTS_DIR']);
  const deploymentProblems = await validateDeployments(deploymentDir, parseReleaseKeys(process.env['GHOSTPAY_RELEASE_PUBKEYS']));
  if (deploymentProblems.length > 0) {
    console.error('Deployment manifest scan FAILED:');
    for (const p of deploymentProblems) console.error(` - ${p}`);
    process.exit(1);
  }
  const problems = scanBundle(join(root, 'dist'), join(root, 'src'), join(root, 'vite.config.ts'), process.env['VITE_GHOSTPAY_PAGES_ORIGIN'], scanOptionsFromEnv(process.env));
  if (problems.length > 0) {
    console.error('Bundle scan FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  const files = walk(join(root, 'dist'));
  console.log(`Bundle scan passed: ${String(files.length)} files; bundled deployment source validated; no dynamic code, unexpected origins, source maps, or loose deployment JSON.`);
}
