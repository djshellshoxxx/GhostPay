#!/usr/bin/env node
// Static-hosting + browser-security audit of a BUILT GhostPay artifact directory (lean Pages site or full dist).
// Read-only. Synthetic evidence only. Distinguishes FAIL (definite violation, exit 1) from observation.
// Usage:
//   artifact-audit.mjs <artifactDir> --json <out> [--profile lean|full] [--module-report <json>]
//   artifact-audit.mjs --diff <leanAudit.json> <fullAudit.json> --json <out>
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STOPPED_PRODUCTS, stoppedProductForModule } from '../../../apps/web/scripts/stoppedProducts.mjs';
import { checkLeanReport } from '../../pages/verify-pages-site.mjs';

// ---------------------------------------------------------------- CSP
/** Parses a CSP string into { directive: [sources] } (lower-cased names, first occurrence wins per spec). */
export function parseCsp(text) {
  const out = {};
  for (const part of String(text).split(';')) {
    const toks = part.trim().split(/\s+/).filter(Boolean);
    if (toks.length === 0) continue;
    const name = toks[0].toLowerCase();
    if (!(name in out)) out[name] = toks.slice(1);
  }
  return out;
}

/** Effective source list for a fetch directive (falls back to default-src). */
export function effective(csp, directive) {
  return csp[directive] ?? csp['default-src'] ?? null;
}

/** Evaluates a parsed CSP. Returns { fails: string[], observations: string[], wasmAllowed: boolean }. */
export function evaluateCsp(csp) {
  const fails = [];
  const observations = [];
  const script = effective(csp, 'script-src');
  if (script === null) fails.push('CSP has neither script-src nor default-src');
  else {
    if (!script.includes("'self'") && !script.includes("'none'")) fails.push("script-src has neither 'self' nor 'none'");
    for (const bad of ["'unsafe-inline'", "'unsafe-eval'", '*', 'http:', 'https:', 'data:', 'blob:', "'unsafe-hashes'"]) {
      if (script.includes(bad)) fails.push(`script-src contains ${bad}`);
    }
    if (script.some((s) => s.startsWith("'nonce-") || s.startsWith("'sha"))) observations.push('script-src uses nonce/hash sources');
  }
  const style = effective(csp, 'style-src');
  if (style !== null && style.includes("'unsafe-inline'")) fails.push("style-src contains 'unsafe-inline'");
  for (const d of ['object-src', 'base-uri', 'form-action']) {
    if (!(d in csp)) observations.push(`CSP has no ${d}`);
  }
  if (csp['object-src'] !== undefined && !csp['object-src'].includes("'none'")) observations.push(`object-src is not 'none'`);
  const connect = effective(csp, 'connect-src');
  if (connect !== null && connect.some((s) => ['*', 'https:', 'wss:', 'http:', 'ws:'].includes(s))) {
    observations.push(`connect-src allows scheme-wide egress (${connect.join(' ')}): CSP does not restrict outbound hosts`);
  }
  for (const d of ['frame-ancestors', 'report-uri', 'sandbox']) {
    if (d in csp) observations.push(`${d} is ignored in a <meta> CSP`);
  }
  if (!('frame-ancestors' in csp)) observations.push('no frame-ancestors (cannot be set by <meta>; Pages cannot send headers)');
  const wasmAllowed = script !== null && (script.includes("'wasm-unsafe-eval'") || script.includes("'unsafe-eval'"));
  return { fails, observations, wasmAllowed };
}

