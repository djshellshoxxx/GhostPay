#!/usr/bin/env node
// GitHub Pages static-site verifier for the lean GhostPay EVM build (scripts/pages/build-pages.sh).
//
// Independent of the Vite plugins that produced the site: it re-checks the published directory itself, so a broken or
// bypassed build plugin cannot silently publish an unsafe artifact. Checks (each failure is reported, none is skipped):
//   - only regular files with an allowlisted extension (GitHub Pages derives Content-Type from the extension);
//   - no source maps, no `_headers` (Pages ignores it; shipping it would suggest protection that does not exist);
//   - every HTML entry carries the meta CSP with `script-src 'self'`, no inline <script> body, no inline handler, and
//     only relative same-site references (the site is served under /<repo>/, so absolute paths would break);
//   - no secret-shaped strings, no public anvil development keys, no RPC provider URLs with embedded API keys;
//   - the lean module report names only supported EVM modules (no relayer service, BTC, Solana, TRON, policy, pools,
//     Node built-ins), and has worker evidence;
//   - every bundled deployment manifest is for a known EVM *testnet*; a mainnet chain id fails closed;
//   - index.html carries the mirror banner (ADR-0015: a Pages instance is a labelled, degraded mirror).
// Usage: node scripts/pages/verify-pages-site.mjs <site dir> <lean report json> [--expect-commit <sha>]
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** EVM testnets the app knows (packages/chain-adapters/src/config/chains.ts, `testnet: true`). 84532 also backs devnet. */
export const TESTNET_CHAIN_IDS = Object.freeze([11155111, 84532, 11155420, 421614, 80002, 97, 43113]);

/** Extensions GitHub Pages serves with a correct, non-executable-by-sniffing MIME type for this site. */
export const ALLOWED_EXTENSIONS = Object.freeze(['.html', '.js', '.css', '.svg', '.json', '.woff2', '.txt', '.png', '.ico']);

/** Files that must never be published to Pages. */
const FORBIDDEN_NAMES = new Set(['_headers', '_redirects', 'ghostpay-lean-build.json']);

/** Public anvil/hardhat development private keys (world-known; their presence means test code leaked into the site). */
const ANVIL_DEV_KEYS = [
  'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
];

/** Secret-shaped patterns. Each must be specific enough not to match curve constants or bytecode hashes. */
const SECRET_PATTERNS = [
  // `[ ]` keeps this pattern from matching scripts/scan-secrets.sh's own committed-key grep.
  { name: 'PEM private key', re: /-----BEGIN [A-Z ]*PRIVATE[ ]KEY-----/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/ },
  { name: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'OpenAI/Anthropic-style API key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: 'RPC URL with an embedded project key', re: /(?:infura\.io\/v3\/|alchemy\.com\/v2\/|quiknode\.pro\/|ankr\.com\/[a-z_]+\/)[0-9A-Za-z_-]{16,}/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

/** GP-1230-S8-RAILGUN, T15: the runtime and its loopback config are local only (mirrors verify-paused-exclusions.mjs). */
const RAILGUN_LOCAL_ONLY = /(?:^|\/)(?:railgun-runtime\/|railgun-local\.json$)/i;

/** Module paths that must never be rendered into the Pages bundle. */
// GPL-3.0 prover dependencies stay out of every published build until the owner's GPL distribution decision (THIRD_PARTY.md section 7).
const EXCLUDED_MODULE = /(?:^|\/)(?:apps\/relayer\/|tools\/railgun-[^/]+\/|src\/features\/(?:btc|solana|tron|policy|railgun|privacypools|future)\/|(?:packages|node_modules\/@ghostpay)\/(?:btc-silent-payments|btc-family|btc-payjoin|chain-evm-extra|chain-solana|chain-tron|solana-stealth|tron-adapter|policy-scheme|payer-hiding-contracts|pool-[^/]+|external-pools(?:-[^/]+)?|settlement-[^/]+|pir-[^/]+|payer-sponsor|pool-relayer|merchant-billing|merchant-hooks|confidential-amounts|confidential-contracts)\/|node_modules\/(?:\.pnpm\/)?(?:@zama-fhe|@fhevm|@railgun-community|@0xbow|@zk-kit|tfhe|node-tfhe|tkms|fhevm(?:js)?|snarkjs|ffjavascript|wasmcurves|wasmbuilder|fastfile|r1csfile|poseidon-lite|circomlib|@iden3\/(?:binfileutils|bigarray))(?:\/|[@+])|node_modules\/\.pnpm\/(?:@zama-fhe|@fhevm|@railgun-community|@0xbow|@zk-kit|@iden3)\+(?:[^/]*)\/)|^(?:browser-external:)?node:/i;

/** Canonicalizes a bundler module id before matching exclusions (mirrors verify-paused-exclusions.mjs). */
function normalizeModuleId(id) {
  let clean = id.replace(/^(?:\0|virtual:)+/, '').split(/[?#]/)[0];
  if (/^file:/i.test(clean)) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      clean = clean.replace(/^file:\/{0,2}/i, '');
      try {
        clean = decodeURIComponent(clean);
      } catch {
        // Keep raw if percent-encoding is malformed; segment checks still run on normalized slashes.
      }
    }
  }
  clean = clean.replaceAll('\\', '/');
  if (/^(?:browser-external:)?node:/i.test(clean)) return clean;
  const normalized = posix.normalize(clean.startsWith('/') ? clean : `/${clean}`);
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function walk(dir, root, out, problems) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = relative(root, full).split(sep).join('/');
    const st = lstatSync(full);
    if (st.isSymbolicLink()) problems.push(`${rel}: symlink (refused)`);
    else if (st.isDirectory()) walk(full, root, out, problems);
    else if (st.isFile()) out.push(rel);
    else problems.push(`${rel}: special file (refused)`);
  }
  return out;
}

function extOf(rel) {
  const base = rel.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

/**
 * Deterministic HTML scanner (no regex stripping). Follows the HTML tokenizer where it matters for this gate:
 * a comment is `<!--` ... `-->` or `--!>` (`<!-->` and `<!--->` are empty comments); a script element ends at
 * `</script` followed by whitespace, `/` or `>` (case-insensitive). Comments are removed in ONE left-to-right pass,
 * so removed text can never re-form a `<!--`. Anything unterminated stays "live" (checked) and is reported: fail closed.
 */
export function scanHtml(html) {
  const problems = [];
  const scripts = [];
  let live = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { live += html.slice(i); break; }
    live += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const j = lt + 4;
      let end = -1;
      if (html[j] === '>') end = j + 1;
      else if (html.startsWith('->', j)) end = j + 2;
      else {
        const a = html.indexOf('-->', j);
        const b = html.indexOf('--!>', j);
        if (a !== -1 && (b === -1 || a < b)) end = a + 3;
        else if (b !== -1) end = b + 4;
      }
      if (end === -1) { problems.push('unterminated HTML comment'); live += html.slice(lt); break; }
      i = end;
      continue;
    }
    if (/^<script[\s/>]/i.test(html.slice(lt, lt + 8))) {
      let k = lt + 7;
      let quote = '';
      let prev = '';
      for (; k < html.length; k++) {
        const ch = html[k];
        if (quote !== '') { if (ch === quote) { quote = ''; prev = ''; } continue; }
        if ((ch === '"' || ch === "'") && prev === '=') { quote = ch; continue; }
        if (ch === '>') break;
        if (!/\s/.test(ch)) prev = ch;
      }
      if (k >= html.length) { problems.push('unterminated <script> tag'); live += html.slice(lt); break; }
      const attrs = html.slice(lt + 7, k);
      const bodyStart = k + 1;
      const endRe = /<\/script(?=[\s/>])/gi;
      endRe.lastIndex = bodyStart;
      const em = endRe.exec(html);
      if (em === null) {
        problems.push('unterminated <script> element');
        scripts.push({ attrs, body: html.slice(bodyStart) });
        live += html.slice(lt);
        break;
      }
      const gt = html.indexOf('>', em.index);
      const stop = gt === -1 ? html.length : gt + 1;
      scripts.push({ attrs, body: html.slice(bodyStart, em.index) });
      live += html.slice(lt, stop);
      i = stop;
      continue;
    }
    live += '<';
    i = lt + 1;
  }
  return { live, scripts, problems };
}