// ---------------------------------------------------------------- URLs
const URL_RE = /(?:https?|wss?):\/\/[^\s"'`<>\\)}\],;|^]+/gi;
const PROTO_REL_RE = /["'`(]\/\/(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?=[/"'`?#)])/gi;
const NAMESPACE_HOSTS = ['www.w3.org', 'www.sitemaps.org', 'purl.org'];

/** Redacted short context around an offset (control chars removed, long hex shortened). */
export function context(text, off, len = 0, pad = 40) {
  const s = text.slice(Math.max(0, off - pad), Math.min(text.length, off + len + pad)).replace(/[\r\n\t]+/g, ' ');
  return s.replace(/[0-9a-fA-F]{40,}/g, (h) => `${h.slice(0, 6)}...${h.slice(-4)}(${String(h.length)}hex)`);
}

/** The tag text around an offset in HTML, or null. */
function enclosingTag(html, off) {
  const lt = html.lastIndexOf('<', off);
  const gt = html.lastIndexOf('>', off);
  if (lt < 0 || gt > lt) return null;
  const end = html.indexOf('>', off);
  const text = html.slice(lt, end < 0 ? html.length : end + 1);
  const m = /^<\/?([a-zA-Z][\w:-]*)/.exec(text);
  return m === null ? null : { name: m[1].toLowerCase(), text, start: lt };
}

/**
 * Classifies one absolute URL occurrence. kind: navigation | subresource | fetch-target | namespace | literal.
 * `fileKind`: html | js | css | svg | other. `before` = text preceding the URL (for JS call context).
 */
export function classifyUrl(fileKind, text, off, url) {
  let host = '';
  try { host = new URL(url.replace(/^\/\//, 'https://')).hostname.toLowerCase(); } catch { /* keep empty */ }
  if (NAMESPACE_HOSTS.includes(host) && /^http:\/\//i.test(url)) return { kind: 'namespace', host };
  if (fileKind === 'html' || fileKind === 'svg') {
    const tag = enclosingTag(text, off);
    if (tag === null) return { kind: 'literal', host };
    const attr = /([a-zA-Z:-]+)\s*=\s*["']?$/.exec(text.slice(tag.start, off));
    const an = attr === null ? '' : attr[1].toLowerCase();
    if (/^(?:xmlns|xmlns:\w+)$/.test(an)) return { kind: 'namespace', host };
    if (tag.name === 'a' || tag.name === 'area' || (tag.name === 'form' && an === 'action')) return { kind: 'navigation', host };
    if (tag.name === 'link') {
      const rel = /\brel\s*=\s*["']?([\w\s-]+)/i.exec(tag.text)?.[1]?.toLowerCase() ?? '';
      return /\b(?:stylesheet|icon|preload|modulepreload|prefetch|preconnect|dns-prefetch|manifest|apple-touch-icon)\b/.test(rel)
        ? { kind: 'subresource', host } : { kind: 'navigation', host };
    }
    if (tag.name === 'meta') return { kind: 'literal', host };
    if (['script', 'img', 'iframe', 'frame', 'source', 'video', 'audio', 'object', 'embed', 'track', 'image', 'use', 'input'].includes(tag.name) && ['src', 'href', 'xlink:href', 'data', 'poster', 'srcset'].includes(an)) {
      return { kind: 'subresource', host };
    }
    return { kind: 'literal', host };
  }
  if (fileKind === 'css') {
    const before = text.slice(Math.max(0, off - 12), off);
    return /url\(\s*["']?$/i.test(before) || /@import\s+["']$/i.test(before) ? { kind: 'subresource', host } : { kind: 'literal', host };
  }
  if (fileKind === 'js') {
    const before = text.slice(Math.max(0, off - 90), off);
    if (/(?:\bfetch|\bWebSocket|\bEventSource|\bimportScripts|\bsendBeacon|\bimport)\s*\(\s*["'`]$/.test(before)
      || /\.open\(\s*["'`][A-Za-z]+["'`]\s*,\s*["'`]$/.test(before)
      || /\bnew\s+(?:Worker|SharedWorker)\s*\(\s*["'`]$/.test(before)) return { kind: 'fetch-target', host };
    return { kind: 'literal', host };
  }
  return { kind: 'literal', host };
}

/** Finds every absolute / protocol-relative URL occurrence. */
export function findUrls(fileKind, text) {
  const hits = [];
  for (const m of text.matchAll(URL_RE)) {
    // Prose in translated strings puts non-ASCII punctuation right after "https://" (Arabic comma, fullwidth paren); that is
    // not part of a host. Letters stay, so a Unicode (IDN) host is still reported.
    const url = m[0].replace(/[^\x21-\x7e\p{L}\p{M}\p{N}][\s\S]*$/u, '').replace(/[.:]+$/, '');
    hits.push({ offset: m.index, url, ...classifyUrl(fileKind, text, m.index, url), context: context(text, m.index, url.length) });
  }
  for (const m of text.matchAll(PROTO_REL_RE)) {
    const url = m[0].slice(1);
    hits.push({ offset: m.index + 1, url, ...classifyUrl(fileKind, text, m.index + 1, url), context: context(text, m.index + 1, url.length), protocolRelative: true });
  }
  return hits;
}

// ---------------------------------------------------------------- host lists
export const ANALYTICS_HOSTS = ['google-analytics.com', 'googletagmanager.com', 'doubleclick.net', 'segment.io', 'segment.com', 'mixpanel.com',
  'amplitude.com', 'plausible.io', 'matomo', 'hotjar.com', 'sentry.io', 'datadoghq.com', 'fullstory.com', 'posthog.com', 'clarity.ms',
  'newrelic.com', 'bugsnag.com', 'logrocket.com', 'heap.io', 'umami.is', 'fathom', 'cloudflareinsights.com', 'facebook.net', 'connect.facebook.com'];
export const RPC_HOSTS = ['infura.io', 'alchemy.com', 'alchemyapi.io', 'publicnode.com', 'llamarpc.com', 'cloudflare-eth.com', 'ankr.com',
  'etherscan.io', 'quiknode.pro', 'blastapi.io', 'drpc.org', 'chainstack.com', 'getblock.io', 'moralis.io', 'sepolia.org', 'rpc.sepolia',
  'basescan.org', 'arbiscan.io', 'polygonscan.com', 'blockstream.info', 'mempool.space', 'solana.com', 'trongrid.io', 'tronscan.org'];

/** Case-insensitive host-substring scan; each hit tagged fetch-target/literal by the surrounding URL class when a full URL exists. */
export function findHostMarkers(text, hosts, urlHits) {
  const hits = [];
  const lower = text.toLowerCase();
  for (const h of hosts) {
    let i = lower.indexOf(h);
    let n = 0;
    while (i >= 0 && n < 20) {
      const u = urlHits.find((x) => i >= x.offset && i < x.offset + x.url.length);
      hits.push({ host: h, offset: i, kind: u === undefined ? 'literal' : u.kind, inUrl: u?.url, context: context(text, i, h.length) });
      i = lower.indexOf(h, i + h.length);
      n += 1;
    }
  }
  return hits;
}

// ---------------------------------------------------------------- HTML
/** Replaces comments with same-length spaces so offsets stay valid. */
export function blankComments(html) {
  return html.replace(/<!--[\s\S]*?(?:-->|--!>|$)/g, (c) => c.replace(/[^\n]/g, ' '));
}

/** HTML structural audit. */
export function auditHtml(rel, raw) {
  const html = blankComments(raw);
  const f = { fails: [], observations: [] };
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)];
  const cspMetas = [];
  let referrer = null;
  for (const m of metas) {
    const he = /http-equiv\s*=\s*["']?content-security-policy["']?/i.test(m[0]);
    const content = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(m[0]);
    if (he && content) cspMetas.push({ offset: m.index, raw: content[1] ?? content[2] });
    if (/\bname\s*=\s*["']?referrer["']?/i.test(m[0]) && content) referrer = content[1] ?? content[2];
  }
  if (cspMetas.length === 0) f.fails.push({ id: 'html-no-csp', msg: `${rel}: no CSP <meta>` });
  const csp = cspMetas.length > 0 ? parseCsp(cspMetas[0].raw) : {};
  const cspEval = cspMetas.length > 0 ? evaluateCsp(csp) : { fails: [], observations: [], wasmAllowed: false };
  for (const x of cspEval.fails) f.fails.push({ id: 'csp-weak', msg: `${rel}: ${x}` });
  for (const x of cspEval.observations) f.observations.push({ id: 'csp-note', msg: `${rel}: ${x}` });
  if (cspMetas.length > 1) f.observations.push({ id: 'csp-multiple', msg: `${rel}: ${String(cspMetas.length)} CSP metas (policies intersect)` });
  if (referrer === null) f.observations.push({ id: 'no-referrer-meta', msg: `${rel}: no <meta name=referrer>` });
  else if (!/^(?:no-referrer|same-origin)$/i.test(referrer)) f.observations.push({ id: 'referrer-weak', msg: `${rel}: referrer=${referrer}` });

  const scripts = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script(?=[\s/>])[^>]*>/gi)) {
    const attrs = m[1];
    const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] ?? null;
    const type = /\btype\s*=\s*["']?([\w/+-]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    const body = m[2];
    const dataBlock = /json|importmap|speculationrules/.test(type);
    scripts.push({ offset: m.index, src, type, integrity: /\bintegrity\s*=/i.test(attrs), inlineBody: src === null && body.trim() !== '' });
    if (src === null && body.trim() !== '') {
      if (dataBlock) f.observations.push({ id: 'inline-data-block', msg: `${rel}@${String(m.index)}: inline ${type} data block` });
      else f.fails.push({ id: 'inline-script', msg: `${rel}@${String(m.index)}: inline script body (blocked by script-src 'self')`, context: context(html, m.index, 60) });
    }
  }
  const styles = [...html.matchAll(/<style\b/gi)];
  for (const m of styles) f.fails.push({ id: 'inline-style-element', msg: `${rel}@${String(m.index)}: <style> element (style-src 'self')` });
  const handlers = [];
  const styleAttrs = [];
  const jsUrls = [];
  for (const tag of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    for (const a of tag[0].matchAll(/\s(on[a-z]+)\s*=/gi)) handlers.push({ offset: tag.index + a.index, attr: a[1] });
    for (const a of tag[0].matchAll(/\sstyle\s*=/gi)) styleAttrs.push({ offset: tag.index + a.index });
    for (const a of tag[0].matchAll(/\s(?:href|src|action|formaction|xlink:href)\s*=\s*["']?\s*javascript:/gi)) jsUrls.push({ offset: tag.index + a.index });
  }
  for (const h of handlers) f.fails.push({ id: 'inline-handler', msg: `${rel}@${String(h.offset)}: inline event handler ${h.attr}` });
  for (const s of styleAttrs) f.fails.push({ id: 'inline-style-attr', msg: `${rel}@${String(s.offset)}: style= attribute (style-src 'self')` });
  for (const j of jsUrls) f.fails.push({ id: 'javascript-url', msg: `${rel}@${String(j.offset)}: javascript: URL` });

  // CSP meta must precede every subresource-loading element to apply to it.
  const cspOff = cspMetas.length > 0 ? cspMetas[0].offset : Infinity;
  const early = [...html.matchAll(/<(script|link|img|iframe|object|embed|video|audio|source)\b/gi)].filter((m) => m.index < cspOff);
  for (const m of early) {
    const tag = m[1].toLowerCase();
    if (cspMetas.length === 0) break;
    if (['script', 'iframe', 'object', 'embed'].includes(tag)) f.fails.push({ id: 'csp-after-loader', msg: `${rel}@${String(m.index)}: <${tag}> precedes the CSP meta (policy does not cover it)` });
    else f.observations.push({ id: 'csp-after-loader-passive', msg: `${rel}@${String(m.index)}: <${tag}> (same-origin passive/style resource) precedes the CSP meta, so the meta CSP does not cover it` });
  }

  const links = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel2 = /\brel\s*=\s*["']?([\w\s-]+)/i.exec(m[0])?.[1]?.trim().toLowerCase() ?? '';
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(m[0])?.[1] ?? null;
    links.push({ rel: rel2, href, integrity: /\bintegrity\s*=/i.test(m[0]) });
  }
  const sriMissing = [...scripts.filter((s) => s.src !== null && !s.integrity).map((s) => s.src),
    ...links.filter((l) => /stylesheet|modulepreload/.test(l.rel) && l.href !== null && !l.integrity).map((l) => l.href)];
  const sriPresent = scripts.filter((s) => s.integrity).length + links.filter((l) => l.integrity).length;
  if (sriMissing.length > 0) f.observations.push({ id: 'sri-absent', msg: `${rel}: ${String(sriMissing.length)} same-origin script/style references without integrity (SRI absent)` });
  if (links.some((l) => /manifest/.test(l.rel))) f.observations.push({ id: 'manifest-link', msg: `${rel}: web app manifest linked` });
  if (/<base\b/i.test(html)) f.observations.push({ id: 'base-element', msg: `${rel}: <base> element present` });
  return { csp: cspMetas.length > 0 ? { raw: cspMetas[0].raw, directives: csp, wasmAllowed: cspEval.wasmAllowed } : null, referrer,
    scripts, styleElements: styles.length, handlers: handlers.length, styleAttrs: styleAttrs.length, sri: { present: sriPresent, missing: sriMissing.length },
    links, ...f };
}

// ---------------------------------------------------------------- JS / CSS / secrets
const DYNAMIC_CODE = [
  { name: 'eval', re: /(?<![.\w$])eval\s*\(/g },
  { name: 'new Function', re: /new\s+Function\s*\(/g },
  { name: 'Function()', re: /(?<![.\w$])Function\s*\(/g },
  { name: 'setTimeout/setInterval(string)', re: /\bset(?:Timeout|Interval)\s*\(\s*["'`]/g },
];
const WASM_RE = /WebAssembly\s*\.\s*(?:instantiate(?:Streaming)?|compile(?:Streaming)?|Module)\b/g;
const SW_RE = /navigator\s*\.\s*serviceWorker\s*\.\s*register|serviceWorker\s*\.\s*register/g;

export function findPattern(text, re, limit = 20) {
  const out = [];
  for (const m of text.matchAll(re)) {
    out.push({ offset: m.index, match: m[0].slice(0, 60), context: context(text, m.index, m[0].length) });
    if (out.length >= limit) break;
  }
  return out;
}

/** @font-face blocks and their src URLs. */
export function auditFontFace(css) {
  const out = [];
  for (const b of css.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
    for (const u of b[1].matchAll(/url\(\s*(["']?)([^)"']+)\1\s*\)/gi)) {
      const url = u[2];
      const local = !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
      out.push({ offset: b.index, url: url.slice(0, 120), local, data: /^data:/i.test(url) });
    }
  }
  return out;
}

const DEV_KEY_SHA256 = new Set([ // sha256 of the public anvil development keys (digests only, no key literals)
  'bc1a50966c9e6486bc4ebf880b51611a2a97fcb8e7a6976e9b81a9e3e8ca0e3c',
  '8335c55334821eefd4334369ff9c04a8594f161013cf9d87f58802d87297837e',
  'b26ab6529d20ebebb4192256f202984754f785481c64b1a1aed58cac93b3617e',
  '64034b44c579b335ab5e85debbfe72789e970138cc8d296799c3833a2a8525fb',
]);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const SECRET_SHAPES = [
  { id: 'pem-private-key', re: /-----BEGIN [A-Z ]*PRIVATE[ ]KEY-----/g },
  { id: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { id: 'aws-access-key-id', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'sk-api-key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'rpc-url-with-key', re: /(?:infura\.io\/v3\/|alchemy\.com\/v2\/|quiknode\.pro\/|ankr\.com\/[a-z_]+\/)[0-9A-Za-z_-]{16,}/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];
const HEX64_RE = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const KEYNAME_RE = /(?:priv(?:ate)?[-_]?key|secret|mnemonic|seed|passphrase|api[-_]?key)/i;

/** Redacted description of a secret-shaped hit (never prints the whole value). */
function redact(s) { return s.length <= 12 ? '***' : `${s.slice(0, 4)}...${s.slice(-4)}(${String(s.length)}ch)`; }

/**
 * Secret heuristics. `wordlist` = Set of BIP39 words (optional). Definite (FAIL): PEM, vendor token shapes, anvil dev keys,
 * 12+ word BIP39 run. Observation: bare 64-hex strings (hashes/constants are common), key-named hex.
 */
export function findSecrets(text, wordlist) {
  const definite = [];
  const hex64 = { count: 0, keyNamed: [], samples: [] };
  for (const s of SECRET_SHAPES) {
    for (const m of text.matchAll(s.re)) definite.push({ id: s.id, offset: m.index, value: redact(m[0]), context: context(text, m.index, 0, 20).replace(m[0], '***') });
  }
  for (const m of text.matchAll(HEX64_RE)) {
    const bare = m[0].replace(/^0x/, '').toLowerCase();
    if (DEV_KEY_SHA256.has(sha256(bare))) { definite.push({ id: 'anvil-dev-private-key', offset: m.index, value: redact(bare), context: '' }); continue; }
    hex64.count += 1;
    const pre = text.slice(Math.max(0, m.index - 40), m.index);
    if (KEYNAME_RE.test(pre)) hex64.keyNamed.push({ offset: m.index, value: redact(bare), context: context(text, m.index, 0, 20).replace(m[0], '***') });
    else if (hex64.samples.length < 5) hex64.samples.push({ offset: m.index, value: redact(bare), context: context(text, m.index, 0, 20).replace(m[0], '***') });
  }
  const mnemonic = [];
  if (wordlist instanceof Set) {
    for (const m of text.matchAll(/(?:[a-z]{3,8} ){11,23}[a-z]{3,8}/g)) {
      const words = m[0].split(' ');
      if (words.every((w) => wordlist.has(w))) mnemonic.push({ offset: m.index, words: words.length, value: `${words[0]} ... ${words[words.length - 1]}` });
    }
  }
  return { definite, hex64, mnemonic };
}

// ---------------------------------------------------------------- stopped features
/** Display-string markers for stopped/dormant products (derived from STOPPED_PRODUCTS ids; not module proof). */
export const STOPPED_MARKERS = Object.freeze([
  ['F01', /ghost[-_ ]?tips?\b/i], ['F02', /ghost[-_ ]?store\b/i], ['F04', /merchant[-_ ]?dashboard/i], ['F08', /ghost[-_ ]?id\b/i],
  ['F09', /ghost[-_ ]?pos\b|pos[-_ ]?terminal|merchant-hooks/i], ['F11', /ghost[-_ ]?teams?\b/i], ['F12', /ghost[-_ ]?bridge|p2p[-_ ]?off[-_ ]?ramp/i],
  ['F13', /fiat[-_ ]?conversion|off[-_ ]?ramp/i], ['F14', /multi[-_ ]?chain[-_ ]?rout/i], ['P07', /(?:encrypted[-_ ]?)?device[-_ ]?sync/i],
].map(([id, re]) => Object.freeze({ id, re: new RegExp(re.source, `${re.flags}g`) })));

export function findStoppedMarkers(text) {
  const out = [];
  for (const { id, re } of STOPPED_MARKERS) {
    const hits = findPattern(text, re, 3);
    const total = [...text.matchAll(re)].length;
    if (total > 0) out.push({ id, total, first: hits });
  }
  return out;
}

/** Checkout-absolute module ids become source-relative (apps/web/X -> X, packages/X -> ../../packages/X), as stoppedProducts.mjs requires. */
export function normalizeModuleId(id) {
  const p = id.replaceAll('\\', '/');
  const m = /^(?:[A-Za-z]:)?\/.*?\/(apps\/web\/|packages\/|node_modules\/)/.exec(p);
  if (m === null) return p;
  const rest = p.slice(m[0].length - m[1].length);
  return rest.startsWith('apps/web/') ? rest.slice('apps/web/'.length) : `../../${rest}`;
}

/** Module-report check: stopped products / excluded modules actually rendered. */
export function auditModuleReport(report) {
  const rendered = [];
  const groups = [...(report.chunks ?? []), ...(Array.isArray(report.workers) ? report.workers.flatMap((w) => w?.chunks ?? []) : [])];
  const ids = new Set();
  for (const c of groups) for (const m of c.modules ?? []) {
    if ((m.renderedLength ?? 0) <= 0) continue;
    ids.add(normalizeModuleId(String(m.id)));
  }
  for (const id of ids) {
    const p = stoppedProductForModule(id);
    if (p !== undefined) rendered.push({ id, product: p.id, name: p.name, status: p.status });
  }
  return { moduleCount: ids.size, stoppedRendered: rendered, profile: report.profile ?? null, moduleIds: [...ids].sort() };
}

// ---------------------------------------------------------------- walk + audit
function walk(dir, root, out) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    const rel = relative(root, full).split(sep).join('/');
    if (st.isSymbolicLink()) out.push({ rel, full, symlink: true, size: 0 });
    else if (st.isDirectory()) walk(full, root, out);
    else if (st.isFile()) out.push({ rel, full, size: st.size });
  }
  return out;
}

function kindOf(rel) {
  const e = rel.slice(rel.lastIndexOf('.') + 1).toLowerCase();
  if (e === 'html' || e === 'htm') return 'html';
  if (e === 'js' || e === 'mjs' || e === 'cjs') return 'js';
  if (e === 'css') return 'css';
  if (e === 'svg') return 'svg';
  if (['json', 'txt', 'md', 'map', 'webmanifest'].includes(e) || rel.endsWith('_headers')) return 'text';
  return 'binary';
}

const SEV_URL_OK_LITERAL = (h) => h.kind === 'namespace';

/** Audits an artifact directory. Returns the full JSON-able result. */
export async function auditArtifact(dir, opts = {}) {
  const root = resolve(dir);
  const files = walk(root, root, []);
  let wordlist;
  try { wordlist = new Set((await import('@scure/bip39/wordlists/english')).wordlist); } catch { wordlist = undefined; }
  const result = {
    tool: 'artifact-audit/1', root, profile: opts.profile ?? null, files: [], html: {}, externalUrls: [], hostMarkers: { analytics: [], rpc: [] },
    fontFaces: [], serviceWorker: [], manifestFiles: [], wasm: { files: [], usage: [], cspAllowsWasm: null }, dynamicCode: [],
    sourcemaps: [], secrets: { definite: [], hex64: {}, mnemonic: [] }, stoppedMarkers: {}, moduleReport: null, findings: [],
  };
  const fail = (id, msg, extra = {}) => result.findings.push({ id, severity: 'FAIL', evidence: msg, ...extra });
  const obs = (id, msg, extra = {}) => result.findings.push({ id, severity: 'observation', evidence: msg, ...extra });
  let anyCsp = null;
  for (const f of files) {
    if (f.symlink) { fail('symlink', `${f.rel}: symlink`); continue; }
    const buf = readFileSync(f.full);
    const kind = kindOf(f.rel);
    result.files.push({ path: f.rel, size: f.size, sha256: sha256(buf), kind });
    const base = f.rel.split('/').pop();
    if (/\.map$/i.test(f.rel)) { result.sourcemaps.push({ path: f.rel, how: 'file' }); fail('sourcemap', `${f.rel}: source map file`); }
    if (/manifest\.json$|\.webmanifest$/i.test(f.rel) && base !== 'build-info.json') result.manifestFiles.push(f.rel);
    if (/(?:^|\/)(?:sw|service-?worker)[\w.-]*\.js$/i.test(f.rel)) { result.serviceWorker.push({ path: f.rel, how: 'file' }); }
    if (/\.wasm$/i.test(f.rel)) result.wasm.files.push(f.rel);
    if (base === '_headers' || base === '_redirects') obs('host-config-file', `${f.rel}: Cloudflare/Netlify header file shipped (GitHub Pages ignores it; protection exists only on hosts that honor it)`);
    if (kind === 'binary') continue;
    const text = buf.toString('utf8');
    if (kind === 'html' || kind === 'svg') {
      if (kind === 'svg') {
        const clean = blankComments(text);
        if (/<script\b/i.test(clean)) fail('svg-script', `${f.rel}: <script> inside SVG`);
        if (/\son[a-z]+\s*=/i.test(clean)) fail('svg-handler', `${f.rel}: event handler attribute in SVG`);
        if (/<foreignObject\b/i.test(clean)) obs('svg-foreignobject', `${f.rel}: foreignObject`);
      } else {
        const a = auditHtml(f.rel, text);
        result.html[f.rel] = { csp: a.csp, referrer: a.referrer, scripts: a.scripts, styleElements: a.styleElements, inlineHandlers: a.handlers, styleAttrs: a.styleAttrs, sri: a.sri, links: a.links };
        for (const x of a.fails) fail(x.id, x.msg, x.context === undefined ? {} : { context: x.context });
        for (const x of a.observations) obs(x.id, x.msg);
        if (a.csp !== null && f.rel === 'index.html') anyCsp = a.csp;
      }
    }
    if (kind === 'css') {
      for (const ff of auditFontFace(text)) {
        result.fontFaces.push({ path: f.rel, ...ff });
        if (!ff.local && !ff.data) fail('font-remote', `${f.rel}: @font-face src is not local: ${ff.url}`);
        if (ff.data) obs('font-data-uri', `${f.rel}: @font-face data: URI (blocked by font-src 'self')`);
      }
    }
    if (kind === 'html' || kind === 'js' || kind === 'css' || kind === 'svg') {
      const urls = findUrls(kind, text);
      for (const u of urls) result.externalUrls.push({ path: f.rel, offset: u.offset, url: u.url.slice(0, 200), kind: u.kind, host: u.host, context: u.context });
      for (const h of findHostMarkers(text, ANALYTICS_HOSTS, urls)) result.hostMarkers.analytics.push({ path: f.rel, ...h });
      for (const h of findHostMarkers(text, RPC_HOSTS, urls)) result.hostMarkers.rpc.push({ path: f.rel, ...h });
      for (const sm of text.matchAll(/\/[/*][#@]\s*sourceMappingURL=\S+/g)) {
        result.sourcemaps.push({ path: f.rel, how: 'sourceMappingURL', offset: sm.index });
        fail('sourcemap', `${f.rel}@${String(sm.index)}: sourceMappingURL comment`);
      }
    }
    if (kind === 'js') {
      for (const d of DYNAMIC_CODE) for (const h of findPattern(text, d.re, 10)) {
        result.dynamicCode.push({ path: f.rel, kind: d.name, ...h });
        fail('dynamic-code', `${f.rel}@${String(h.offset)}: ${d.name}`, { context: h.context });
      }
      for (const h of findPattern(text, SW_RE, 5)) { result.serviceWorker.push({ path: f.rel, how: 'register-string', ...h }); }
      for (const h of findPattern(text, WASM_RE, 10)) result.wasm.usage.push({ path: f.rel, ...h });
    }
    if (kind === 'html' || kind === 'js' || kind === 'css' || kind === 'text' || kind === 'svg') {
      const s = findSecrets(text, wordlist);
      for (const d of s.definite) { result.secrets.definite.push({ path: f.rel, ...d }); fail(`secret-${d.id}`, `${f.rel}@${String(d.offset)}: ${d.id} ${d.value}`); }
      for (const m of s.mnemonic) { result.secrets.mnemonic.push({ path: f.rel, ...m }); fail('secret-mnemonic-run', `${f.rel}@${String(m.offset)}: ${String(m.words)}-word BIP39 run ${m.value}`); }
      result.secrets.hex64[f.rel] = { count: s.hex64.count, keyNamed: s.hex64.keyNamed, samples: s.hex64.samples };
      if (kind !== 'text' || s.hex64.keyNamed.length > 0) {
        for (const k of s.hex64.keyNamed) obs('hex64-key-named', `${f.rel}@${String(k.offset)}: 64-hex after key-like name ${k.value}`, { context: k.context });
      }
      if (kind !== 'binary') {
        const sm = findStoppedMarkers(text);
        if (sm.length > 0) result.stoppedMarkers[f.rel] = sm;
      }
    }
  }
  // URL / host findings
  const ext = result.externalUrls.filter((u) => !SEV_URL_OK_LITERAL(u));
  for (const u of ext) {
    if (u.kind === 'subresource') fail('external-subresource', `${u.path}@${String(u.offset)}: external subresource ${u.url}`, { context: u.context });
    else if (u.kind === 'fetch-target') fail('external-fetch-target', `${u.path}@${String(u.offset)}: hard-coded external fetch target ${u.url}`, { context: u.context });
  }
  const byKind = {};
  for (const u of ext) (byKind[u.kind] ??= []).push(u);
  if ((byKind['navigation'] ?? []).length > 0) obs('external-navigation-links', `${String(byKind['navigation'].length)} absolute navigation links (user-initiated): ${[...new Set(byKind['navigation'].map((u) => u.host))].join(', ')}`);
  if ((byKind['literal'] ?? []).length > 0) obs('external-url-literals', `${String(byKind['literal'].length)} absolute URL string literals (not fetch targets by context): ${[...new Set(byKind['literal'].map((u) => u.host))].slice(0, 25).join(', ')}`);
  for (const [group, list] of Object.entries(result.hostMarkers)) {
    const targets = list.filter((h) => h.kind === 'fetch-target' || h.kind === 'subresource');
    for (const h of targets) fail(`${group}-host-fetched`, `${h.path}@${String(h.offset)}: ${group} host ${h.host} is a fetch target`, { context: h.context });
    const lit = list.filter((h) => !targets.includes(h));
    if (lit.length > 0) obs(`${group}-host-strings`, `${String(lit.length)} ${group} host strings (display/literal, not fetch targets by context): ${[...new Set(lit.map((h) => h.host))].join(', ')}`);
  }
  if (result.serviceWorker.length > 0) obs('service-worker', `service worker evidence: ${result.serviceWorker.map((s) => `${s.path}(${s.how})`).join(', ')}`);
  else obs('no-service-worker', 'no navigator.serviceWorker.register string or sw file');
  if (result.manifestFiles.length > 0) obs('manifest-file', `web manifest files: ${result.manifestFiles.join(', ')}`);
  result.wasm.cspAllowsWasm = anyCsp === null ? null : anyCsp.wasmAllowed;
  if (result.wasm.usage.length > 0 || result.wasm.files.length > 0) {
    obs('wasm-usage', `WebAssembly usage strings=${String(result.wasm.usage.length)} files=${String(result.wasm.files.length)}; CSP allows wasm compile (wasm-unsafe-eval)=${String(result.wasm.cspAllowsWasm)}${result.wasm.cspAllowsWasm === false ? ' -> WebAssembly compile would be blocked by this CSP' : ''}`);
  } else obs('no-wasm', 'no WebAssembly usage strings or .wasm files');
  const sriTotals = Object.values(result.html).reduce((a, h) => ({ present: a.present + h.sri.present, missing: a.missing + h.sri.missing }), { present: 0, missing: 0 });
  result.sri = sriTotals;
  const hexTotal = Object.values(result.secrets.hex64).reduce((a, h) => a + h.count, 0);
  obs('hex64-bare', `${String(hexTotal)} bare 64-hex strings across files (hash/curve constants expected; none matched a known dev key); samples in JSON`);
  if (result.secrets.definite.length === 0 && result.secrets.mnemonic.length === 0) obs('no-definite-secrets', 'no PEM/vendor-token/dev-key/mnemonic-run secret shapes found');
  for (const f of ['build-info.json']) {
    if (result.files.some((x) => x.path === f)) obs('build-info', `${f} published (commit/manifest digest disclosure is intentional)`);
  }
  // module report
  if (opts.moduleReport !== undefined) {
    const rep = JSON.parse(readFileSync(opts.moduleReport, 'utf8'));
    result.moduleReport = { path: opts.moduleReport, ...auditModuleReport(rep) };
    const prof = opts.profile ?? rep.profile;
    if (prof === 'lean') {
      for (const p of checkLeanReport(rep)) fail('lean-excluded-module', `verify-pages-site checkLeanReport: ${p}`);
      for (const r of result.moduleReport.stoppedRendered) fail('stopped-product-in-lean', `${r.product} ${r.name} module rendered into lean: ${r.id}`);
      if (result.moduleReport.stoppedRendered.length === 0) obs('stopped-products-absent-lean', 'module report: no F01/F02/F04/F08/F09/F11/F12/F13/F14/P07/FUTURE module rendered (stoppedProductForModule over every rendered module id)');
    } else {
      const byP = {};
      for (const r of result.moduleReport.stoppedRendered) (byP[r.product] ??= []).push(r.id);
      for (const [p, ids] of Object.entries(byP)) obs('stopped-module-dormant', `${p} dormant code present in full: ${String(ids.length)} module(s), e.g. ${ids[0]} (reachability not established by static audit)`);
      if (result.moduleReport.stoppedRendered.length === 0) obs('no-stopped-modules', 'module report: no stopped-product modules rendered');
    }
  }
  const markerIds = new Set();
  for (const arr of Object.values(result.stoppedMarkers)) for (const m of arr) markerIds.add(m.id);
  if (markerIds.size > 0) obs('stopped-marker-strings', `stopped-product marker strings present (display strings, not module proof): ${[...markerIds].sort().join(', ')} in ${Object.keys(result.stoppedMarkers).join(', ')}`);
  result.summary = {
    files: result.files.length, bytes: result.files.reduce((a, f) => a + f.size, 0),
    fails: result.findings.filter((x) => x.severity === 'FAIL').length, observations: result.findings.filter((x) => x.severity === 'observation').length,
    verdict: result.findings.some((x) => x.severity === 'FAIL') ? 'FAIL' : 'PASS',
  };
  return result;
}

// ---------------------------------------------------------------- diff
const stripHash = (p) => p.replace(/-[A-Za-z0-9_-]{8}(?=\.(?:js|css)$)/, '');

/** Diff two audit results (lean vs full). */
export function diffAudits(lean, full) {
  const lp = new Set(lean.files.map((f) => f.path));
  const lnorm = new Set(lean.files.map((f) => stripHash(f.path)));
  const fp = new Set(full.files.map((f) => f.path));
  const fnorm = new Set(full.files.map((f) => stripHash(f.path)));
  const onlyFull = full.files.filter((f) => !lnorm.has(stripHash(f.path))).map((f) => `${f.path} (${String(f.size)} B)`);
  const onlyLean = lean.files.filter((f) => !fnorm.has(stripHash(f.path))).map((f) => `${f.path} (${String(f.size)} B)`);
  const cspDiff = {};
  for (const h of new Set([...Object.keys(lean.html), ...Object.keys(full.html)])) {
    const a = lean.html[h]?.csp?.directives ?? null;
    const b = full.html[h]?.csp?.directives ?? null;
    const names = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
    const d = {};
    for (const n of names) if (JSON.stringify(a?.[n]) !== JSON.stringify(b?.[n])) d[n] = { lean: a?.[n] ?? null, full: b?.[n] ?? null };
    cspDiff[h] = Object.keys(d).length === 0 ? 'identical' : d;
  }
  const urlKey = (u) => `${u.kind}|${u.url}`;
  const leanUrls = new Set(lean.externalUrls.map(urlKey));
  const fullUrls = new Set(full.externalUrls.map(urlKey));
  const urlsOnlyFull = [...fullUrls].filter((k) => !leanUrls.has(k)).sort();
  const urlsOnlyLean = [...leanUrls].filter((k) => !fullUrls.has(k)).sort();
  const lm = new Set(lean.moduleReport?.moduleIds ?? []);
  const fm = new Set(full.moduleReport?.moduleIds ?? []);
  const modsOnlyFull = [...fm].filter((x) => !lm.has(x)).sort();
  const area = (id) => { const x = id.replace(/^\.\.\/\.\.\//, ''); const seg = x.split('/'); return seg[0] === 'src' && seg[1] === 'features' ? `src/features/${seg[2]}` : seg[0] === 'packages' ? `packages/${seg[1]}` : seg[0] === 'node_modules' ? `node_modules/${seg[1]}${seg[1]?.startsWith('@') ? `/${seg[2]}` : ''}` : seg[0] === 'src' ? `src/${seg[1]}` : seg[0]; };
  const areasOnlyFull = {};
  for (const id of modsOnlyFull) (areasOnlyFull[area(id)] ??= []).push(id);
  const stoppedAbsentLean = {};
  for (const p of STOPPED_PRODUCTS) {
    const inLean = (lean.moduleReport?.stoppedRendered ?? []).filter((r) => r.product === p.id).length;
    const inFull = (full.moduleReport?.stoppedRendered ?? []).filter((r) => r.product === p.id).length;
    const markersLean = Object.values(lean.stoppedMarkers).flat().filter((m) => m.id === p.id).reduce((a, m) => a + m.total, 0);
    const markersFull = Object.values(full.stoppedMarkers).flat().filter((m) => m.id === p.id).reduce((a, m) => a + m.total, 0);
    stoppedAbsentLean[p.id] = { name: p.name, modulesLean: inLean, modulesFull: inFull, markerStringsLean: markersLean, markerStringsFull: markersFull };
  }
  const featureSets = {};
  for (const k of ['serviceWorker', 'dynamicCode', 'sourcemaps']) featureSets[k] = { lean: lean[k].length, full: full[k].length };
  featureSets.wasmUsage = { lean: lean.wasm.usage.length, full: full.wasm.usage.length };
  featureSets.sri = { lean: lean.sri, full: full.sri };
  return {
    filesOnlyInFull: onlyFull, filesOnlyInLean: onlyLean, cspDiff,
    externalUrlsOnlyInFull: urlsOnlyFull, externalUrlsOnlyInLean: urlsOnlyLean, modulesOnlyInFullCount: modsOnlyFull.length,
    areasOnlyInFull: Object.fromEntries(Object.entries(areasOnlyFull).sort().map(([k, v]) => [k, v.length])), stoppedProducts: stoppedAbsentLean, featureSets,
    findingsOnlyInFull: full.findings.filter((x) => !lean.findings.some((y) => y.id === x.id && y.evidence === x.evidence)).map((x) => `${x.severity}:${x.id}`),
    sharedFilesByDigest: full.files.filter((f) => lean.files.some((l) => l.path === f.path && l.sha256 === f.sha256)).map((f) => f.path),
    pathsIdentical: [...fp].filter((p) => lp.has(p)).length,
  };
}

// ---------------------------------------------------------------- CLI
const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const out = opt('--json');
  const usage = () => { console.error('usage: artifact-audit.mjs <artifactDir> --json <out> [--profile lean|full] [--module-report <json>]\n       artifact-audit.mjs --diff <lean.json> <full.json> --json <out>'); process.exit(2); };
  if (out === undefined) usage();
  if (args[0] === '--diff') {
    const d = diffAudits(JSON.parse(readFileSync(args[1], 'utf8')), JSON.parse(readFileSync(args[2], 'utf8')));
    writeFileSync(out, `${JSON.stringify(d, null, 2)}\n`);
    console.log(`diff written ${out}: onlyFull=${String(d.filesOnlyInFull.length)} onlyLean=${String(d.filesOnlyInLean.length)} urlsOnlyFull=${String(d.externalUrlsOnlyInFull.length)} modsOnlyFull=${String(d.modulesOnlyInFullCount)}`);
  } else {
    if (args[0] === undefined || args[0].startsWith('--')) usage();
    const r = await auditArtifact(args[0], { profile: opt('--profile'), moduleReport: opt('--module-report') });
    writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`);
    for (const f of r.findings) console.log(`${f.severity === 'FAIL' ? 'FAIL' : 'obs '} ${f.id}: ${f.evidence}`);
    console.log(`${r.summary.verdict}: files=${String(r.summary.files)} bytes=${String(r.summary.bytes)} FAIL=${String(r.summary.fails)} observations=${String(r.summary.observations)} -> ${out}`);
    process.exit(r.summary.fails > 0 ? 1 : 0);
  }
}