function decodeHtmlRefs(raw) {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&');
}

/** HTML whitespace. JavaScript `\s` also matches characters such as U+00A0, which a browser reads as part of a name or value. */
const HTML_SPACE = /[\t\n\f\r ]/;

/**
 * Reads the attributes of the start tag whose name ends at `i`, following the HTML tokenizer: lowercase names, the
 * first of a repeated name wins, values are not trimmed. Returns null when the document ends inside the tag, which a
 * browser drops. Every pass of the outer loop consumes input, so malformed markup cannot stall it.
 */
function readTagAttrs(html, i) {
  const attrs = new Map();
  const n = html.length;
  const until = (stop) => { const from = i; while (i < n && !stop(html[i])) i++; return html.slice(from, i); };
  const skipSpace = () => until((ch) => !HTML_SPACE.test(ch));
  while (i < n) {
    until((ch) => !HTML_SPACE.test(ch) && ch !== '/');
    if (i >= n) return null;
    if (html[i] === '>') return { attrs, end: i + 1 };
    // A leading `=` belongs to the name.
    const first = html[i++];
    const name = (first + until((ch) => HTML_SPACE.test(ch) || ch === '/' || ch === '>' || ch === '=')).toLowerCase();
    let value = '';
    skipSpace();
    if (html[i] === '=') {
      i++;
      skipSpace();
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        i++;
        value = until((ch) => ch === quote);
        i++;
      } else value = until((ch) => HTML_SPACE.test(ch) || ch === '>');
    }
    if (!attrs.has(name)) attrs.set(name, value);
  }
  return null;
}

function parseCspDirectives(policy) {
  const dirs = new Map();
  for (const part of policy.split(';')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const [rawName, ...values] = trimmed.split(/\s+/);
    const name = (rawName ?? '').toLowerCase();
    if (name !== '' && !dirs.has(name)) dirs.set(name, values.join(' '));
  }
  return dirs;
}

function checkRef(rel, rawRef, isAnchor, problems) {
  // HTML strips leading/trailing ASCII whitespace and ignores ASCII tab/CR/LF inside URLs before scheme parsing.
  const ref = decodeHtmlRefs(rawRef).replace(/[\t\r\n]/g, '').trim();
  if (ref === '' || ref.startsWith('#')) return;
  if (ref.includes('\\')) {
    problems.push(`${rel}: non-relative reference "${ref.slice(0, 80)}"`);
    return;
  }
  if (/^(?:https?:)?\/\//i.test(ref) || ref.startsWith('/')) {
    if (!(isAnchor && /^https:\/\//i.test(ref))) problems.push(`${rel}: non-relative reference "${ref.slice(0, 80)}"`);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(ref) && !/^mailto:/i.test(ref)) {
    problems.push(`${rel}: reference with scheme "${ref.slice(0, 40)}"`);
  }
}

/** Every src/href in an HTML document must be a relative same-site path (no scheme, no leading slash, no `//`). */
export function checkHtml(rel, html) {
  const problems = [];
  // Comments are inert HTML: do not accept a commented CSP or reject commented-out tags.
  const scan = scanHtml(html);
  const liveHtml = scan.live;
  for (const msg of scan.problems) problems.push(`${rel}: ${msg}`);

  const cspPolicies = [];
  let sawOnHandler = false;
  const tagRe = /<([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])/gi;
  for (let tm = tagRe.exec(liveHtml); tm !== null; tm = tagRe.exec(liveHtml)) {
    const tag = tm[1].toLowerCase();
    const parsed = readTagAttrs(liveHtml, tagRe.lastIndex);
    if (parsed === null) {
      problems.push(`${rel}: unterminated <${tag}> tag`);
      break;
    }
    tagRe.lastIndex = parsed.end;
    const attrs = parsed.attrs;
    for (const attrName of attrs.keys()) {
      if (/^on[a-z]+$/.test(attrName) && !sawOnHandler) {
        sawOnHandler = true;
        problems.push(`${rel}: inline event handler attribute`);
      }
    }
    if (tag === 'iframe' && attrs.has('srcdoc')) {
      problems.push(`${rel}: iframe srcdoc attribute is not allowed`);
    }
    if (tag === 'meta') {
      const equiv = (attrs.get('http-equiv') ?? '').toLowerCase();
      if (equiv === 'content-security-policy') {
        const content = attrs.get('content');
        if (content !== undefined) cspPolicies.push(decodeHtmlRefs(content));
      } else if (equiv.trim() === 'refresh') {
        const content = decodeHtmlRefs(attrs.get('content') ?? '');
        const urlMatch = /;\s*url\s*=\s*(?:"([^"]*)"|'([^']*)'|(.*))/i.exec(content);
        if (urlMatch !== null) checkRef(rel, urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? '', false, problems);
        else problems.push(`${rel}: meta http-equiv=refresh is not allowed`);
      }
    }
    const isAnchor = tag === 'a';
    for (const attr of ['src', 'href', 'xlink:href', 'poster', 'formaction', 'action', 'data']) {
      const val = attrs.get(attr);
      if (val !== undefined) checkRef(rel, val, isAnchor && attr === 'href', problems);
    }
    const srcset = attrs.get('srcset');
    if (srcset !== undefined) {
      for (const candidate of srcset.split(',')) {
        const url = candidate.trim().split(/\s+/)[0] ?? '';
        if (url !== '') checkRef(rel, url, false, problems);
      }
    }
    if (isAnchor && (attrs.get('target') ?? '').trim().toLowerCase() === '_blank') {
      const relTokens = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
      if (!relTokens.includes('noopener')) problems.push(`${rel}: target=_blank link without rel=noopener`);
    }
  }

  if (cspPolicies.length === 0) problems.push(`${rel}: missing meta Content-Security-Policy`);
  for (const policy of cspPolicies) {
    const dirs = parseCspDirectives(policy);
    for (const [name, expected] of [['default-src', "'self'"], ['object-src', "'none'"], ['base-uri', "'none'"]]) {
      if (dirs.get(name) !== expected) problems.push(`${rel}: CSP lacks exact ${name} ${expected}`);
    }
    // The app entry runs same-origin modules only; static help pages run no script at all.
    const scriptSrc = dirs.get('script-src');
    if (scriptSrc !== "'self'" && scriptSrc !== "'none'") {
      problems.push(`${rel}: CSP script-src must be exactly 'self' or 'none'`);
    }
    // In CSP3 script-src-elem overrides script-src when present.
    const scriptSrcElem = dirs.get('script-src-elem');
    if (scriptSrcElem !== undefined && scriptSrcElem !== "'self'" && scriptSrcElem !== "'none'") {
      problems.push(`${rel}: CSP script-src-elem must be exactly 'self' or 'none'`);
    }
  }
  for (const sc of scan.scripts) {
    if (!readTagAttrs(`${sc.attrs}>`, 0)?.attrs.has('src')) problems.push(`${rel}: inline <script> without src`);
    else if (sc.body.trim() !== '') problems.push(`${rel}: <script src> with an inline body`);
  }
  if (!sawOnHandler && /\son[a-z]+\s*=/i.test(liveHtml)) problems.push(`${rel}: inline event handler attribute`);
  if (/<base\b/i.test(liveHtml)) problems.push(`${rel}: <base> element (breaks relative references)`);
  return problems;
}

export function checkText(rel, text) {
  const problems = [];
  const lower = text.toLowerCase();
  for (const key of ANVIL_DEV_KEYS) if (lower.includes(key)) problems.push(`${rel}: contains a public anvil development private key`);
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) problems.push(`${rel}: secret-shaped string (${p.name})`);
  return problems;
}

/** Validates the lean module report written by apps/web/scripts/localBuildProfile.mjs. */
export function checkLeanReport(report) {
  const problems = [];
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return ['lean report is not an object'];
  if (report.format !== 'ghostpay-lean-build/1') problems.push('lean report has an unexpected format');
  if (report.profile !== 'lean') problems.push('site was not built with the lean profile');
  if (Object.hasOwn(report, 'exclusionTestOverride')) {
    const flags = Array.isArray(report.exclusionTestOverride) ? report.exclusionTestOverride.map(String).join(', ') : 'malformed marker';
    problems.push(`lean report was built with exclusionTestOverride admitting stopped-product activation flag(s): ${flags}`);
  }
  if (Object.hasOwn(report, 'publicCopied') && !Array.isArray(report.publicCopied)) {
    problems.push('lean report publicCopied is not a list');
  }
  if (!Array.isArray(report.chunks) || report.chunks.length === 0) problems.push('lean report has no application chunks');
  if (!Array.isArray(report.workers) || report.workers.length === 0) problems.push('lean report has no worker evidence');
  const groups = (Array.isArray(report.chunks) ? report.chunks : []).map((chunk) => ({ chunk, worker: false }));
  if (Array.isArray(report.workers)) {
    report.workers.forEach((w, i) => {
      if (w === null || typeof w !== 'object' || !Array.isArray(w.chunks) || w.chunks.length === 0) {
        problems.push(`lean report worker ${String(i)} has no chunks`);
      } else {
        for (const chunk of w.chunks) groups.push({ chunk, worker: true });
      }
    });
  }
  let appModules = 0;
  let workerModules = 0;
  for (const { chunk, worker } of groups) {
    if (chunk === null || typeof chunk !== 'object' || !Array.isArray(chunk.modules) || chunk.modules.length === 0) {
      problems.push(`lean report chunk ${String(chunk?.fileName)} has no module list`);
      continue;
    }
    for (const m of chunk.modules) {
      const id = typeof m?.id === 'string' ? m.id.replaceAll('\\', '/') : '';
      if (id === '') {
        problems.push(`lean report chunk ${String(chunk?.fileName)} has a module without id`);
        continue;
      }
      if (typeof m.renderedLength !== 'number' || !Number.isFinite(m.renderedLength) || m.renderedLength < 0) {
        problems.push(`lean report module ${id} has a missing or malformed renderedLength`);
        continue;
      }
      if (m.renderedLength > 0) {
        if (worker) workerModules += 1;
        else appModules += 1;
      }
      // Keep both interpretations because a path component can itself contain a raw # or ?.
      if (m.renderedLength > 0 && (EXCLUDED_MODULE.test(id) || EXCLUDED_MODULE.test(normalizeModuleId(id)))) {
        problems.push(`excluded module rendered into the site: ${id}`);
      }
    }
  }
  if (Array.isArray(report.chunks) && report.chunks.length > 0 && appModules === 0) {
    problems.push('lean report has no rendered application module evidence');
  }
  if (Array.isArray(report.workers) && report.workers.length > 0 && workerModules === 0) {
    problems.push('lean report has no rendered Worker module evidence');
  }
  return problems;
}

/** Bundled manifests (build-info.json lists only their digest), checked by chain id via the deployments directory. */
export function checkManifestDir(files) {
  const problems = [];
  const chainIds = [];
  for (const name of files) {
    const m = /^([1-9][0-9]{0,15})\.json$/.exec(name);
    if (m === null) continue;
    const id = Number(m[1]);
    chainIds.push(id);
    if (!TESTNET_CHAIN_IDS.includes(id)) problems.push(`deployment manifest ${name}: chain ${String(id)} is not an approved EVM testnet (Pages builds never enable mainnet payments)`);
  }
  return { problems, chainIds: chainIds.sort((a, b) => a - b) };
}

export function verifySite(siteDir, leanReport, o = {}) {
  const problems = [];
  const root = resolve(siteDir);
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch (e) {
    return { problems: [`cannot inspect site directory ${siteDir}: ${e instanceof Error ? e.message : String(e)}`], files: [] };
  }
  if (rootStat.isSymbolicLink()) {
    return { problems: [`site directory is a symlink (refused): ${siteDir}`], files: [] };
  }
  if (!rootStat.isDirectory()) {
    return { problems: [`site directory is not a directory: ${siteDir}`], files: [] };
  }
  const files = walk(root, root, [], problems);
  if (!files.includes('index.html')) problems.push('index.html missing');
  if (!files.includes('.nojekyll')) problems.push('.nojekyll missing (Jekyll would drop files that start with _)');
  if (!files.includes('build-info.json')) problems.push('build-info.json missing');
  // ADR-0015 item 5: a GitHub Pages instance must say it is a mirror and what it can and cannot do.
  if (files.includes('index.html') && !/<aside class="gp-pages-mirror" aria-label="GitHub Pages mirror notice" id="gp-pages-mirror" lang="en" dir="ltr"><p>/.test(readFileSync(join(root, 'index.html'), 'utf8'))) {
    problems.push('index.html: GitHub Pages mirror banner missing');
  }
  for (const rel of files) {
    const name = rel.split('/').pop() ?? '';
    if (FORBIDDEN_NAMES.has(name)) problems.push(`${rel}: must not be published on Pages`);
    if (RAILGUN_LOCAL_ONLY.test(rel)) problems.push(`${rel}: RAILGUN runtime file must not be published`);
    if (rel.endsWith('.map')) problems.push(`${rel}: source map`);
    if (rel !== '.nojekyll' && !ALLOWED_EXTENSIONS.includes(extOf(rel))) problems.push(`${rel}: extension not allowlisted for Pages MIME types`);
    const ext = extOf(rel);
    if (['.html', '.js', '.css', '.json', '.svg', '.txt'].includes(ext)) {
      const text = readFileSync(join(root, rel), 'utf8');
      problems.push(...checkText(rel, text));
      if (ext === '.html') problems.push(...checkHtml(rel, text));
      if (ext === '.js' && /\/\/[#@]\s*sourceMappingURL=/.test(text)) problems.push(`${rel}: sourceMappingURL comment`);
      if (ext === '.css' && /\/\*[#@]\s*sourceMappingURL=/.test(text)) problems.push(`${rel}: sourceMappingURL comment`);
    }
  }
  if (files.includes('build-info.json')) {
    let info;
    let parsedOk = false;
    try {
      info = JSON.parse(readFileSync(join(root, 'build-info.json'), 'utf8'));
      parsedOk = true;
    } catch {
      problems.push('build-info.json: not valid JSON');
    }
    if (parsedOk) {
      if (info === null || typeof info !== 'object' || Array.isArray(info)) {
        problems.push('build-info.json: not an object');
      } else {
        if (info.app !== 'ghostpay-web') problems.push('build-info.json: unexpected app');
        if (o.expectCommit !== undefined && info.commit !== o.expectCommit) problems.push(`build-info.json: commit ${String(info.commit)} != ${o.expectCommit}`);
        if (o.expectPagesOrigin !== undefined && info.pagesOrigin !== o.expectPagesOrigin) problems.push('build-info.json: hosting origin does not match the approved origin');
        if (o.expectManifestsSha256 !== undefined && info.manifestsSha256 !== o.expectManifestsSha256) problems.push('build-info.json: manifest digest does not match the approved deployments directory');
      }
    }
  }
  problems.push(...checkLeanReport(leanReport));
  return { problems, files };
}

/** SHA256SUMS text (sorted, `sha256  ./path`) for every published file. */
export function sha256sums(siteDir, files) {
  return files
    .slice()
    .sort()
    .map((rel) => `${createHash('sha256').update(readFileSync(join(siteDir, rel))).digest('hex')}  ./${rel}`)
    .join('\n') + '\n';
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const [site, reportPath, ...rest] = process.argv.slice(2);
  let expectCommit;
  let badArgs = site === undefined || reportPath === undefined || site === '' || reportPath === '';
  if (!badArgs && rest.length > 0) {
    if (rest.length === 2 && rest[0] === '--expect-commit' && /^[0-9a-f]{40}$/.test(rest[1] ?? '')) {
      expectCommit = rest[1];
    } else {
      badArgs = true;
    }
  }
  if (badArgs) {
    console.error('usage: verify-pages-site.mjs <site dir> <lean report json> [--expect-commit <40-hex sha>]');
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    console.error(`cannot read lean report ${reportPath}`);
    process.exit(1);
  }
  const { problems, files } = verifySite(site, report, { expectCommit });
  if (problems.length > 0) {
    console.error('Pages site verification FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  console.log(`Pages site verification passed: ${String(files.length)} files.`);
}
