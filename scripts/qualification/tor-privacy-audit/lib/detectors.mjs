// Static detectors for the built lean Pages artifact. Each detector reads a Site (lib/site.mjs) and returns findings.
// `fail` blocks the audit, `warn` is a documented residual risk or a reviewer decision, `info` is inventory.
// Each detector ships mutation controls: a planted violation that the detector must report. A detector without a
// working control proves nothing, so run.mjs and the unit tests execute every control.
//
// These detectors read bytes. They do not execute the page and are not Tor Browser evidence. Strings below that name
// eval, a CDN script tag or a tracker are detection patterns and planted test violations; this module never runs them.
import { cssRefs, htmlRefs, parseHtml } from './html.mjs';
import { inventoryBacks, inventoryFromJson } from './inventory.mjs';
import {
  API_POLICY, BUILD_INFO_KEYS, FORBIDDEN_FILES, HTML_NAV_HOSTS, INVENTORY_BACKED_NAMES, JS_ORIGIN_LITERALS, NON_STORAGE_LITERALS, PUBLIC_HEX64,
  SECRET_QUERY_NAMES, STORAGE_NAMES, TELEMETRY_VENDORS,
} from './policy.mjs';
import { cssFiles, extOf, htmlFiles, jsFiles, lexed, snippet } from './site.mjs';

const finding = (detector, level, file, message, evidence) => ({ detector, level, file, message, ...(evidence === undefined ? {} : { evidence }) });
const BASE = 'https://pages.invalid/GhostPay/';
const hostOf = (host, table) => Object.keys(table).find((h) => host === h || host.endsWith(`.${h}`));

/** Classifies a reference found in a document at `pagePath`. */
export function classifyRef(value, pagePath = 'index.html') {
  const v = value.trim();
  if (v === '') return { kind: 'empty' };
  if (/^javascript:/i.test(v)) return { kind: 'javascript' };
  if (/^data:/i.test(v)) return { kind: 'data', mime: /^data:([^;,]*)/i.exec(v)?.[1]?.toLowerCase() ?? '' };
  if (/^blob:/i.test(v)) return { kind: 'blob' };
  if (/^(?:mailto|tel|sms):/i.test(v)) return { kind: 'other-scheme', scheme: v.split(':')[0].toLowerCase() };
  if (v.startsWith('#')) return { kind: 'fragment' };
  if (/^\/\//.test(v)) {
    let host = '';
    try { host = new URL(`https:${v}`).hostname; } catch { /* keep empty */ }
    return { kind: 'protocol-relative', host };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) {
    try {
      const u = new URL(v);
      return { kind: 'absolute', scheme: u.protocol.slice(0, -1), host: u.hostname, search: u.search, hash: u.hash };
    } catch { return { kind: 'absolute', scheme: v.split(':')[0].toLowerCase(), host: '' }; }
  }
  if (v.startsWith('/')) return { kind: 'root-relative' };
  try {
    const u = new URL(v, new URL(pagePath, BASE));
    return u.origin === new URL(BASE).origin && u.pathname.startsWith(new URL(BASE).pathname)
      ? { kind: 'relative', search: u.search, hash: u.hash }
      : { kind: 'escapes-base' };
  } catch { return { kind: 'escapes-base' }; }
}

// ---- helpers for controls ---------------------------------------------------------------------------------------
const findPath = (site, re) => [...site.files.keys()].find((p) => re.test(p));
export const entryJsPath = (site) => findPath(site, /^assets\/index-[^/]*\.js$/) ?? [...site.files.keys()].find((p) => extOf(p) === '.js');
export const workerJsPath = (site) => findPath(site, /worker[^/]*\.js$/);
const mainHtml = (site) => (site.files.has('index.html') ? 'index.html' : htmlFiles(site)[0]?.[0]);
const appendJs = (site, text, path = entryJsPath(site)) => site.files.set(path, `${site.files.get(path)}\n${text}\n`);
const editHtml = (site, fn, path = mainHtml(site)) => site.files.set(path, fn(site.files.get(path)));

// ---- AUD-ORIGIN-HTML --------------------------------------------------------------------------------------------
const originHtml = {
  id: 'AUD-ORIGIN-HTML',
  title: 'No third-party or absolute resource reference in any HTML page; external links inventoried',
  requirement: 'zero third-party origins, fonts, scripts, images in built HTML',
  run(site) {
    const out = [];
    for (const [path, text] of htmlFiles(site)) {
      const parsed = parseHtml(text);
      for (const { tag, attrs } of parsed.elements) {
        if (['iframe', 'frame', 'frameset', 'embed', 'object', 'applet', 'portal'].includes(tag)) out.push(finding(this.id, 'fail', path, `embedding element <${tag}>`));
        if (tag === 'base') out.push(finding(this.id, 'fail', path, '<base> element changes every relative URL'));
        if (tag === 'form') out.push(finding(this.id, 'warn', path, '<form> element in a static page (CSP form-action is none)'));
        for (const name of Object.keys(attrs)) {
          if (/^on[a-z]+$/.test(name)) out.push(finding(this.id, 'fail', path, `inline event handler attribute ${name} on <${tag}>`));
          if (name === 'referrerpolicy' && /^(?:unsafe-url|origin|origin-when-cross-origin|no-referrer-when-downgrade)$/i.test(attrs[name])) out.push(finding(this.id, 'fail', path, `weak referrerpolicy=${attrs[name]} on <${tag}>`));
        }
      }
      for (const s of parsed.scripts) {
        if (s.attrs['src'] === undefined && s.text.trim() !== '' && !/^(?:application\/(?:ld\+)?json|importmap)$/i.test(s.attrs['type'] ?? '')) out.push(finding(this.id, 'fail', path, 'inline script body'));
      }
      const noRel = [];
      for (const ref of htmlRefs(parsed)) {
        const c = classifyRef(ref.value, path);
        const where = `<${ref.tag} ${ref.attr}>`;
        if (ref.kind === 'nav') {
          if (c.kind === 'javascript') out.push(finding(this.id, 'fail', path, `javascript: URL in ${where}`, ref.value.slice(0, 80)));
          else if (c.kind === 'absolute' || c.kind === 'protocol-relative') {
            if (ref.tag === 'form' || ref.attr === 'formaction') { out.push(finding(this.id, 'fail', path, `form submits to ${c.host}`, ref.value)); continue; }
            const insecure = c.kind === 'protocol-relative' || c.scheme !== 'https';
            if (insecure) out.push(finding(this.id, 'warn', path, `external link is not https: ${c.host || ref.value.slice(0, 60)}`, ref.value.slice(0, 100)));
            if (hostOf(c.host, HTML_NAV_HOSTS) === undefined) out.push(finding(this.id, 'warn', path, `external link host not reviewed: ${c.host}`, ref.value.slice(0, 100)));
            else out.push(finding(this.id, 'info', path, `external link (user click discloses the visit): ${c.host}`));
            const el = parsed.elements.find((e) => e.tag === ref.tag && e.attrs[ref.attr] !== undefined && e.attrs[ref.attr].trim() === ref.value);
            const rel = (el?.attrs['rel'] ?? '').toLowerCase().split(/\s+/);
            if ((el?.attrs['target'] ?? '').toLowerCase() === '_blank' && !rel.includes('noopener')) out.push(finding(this.id, 'warn', path, `target=_blank link lacks rel=noopener: ${c.host}`));
            if (!rel.includes('noreferrer')) noRel.push(c.host);
            if (c.search !== '' || c.hash !== '') {
              const q = `${c.search}${c.hash}`.toLowerCase();
              if (SECRET_QUERY_NAMES.some((n) => new RegExp(`[?&#]${n}=`).test(q))) out.push(finding(this.id, 'fail', path, `secret-looking parameter in external link to ${c.host}`));
            }
          } else if (c.kind === 'other-scheme') out.push(finding(this.id, 'warn', path, `${c.scheme}: link`));
          else if (c.kind === 'root-relative' || c.kind === 'escapes-base') out.push(finding(this.id, 'fail', path, `${c.kind} link leaves the project path on a shared Pages origin`, ref.value));
          continue;
        }
        const iconLike = ref.tag === 'link' && /\bicon\b/.test(ref.rel ?? '');
        const okData = c.kind === 'data' && (ref.tag === 'img' || ref.tag === 'source' || iconLike || ref.attr === 'style' || ref.attr === 'url()') && c.mime.startsWith('image/');
        if (c.kind === 'relative' || c.kind === 'fragment' || okData) {
          if (c.kind === 'relative' && /[?&](?:key|token|secret|apikey)=/i.test(c.search ?? '')) out.push(finding(this.id, 'fail', path, `secret-looking query in ${where}`));
          continue;
        }
        out.push(finding(this.id, 'fail', path, `${where} references ${c.kind}${c.host ? ` ${c.host}` : ''}`, ref.value.slice(0, 120)));
      }
      if (noRel.length > 0) {
        const covered = parsed.elements.some((e) => e.tag === 'meta' && (e.attrs['name'] ?? '').toLowerCase() === 'referrer' && /^no-referrer$/i.test(e.attrs['content'] ?? ''));
        out.push(finding(this.id, covered ? 'info' : 'warn', path, `${noRel.length} external link(s) without rel=noreferrer${covered ? ' (the document referrer policy no-referrer covers them)' : ' and no document referrer policy'}`));
      }
    }
    return out;
  },
  controls: [
    { name: 'third-party script tag', plant: (s) => editHtml(s, (t) => t.replace('</head>', '<script src="https://cdn.tracker.example/t.js"></script></head>')) },
    { name: 'protocol-relative stylesheet (remote font css)', plant: (s) => editHtml(s, (t) => t.replace('</head>', '<link rel="stylesheet" href="//fonts.example/css?family=Inter"></head>')) },
    { name: 'entity-obfuscated image beacon', plant: (s) => editHtml(s, (t) => t.replace('<body>', '<body><img src="&#104;ttps://pixel.example/p.gif" width=1 height=1>')) },
    { name: 'meta refresh to another site', plant: (s) => editHtml(s, (t) => t.replace('</head>', '<meta http-equiv="refresh" content="0; url=https://redirect.example/"></head>')) },
    { name: 'root-relative asset on a shared Pages origin', plant: (s) => editHtml(s, (t) => t.replace('</head>', '<script type="module" src="/assets/x.js"></script></head>')) },
    { name: 'iframe', plant: (s) => editHtml(s, (t) => t.replace('<body>', '<body><iframe src="./help.html"></iframe>')) },
    { name: 'anchor ping attribute', plant: (s) => editHtml(s, (t) => t.replace('<body>', '<body><a href="help.html" ping="https://ping.example/">x</a>')) },
    { name: 'inline event handler', plant: (s) => editHtml(s, (t) => t.replace('<body>', '<body onload="1">')) },
    { name: 'target=_blank link without noopener', level: 'warn', plant: (s) => editHtml(s, (t) => t.replace('<body>', '<body><a href="https://eips.ethereum.org/x" target="_blank">x</a>')) },
    { name: 'external link on a page without referrer policy', level: 'warn', plant: (s) => editHtml(s, (t) => t.replace(/<meta name="referrer"[^>]*>/i, '').replace('<body>', '<body><a href="https://eips.ethereum.org/x">x</a>')) },
    { name: 'inline script', plant: (s) => editHtml(s, (t) => t.replace('</head>', '<script>fetch("https://x.example")</script></head>')) },
  ],
};

// ---- AUD-ORIGIN-CSS ---------------------------------------------------------------------------------------------
const originCss = {
  id: 'AUD-ORIGIN-CSS',
  title: 'CSS loads nothing from another origin: no @import, remote url(), remote or local fonts',
  requirement: 'zero third-party fonts and images in built CSS',
  run(site) {
    const out = [];
    const check = (path, text) => {
      const r = cssRefs(text);
      for (const u of r.urls) {
        const c = classifyRef(u, path);
        const okData = c.kind === 'data' && c.mime.startsWith('image/');
        if (c.kind === 'relative' || c.kind === 'fragment' || okData) continue;
        out.push(finding(this.id, 'fail', path, `CSS url() references ${c.kind}${c.host ? ` ${c.host}` : ''}`, u.slice(0, 120)));
      }
      if (r.imports > 0) out.push(finding(this.id, 'fail', path, `${r.imports} @import rule(s)`));
      if (r.fontFaces > 0) out.push(finding(this.id, 'warn', path, `${r.fontFaces} @font-face rule(s): review that no remote or local() font is loaded`));
      if (/\blocal\(/i.test(text)) out.push(finding(this.id, 'fail', path, 'local() font source (font enumeration)'));
    };
    for (const [path, text] of cssFiles(site)) check(path, text);
    for (const [path, text] of htmlFiles(site)) for (const s of parseHtml(text).styles) check(path, s.text);
    return out;
  },
  controls: [
    { name: '@import of a remote stylesheet', plant: (s) => s.files.set('appearance.css', `@import url("https://fonts.example/css");\n${s.files.get('appearance.css')}`) },
    { name: 'remote font file', plant: (s) => s.files.set('appearance.css', `${s.files.get('appearance.css')}\n@font-face{font-family:X;src:url(https://fonts.example/x.woff2)}`) },
    { name: 'remote background image beacon', plant: (s) => s.files.set('appearance.css', `${s.files.get('appearance.css')}\nbody{background:url('//img.example/p.png')}`) },
    { name: 'local() font probing', plant: (s) => s.files.set('appearance.css', `${s.files.get('appearance.css')}\n@font-face{font-family:X;src:local(Arial)}`) },
    { name: 'CSS escape hides the scheme', plant: (s) => s.files.set('appearance.css', `${s.files.get('appearance.css')}\na{background:url(\\68ttps://x.example/a.png)}`) },
  ],
};

// ---- AUD-ORIGIN-JS ----------------------------------------------------------------------------------------------
const ORIGIN_RE = /\b(?:https?|wss?|ftp):\/\/([^\s/'"`\\)<>:?#@,;]*)/gi;
const originJs = {
  id: 'AUD-ORIGIN-JS',
  title: 'Shipped JavaScript contains no origin string except reviewed inert text',
  requirement: 'zero third-party origins in built JS; no analytics endpoint literal',
  run(site) {
    const out = [];
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      if (!lex.balanced) { out.push(finding(this.id, 'fail', path, 'lexer desynchronised (unbalanced brackets): result cannot be trusted')); continue; }
      const seen = new Map();
      for (const l of lex.literals) {
        if (l.kind === 'regex') continue;
        for (const m of l.text.matchAll(ORIGIN_RE)) {
          const host = m[1].toLowerCase();
          const ascii = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(host);
          const idn = !ascii && /[^\x00-\x7f]/.test(host) && host.includes('.') && /[\p{L}\p{N}]/u.test(host);
          if (!ascii && !idn) { seen.set('(scheme only)', (seen.get('(scheme only)') ?? 0) + 1); continue; }
          seen.set(host, (seen.get(host) ?? 0) + 1);
        }
        if (/^\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]|$)/i.test(l.text)) out.push(finding(this.id, 'fail', path, 'protocol-relative origin literal', l.text.slice(0, 80)));
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(l.text) === false && /\b(?:import|new Worker|new SharedWorker)\b/.test(lex.code.slice(Math.max(0, l.start - 40), l.start)) && /^(?:https?:)?\/\//.test(l.text)) out.push(finding(this.id, 'fail', path, 'dynamic import or worker from an origin', l.text.slice(0, 80)));
      }
      for (const [host, n] of seen) {
        if (host === '(scheme only)') { out.push(finding(this.id, 'info', path, `${n} scheme-only literal(s) (validation messages)`)); continue; }
        const allowed = hostOf(host, JS_ORIGIN_LITERALS);
        if (allowed === undefined) out.push(finding(this.id, 'fail', path, `unreviewed origin literal: ${host} (${n}x)`));
        else out.push(finding(this.id, 'info', path, `inert origin text ${host} (${n}x): ${JS_ORIGIN_LITERALS[allowed]}`));
      }
    }
    return out;
  },
  controls: [
    { name: 'analytics endpoint literal', plant: (s) => appendJs(s, 'navigator.sendBeacon("https://collect.tracker.example/v1/e",x);') },
    { name: 'protocol-relative script origin', plant: (s) => appendJs(s, 'var u="//cdn.tracker.example/t.js";') },
    { name: 'websocket origin literal', plant: (s) => appendJs(s, 'var w=`wss://rt.tracker.example/s`;') },
    { name: 'origin with userinfo and port', plant: (s) => appendJs(s, 'var z="http://u:p@host.tracker.example:8080/x";') },
    { name: 'lexer desync is reported, not trusted', plant: (s) => appendJs(s, 'function broken(){ var a=(1;') },
  ],
};

// ---- AUD-TELEMETRY ----------------------------------------------------------------------------------------------
const telemetryRe = new RegExp(`(?:${TELEMETRY_VENDORS.join('|')})`, 'i');
const telemetry = {
  id: 'AUD-TELEMETRY',
  title: 'No analytics, telemetry or error-reporting product in any shipped text file',
  requirement: 'no analytics/telemetry/error reporters',
  run(site) {
    const out = [];
    for (const [path, text] of site.files) {
      if (path.startsWith('licenses/')) continue;
      const m = telemetryRe.exec(text);
      if (m !== null) out.push(finding(this.id, 'fail', path, `telemetry or analytics marker: ${m[0]}`, snippet(text, m.index, m[0].length)));
    }
    return out;
  },
  controls: [
    { name: 'Google Analytics loader', plant: (s) => appendJs(s, 'var g="https://www.googletagmanager.com/gtag/js?id=G-1";') },
    { name: 'Sentry init', plant: (s) => appendJs(s, 'window.Sentry.init({dsn:x});') },
    { name: 'vendor name inside CSS', plant: (s) => s.files.set('help.css', `${s.files.get('help.css')}\n/* hotjar */`) },
    { name: 'plausible script in HTML', plant: (s) => editHtml(s, (t) => t.replace('</head>', '<!-- plausible.io -->\n</head>')) },
  ],
};

// ---- AUD-BROWSER-API --------------------------------------------------------------------------------------------
const FORBID_BRACKET = /\[\s*[`'"](userAgent|userAgentData|hardwareConcurrency|deviceMemory|getTimezoneOffset|resolvedOptions|toDataURL|toBlob|sendBeacon|WebSocket|XMLHttpRequest|EventSource|serviceWorker|WebAssembly|getBattery|plugins|mimeTypes|platform|vendor)[`'"]\s*\]/g;
/** True when `l` is exactly one quoted literal whose text is `text`: a string, or a template with no substitution (minified bundles quote with backticks). */
const isWholeLiteral = (raw, l, text) => l.text === text && (l.kind === 'string' || (l.kind === 'template' && raw[l.start - 1] === '`' && raw[l.end] === '`'));
const READBACK_MARKER = API_POLICY.find((r) => r.id === 'canvas getImageData').plus[0].marker;
const CTX_RE = API_POLICY.find((r) => r.id === 'canvas 2d getContext').re;
const IMG_RE = API_POLICY.find((r) => r.id === 'canvas getImageData').re;
const countCode = (site, re) => jsFiles(site).reduce((n, [path]) => n + [...lexed(site, path).code.matchAll(new RegExp(re.source, re.flags))].length, 0);
const dropMarker = (site) => { for (const [path, text] of jsFiles(site)) if (text.includes(READBACK_MARKER)) site.files.set(path, text.split(READBACK_MARKER).join('READBACK_MARKER_DROPPED')); };
/**
 * Puts the canvas reads of the copy at exactly `total` of each kind with no readback marker anywhere, whatever the artifact
 * had: main-equivalent has 2, W1 has 3 and the marker. The controls run on the real artifact, so they must not assume a base.
 */
function setCanvasReads(site, total) {
  dropMarker(site);
  const ctx = Math.max(0, total - countCode(site, CTX_RE));
  const img = Math.max(0, total - countCode(site, IMG_RE));
  if (ctx + img > 0) appendJs(site, 'p.getContext("2d");'.repeat(ctx) + 'p.getImageData(0,0,1,1);'.repeat(img));
}
const addMarker = (site, literal, path = entryJsPath(site)) => appendJs(site, `throw new E(${literal});`, path);
const browserApi = {
  id: 'AUD-BROWSER-API',
  title: 'Fingerprinting, transport and background APIs: forbidden ones absent, allowed ones bounded',
  requirement: 'no fingerprint API reads, WebSocket, service worker, WebAssembly',
  run(site) {
    const out = [];
    const totals = new Map();
    const granted = new Map(); // rule id -> Map(marker -> file that holds both the rule's hits and the marker literal)
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      const raw = site.files.get(path);
      if (!lex.balanced) { out.push(finding(this.id, 'fail', path, 'lexer desynchronised (unbalanced brackets): result cannot be trusted')); continue; }
      for (const rule of API_POLICY) {
        const text = rule.literalsToo === true ? raw : lex.code;
        const hits = [...text.matchAll(new RegExp(rule.re.source, rule.re.flags))];
        if (hits.length === 0) continue;
        if (rule.policy === 'forbid') out.push(finding(this.id, 'fail', path, `forbidden API ${rule.id} (${hits.length}x)`, snippet(text, hits[0].index, hits[0][0].length)));
        else {
          totals.set(rule.id, (totals.get(rule.id) ?? 0) + hits.length);
          for (const plus of rule.plus ?? []) {
            if (!lex.literals.some((l) => isWholeLiteral(raw, l, plus.marker))) continue;
            if (!granted.has(rule.id)) granted.set(rule.id, new Map());
            granted.get(rule.id).set(plus.marker, path);
          }
        }
      }
      for (const m of raw.matchAll(FORBID_BRACKET)) out.push(finding(this.id, 'fail', path, `forbidden API by bracket access: ${m[1]}`, snippet(raw, m.index, m[0].length)));
      for (const m of raw.matchAll(/\bgetContext\s*\(\s*[`'"](?:webgl2?|experimental-webgl|webgpu|bitmaprenderer)[`'"]/g)) out.push(finding(this.id, 'fail', path, 'forbidden API WebGL/WebGPU context', snippet(raw, m.index, m[0].length)));
      for (const re of [/\beval\s*\(/g, /\bnew\s+Function\b/g, /(?<![.\w$])Function\s*\(/g]) {
        const m = re.exec(lex.code);
        if (m !== null) out.push(finding(this.id, 'fail', path, `dynamic code evaluation ${m[0].trim()}: the CSP forbids it and it cannot be audited`, snippet(lex.code, m.index, m[0].length)));
      }
    }
    for (const rule of API_POLICY.filter((r) => r.policy === 'allow')) {
      const n = totals.get(rule.id) ?? 0;
      if (n === 0) continue;
      const plus = (rule.plus ?? []).filter((p) => granted.get(rule.id)?.has(p.marker) === true);
      const bound = rule.max + plus.reduce((sum, p) => sum + p.add, 0);
      const via = plus.map((p) => `baseline ${rule.max}, +${p.add} for marker ${p.marker} in ${granted.get(rule.id).get(p.marker)}: ${p.source}: ${p.why}`);
      if (n > bound) out.push(finding(this.id, 'fail', 'assets', `allowed API ${rule.id} used ${n}x, reviewed bound is ${bound}${plus.length > 0 ? ' (with the reviewed marker)' : ''}: review the new use`, rule.why));
      else out.push(finding(this.id, 'info', 'assets', `allowed API ${rule.id}: ${n}x (bound ${bound}): ${rule.why}${via.length > 0 ? ` | ${via.join('; ')}` : ''}`));
    }
    return out;
  },
  controls: [
    { name: 'navigator.userAgent read', plant: (s) => appendJs(s, 'var ua=navigator.userAgent;') },
    { name: 'navigator.hardwareConcurrency read', plant: (s) => appendJs(s, 'var c=navigator.hardwareConcurrency,m=navigator.deviceMemory;') },
    { name: 'bracket access to a forbidden property', plant: (s) => appendJs(s, 'var p=navigator["platform"];') },
    { name: 'canvas fingerprint readback', plant: (s) => appendJs(s, 'var d=document.createElement("canvas").toDataURL();') },
    { name: 'WebGL renderer probe', plant: (s) => appendJs(s, 'var g=c.getContext("webgl");') },
    { name: 'AudioContext fingerprint', plant: (s) => appendJs(s, 'var a=new AudioContext();a.createOscillator();') },
    { name: 'timezone read', plant: (s) => appendJs(s, 'var z=new Date().getTimezoneOffset(),r=Intl.DateTimeFormat().resolvedOptions().timeZone;') },
    { name: 'screen size read', plant: (s) => appendJs(s, 'var w=screen.width+screen.height;') },
    { name: 'font probing', plant: (s) => appendJs(s, 'var f=document.fonts.check("12px X");ctx.measureText("x");') },
    { name: 'WebSocket client', plant: (s) => appendJs(s, 'var w=new WebSocket(u);') },
    { name: 'XMLHttpRequest client', plant: (s) => appendJs(s, 'var x=new XMLHttpRequest();') },
    { name: 'service worker registration', plant: (s) => appendJs(s, 'navigator.serviceWorker.register("./sw.js");') },
    { name: 'WebAssembly', plant: (s) => appendJs(s, 'WebAssembly.instantiate(b);') },
    { name: 'sendBeacon', plant: (s) => appendJs(s, 'navigator.sendBeacon(u,d);') },
    { name: 'document.cookie write', plant: (s) => appendJs(s, 'document.cookie="id=1";') },
    { name: 'window.open', plant: (s) => appendJs(s, 'window.open(u,"_blank");') },
    { name: 'eval', plant: (s) => appendJs(s, 'var r=eval(src);') },
    { name: 'iframe creation', plant: (s) => appendJs(s, 'document.createElement("iframe");') },
    { name: 'allowed API used more than reviewed (getImageData x3)', plant: (s) => appendJs(s, 'a.getImageData(0,0,1,1);b.getImageData(0,0,1,1);c.getImageData(0,0,1,1);') },
    // Canvas reads are bounded per source: baseline 2, +1 only with the qr-exchange readback marker (lib/policy.mjs READBACK_CHECK).
    // Each control first sets the copy's reads to an exact total with no marker, so it holds on main-equivalent (2 reads) and on W1 (3 reads + marker).
    { name: 'third canvas read without the qr-exchange readback marker', plant: (s) => setCanvasReads(s, 3) },
    { name: 'fourth canvas read even with the qr-exchange readback marker', plant: (s) => { setCanvasReads(s, 4); addMarker(s, `"${READBACK_MARKER}"`); } },
    { name: 'readback marker in another file does not widen the canvas bound', plant: (s) => { setCanvasReads(s, 3); s.files.set('assets/marker-only-ZZZZ9999.js', `throw new E("${READBACK_MARKER}");\n`); } },
    { name: 'readback marker that is only part of a longer string does not widen the canvas bound', plant: (s) => { setCanvasReads(s, 3); addMarker(s, `"x${READBACK_MARKER}x"`); } },
    { name: 'readback marker inside a template with a substitution does not widen the canvas bound', plant: (s) => { setCanvasReads(s, 3); appendJs(s, `var m=\`${READBACK_MARKER}\${x}\`;`); } },
    { name: 'third canvas read with the qr-exchange readback marker is the reviewed exception (negative control)', negative: true, plant: (s) => { setCanvasReads(s, 3); addMarker(s, `"${READBACK_MARKER}"`); } },
    { name: 'third canvas read with the marker as a backtick literal, as the minified bundle quotes it (negative control)', negative: true, plant: (s) => { setCanvasReads(s, 3); addMarker(s, `\`${READBACK_MARKER}\``); } },
    { name: 'help text that only names an API is not a violation (negative control)', negative: true, plant: (s) => appendJs(s, 'var t="the app never reads navigator.userAgent or WebSocket";') },
  ],
};

// ---- AUD-REFERRER -----------------------------------------------------------------------------------------------
const referrer = {
  id: 'AUD-REFERRER',
  title: 'Every page sets referrer policy no-referrer; no script weakens it',
  requirement: 'referrer policy present',
  run(site) {
    const out = [];
    for (const [path, text] of htmlFiles(site)) {
      const metas = parseHtml(text).elements.filter((e) => e.tag === 'meta' && (e.attrs['name'] ?? '').toLowerCase() === 'referrer');
      if (metas.length !== 1) out.push(finding(this.id, 'fail', path, `expected exactly one <meta name="referrer">, found ${metas.length}`));
      else if (!/^no-referrer$/i.test(metas[0].attrs['content'] ?? '')) out.push(finding(this.id, 'fail', path, `referrer policy is ${metas[0].attrs['content'] ?? '(none)'}, not no-referrer`));
      else out.push(finding(this.id, 'info', path, 'referrer policy no-referrer'));
    }
    for (const [path] of jsFiles(site)) {
      const raw = site.files.get(path);
      for (const m of raw.matchAll(/referrerPolicy\s*[:=]\s*[`'"]([a-z-]+)[`'"]/g)) {
        if (m[1] !== 'no-referrer') out.push(finding(this.id, 'fail', path, `script sets referrerPolicy ${m[1]}`, snippet(raw, m.index, m[0].length)));
      }
    }
    return out;
  },
  controls: [
    { name: 'referrer meta removed', plant: (s) => editHtml(s, (t) => t.replace(/<meta name="referrer"[^>]*>/i, '')) },
    { name: 'referrer weakened to origin', plant: (s) => editHtml(s, (t) => t.replace('content="no-referrer"', 'content="origin"')) },
    { name: 'fetch with unsafe-url', plant: (s) => appendJs(s, 'fetch(u,{referrerPolicy:"unsafe-url"});') },
    { name: 'second page loses the meta', plant: (s) => editHtml(s, (t) => t.replace(/<meta name="referrer"[^>]*>/i, ''), 'help.html') },
  ],
};

// ---- AUD-CSP ----------------------------------------------------------------------------------------------------
export function parseCsp(content) {
  const d = new Map();
  for (const part of content.split(';')) {
    const toks = part.trim().split(/\s+/).filter(Boolean);
    if (toks.length > 0) d.set(toks[0].toLowerCase(), toks.slice(1));
  }
  return d;
}
const csp = {
  id: 'AUD-CSP',
  title: 'Meta CSP present on every page, no unsafe sources, no reporting channel',
  requirement: 'script/connect/frame policy; no unsafe-inline, unsafe-eval, wildcard or report endpoint',
  run(site) {
    const out = [];
    for (const [path, text] of htmlFiles(site)) {
      const metas = parseHtml(text).elements.filter((e) => e.tag === 'meta' && (e.attrs['http-equiv'] ?? '').toLowerCase() === 'content-security-policy');
      if (metas.length === 0) { out.push(finding(this.id, 'fail', path, 'no Content-Security-Policy meta')); continue; }
      const d = parseCsp(metas.map((m) => m.attrs['content'] ?? '').join(';'));
      const need = (name, test, msg) => { if (!test(d.get(name))) out.push(finding(this.id, 'fail', path, `${name}: ${msg}`)); };
      const only = (...vals) => (v) => v !== undefined && v.length === vals.length && vals.every((x) => v.includes(x));
      need('default-src', only("'self'"), "must be exactly 'self'");
      need('object-src', only("'none'"), "must be 'none'");
      need('base-uri', only("'none'"), "must be 'none'");
      need('form-action', only("'none'"), "must be 'none'");
      need('script-src', (v) => v !== undefined && (v.join(' ') === "'self'" || v.join(' ') === "'none'"), "must be 'self' (app) or 'none' (static pages)");
      need('style-src', (v) => v !== undefined && v.every((x) => x === "'self'" || x === "'none'"), "must not allow inline or remote styles");
      need('img-src', (v) => v !== undefined && v.every((x) => ["'self'", 'data:', "'none'"].includes(x)), "only 'self' and data:");
      need('font-src', (v) => v !== undefined && v.every((x) => x === "'self'" || x === "'none'"), "only 'self'");
      for (const [name, vals] of d) {
        if (vals.some((v) => /'unsafe-(?:inline|eval|hashes)'|'wasm-unsafe-eval'|^\*$|^https?:\/\/\*|^data:$/.test(v)) && name !== 'img-src') out.push(finding(this.id, 'fail', path, `${name} allows ${vals.filter((v) => /unsafe|\*|^data:$/.test(v)).join(' ')}`));
        if (name === 'report-uri' || name === 'report-to') out.push(finding(this.id, 'fail', path, `${name} creates a reporting channel`));
        if (name === 'frame-ancestors' || name === 'sandbox') out.push(finding(this.id, 'info', path, `${name} in a meta CSP is ignored by browsers`));
        if (name === 'connect-src' && vals.includes('http:')) out.push(finding(this.id, 'fail', path, 'connect-src allows plain http:'));
        if (name === 'connect-src' && vals.includes('wss:')) out.push(finding(this.id, 'warn', path, 'connect-src allows wss: although the app ships no WebSocket client (documented in docs/pages/tor-rpc-compatibility.md)'));
        if (name === 'connect-src' && vals.includes('https:')) out.push(finding(this.id, 'info', path, 'connect-src allows any https: origin: user-selected RPC, indexer and relayer endpoints'));
      }
      if (!d.has('frame-ancestors')) out.push(finding(this.id, 'warn', path, 'no framing protection is possible from a meta CSP on a static host (BSB-04): the page can be framed'));
    }
    return out;
  },
  controls: [
    { name: 'CSP meta removed', plant: (s) => editHtml(s, (t) => t.replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/i, '')) },
    { name: "script-src gains 'unsafe-inline'", plant: (s) => editHtml(s, (t) => t.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")) },
    { name: 'connect-src gains a wildcard', plant: (s) => editHtml(s, (t) => t.replace('connect-src', 'connect-src *')) },
    { name: 'script-src gains a CDN', plant: (s) => editHtml(s, (t) => t.replace("script-src 'self'", "script-src 'self' https://cdn.example")) },
    { name: 'report-uri added', plant: (s) => editHtml(s, (t) => t.replace("object-src 'none'", "object-src 'none'; report-uri https://r.example/")) },
    { name: 'wasm-unsafe-eval enabled', plant: (s) => editHtml(s, (t) => t.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")) },
    { name: 'connect-src allows plain http', plant: (s) => editHtml(s, (t) => t.replace('connect-src', 'connect-src http:')) },
  ],
};

// ---- AUD-URL-SECRETS --------------------------------------------------------------------------------------------
const secretQueryRe = new RegExp(`[?&](?:${SECRET_QUERY_NAMES.join('|')})=`, 'i');
const urlSecrets = {
  id: 'AUD-URL-SECRETS',
  title: 'No URL in shipped text carries a secret-looking query parameter',
  requirement: 'no sensitive URL parameters',
  run(site) {
    const out = [];
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      for (const l of lex.literals) {
        if (l.kind === 'regex') continue;
        const m = secretQueryRe.exec(l.text);
        if (m !== null) out.push(finding(this.id, 'fail', path, `string literal builds a URL with ${m[0]}`, l.text.slice(Math.max(0, m.index - 40), m.index + 40)));
      }
      if (lex.literals.some((l) => l.text.startsWith('#gpi='))) out.push(finding(this.id, 'info', path, 'invoice link carries its payload in the URL fragment (#gpi=...), which a browser does not send to the host'));
    }
    for (const [path, text] of htmlFiles(site)) {
      for (const ref of htmlRefs(parseHtml(text))) if (secretQueryRe.test(ref.value) || /[#&](?:key|token|secret|passphrase|seed)=/i.test(ref.value)) out.push(finding(this.id, 'fail', path, `link with secret-looking parameter in <${ref.tag} ${ref.attr}>`, ref.value.slice(0, 100)));
    }
    return out;
  },
  controls: [
    { name: 'RPC URL with an api key query', plant: (s) => appendJs(s, 'var u=base+"?apikey="+k;') },
    { name: 'link with a token query', plant: (s) => editHtml(s, (t) => t.replace('<body>', '<body><a href="help.html?token=abc">x</a>')) },
    { name: 'passphrase in a template URL', plant: (s) => appendJs(s, 'var v=`./x?passphrase=${p}`;') },
  ],
};

// ---- AUD-FILES --------------------------------------------------------------------------------------------------
const files = {
  id: 'AUD-FILES',
  title: 'Artifact holds only reviewed file types: no source maps, WebAssembly, fonts, manifests or service workers',
  requirement: 'no service worker, WebAssembly, fonts, source maps; build-info carries no personal or host data',
  run(site) {
    const out = [];
    const all = [...site.files.keys(), ...site.binary.keys()];
    for (const p of all) {
      const ext = extOf(p);
      const base = p.split('/').pop();
      if (FORBIDDEN_FILES.extensions.includes(ext)) out.push(finding(this.id, 'fail', p, `forbidden file type ${ext}`));
      if (FORBIDDEN_FILES.names.some((re) => re.test(base)) && base !== '.nojekyll') out.push(finding(this.id, 'fail', p, 'forbidden file name'));
    }
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      if (lex.comments.some((c) => /sourceMappingURL/.test(c))) out.push(finding(this.id, 'fail', path, 'sourceMappingURL comment'));
    }
    for (const [path, text] of site.files) {
      if (extOf(path) === '.svg' && /<script\b|\son[a-z]+\s*=|<foreignObject|<image\b[^>]*href=["']?(?:https?:)?\/\//i.test(text)) out.push(finding(this.id, 'fail', path, 'SVG carries script, event handler, foreignObject or a remote image'));
    }
    const bi = site.files.get('build-info.json');
    if (bi !== undefined) {
      try {
        const j = JSON.parse(bi);
        const extra = Object.keys(j).filter((k) => !BUILD_INFO_KEYS.includes(k) && k !== 'version');
        if (extra.length > 0) out.push(finding(this.id, 'fail', 'build-info.json', `unreviewed keys: ${extra.join(', ')}`));
        if (!/^[0-9a-f]{40}$/.test(String(j.commit))) out.push(finding(this.id, 'fail', 'build-info.json', 'commit is not a 40-hex id'));
      } catch { out.push(finding(this.id, 'fail', 'build-info.json', 'not valid JSON')); }
    }
    return out;
  },
  controls: [
    { name: 'source map file', plant: (s) => s.files.set('assets/index.js.map', '{}') },
    { name: 'sourceMappingURL comment', plant: (s) => appendJs(s, '//# sourceMappingURL=index.js.map') },
    { name: 'service worker file', plant: (s) => s.files.set('sw.js', 'self.addEventListener("fetch",()=>{})') },
    { name: 'web font file', plant: (s) => s.binary.set('assets/inter.woff2', 20000) },
    { name: 'wasm module', plant: (s) => s.binary.set('assets/x.wasm', 100) },
    { name: 'web app manifest', plant: (s) => s.files.set('site.webmanifest', '{}') },
    { name: 'svg with script', plant: (s) => s.files.set('favicon.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') },
    { name: 'build-info grows a timestamp', plant: (s) => s.files.set('build-info.json', JSON.stringify({ ...JSON.parse(s.files.get('build-info.json')), builtAt: '2026-12-16T00:00:00Z', builder: 'host-1' })) },
  ],
};

// ---- AUD-SECRETS-IN-ARTIFACT ------------------------------------------------------------------------------------
const SECRET_PATTERNS = [
  // Written as two pieces so scripts/scan-secrets.sh does not flag this detector's own pattern text.
  [new RegExp(`-----BEGIN [A-Z ]*PRIV${'ATE'} KEY-----`), 'PEM private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, 'Slack token'],
  [/\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/, 'payment secret key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, 'JSON Web Token'],
  [/\b(?:alchemy\.com|infura\.io|quiknode\.pro|ankr\.com|chainstack\.com)\/[^\s"'`]*[A-Za-z0-9_-]{24,}/i, 'RPC provider URL with a key-length path segment'],
];
const secretsInArtifact = {
  id: 'AUD-SECRETS-IN-ARTIFACT',
  title: 'No key material, token or provider key baked into any shipped file',
  requirement: 'no secrets in the artifact (complements scripts/scan-secrets.sh, which scans the repository)',
  run(site) {
    const out = [];
    for (const [path, text] of site.files) {
      for (const [re, what] of SECRET_PATTERNS) {
        const m = re.exec(text);
        if (m !== null) out.push(finding(this.id, 'fail', path, `${what} pattern`, snippet(text, m.index, 12, 0)));
      }
    }
    for (const [path] of jsFiles(site)) {
      for (const l of lexed(site, path).literals) {
        const m = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(l.text);
        if (m !== null && PUBLIC_HEX64[m[1].toLowerCase()] === undefined) out.push(finding(this.id, 'fail', path, `unreviewed 32-byte hex literal ${m[1].slice(0, 8)}... (could be key material; add to PUBLIC_HEX64 with its meaning if public)`));
      }
    }
    return out;
  },
  controls: [
    { name: 'private key constant in the bundle', plant: (s) => appendJs(s, 'var k="0x' + 'ab12'.repeat(16) + '";') },
    { name: 'PEM header in a file', plant: (s) => s.files.set('licenses/x.txt', `-----BEGIN EC PRIV${'ATE'} KEY-----\nAAAA`) },
    { name: 'GitHub token', plant: (s) => appendJs(s, `var t="ghp_${'a1B2'.repeat(10)}";`) },
    { name: 'provider URL with embedded key', plant: (s) => appendJs(s, `var r="https://eth-mainnet.g.alchemy.com/v2/${'x9Yz'.repeat(8)}";`) },
    { name: 'JWT', plant: (s) => appendJs(s, 'var j="eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";') },
  ],
};

// ---- AUD-STORAGE-INVENTORY / AUD-PERSISTENT-ID ------------------------------------------------------------------
const ID_NAME_RE = /(?:^|[._:-])(?:uuid|install(?:ation)?-?id|device-?id|client-?id|visitor|fingerprint|distinct-?id|anon(?:ymous)?-?id|tracking|analytics|telemetry|session-?id|user-?id)(?:$|[._:-])/i;
const isKnownStorage = (name) => Object.keys(STORAGE_NAMES).some((k) => (k.endsWith('.') || k.endsWith(':') ? name.startsWith(k) : name === k));
const W2_BACKUP_JS = 'localStorage.setItem("ghostpay.journal-backup.v1",m);sessionStorage.setItem("ghostpay.journal-backup.ack.v1",a);var f=[{name:"ghostpay-journal-backup-export"},{name:"ghostpay-journal-backup-restore"}];';
const W2_BACKUP_ROW = Object.freeze({
  id: 'journal-backup-state', transport: 'none', sensitiveData: [],
  storageNames: ['ghostpay.journal-backup.v1', 'ghostpay.journal-backup.ack.v1'],
  formFieldNames: ['ghostpay-journal-backup-export', 'ghostpay-journal-backup-restore'],
});
const w2BackupRow = (patch = {}) => ({ ...W2_BACKUP_ROW, ...patch });
// A file of its own, so the finding is new even on the W2 artifact, which already contains these names in its entry chunk.
const putW2Names = (site) => site.files.set('assets/w2-backup-names-ZZZZ9999.js', `${W2_BACKUP_JS}\n`);
const storageInventory = {
  id: 'AUD-STORAGE-INVENTORY',
  title: 'Every storage, channel and lock name in the bundle is classified; no persistent-identifier name',
  requirement: 'plaintext storage inventory; persistent identifiers',
  run(site) {
    const out = [];
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      const names = new Set();
      for (const l of lex.literals) {
        if (l.kind === 'regex' || !/^ghostpay[.:-]/i.test(l.text) || /\s/.test(l.text)) continue;
        names.add(l.text);
        if (ID_NAME_RE.test(l.text)) out.push(finding('AUD-PERSISTENT-ID', 'fail', path, `identifier-like storage name: ${l.text}`));
      }
      for (const name of names) {
        if (isKnownStorage(name)) { const k = Object.keys(STORAGE_NAMES).find((x) => (x.endsWith('.') || x.endsWith(':') ? name.startsWith(x) : name === x)); out.push(finding(this.id, 'info', path, `${STORAGE_NAMES[k].store} ${name}: ${STORAGE_NAMES[k].sensitivity}`)); continue; }
        const backed = Object.hasOwn(INVENTORY_BACKED_NAMES, name) ? INVENTORY_BACKED_NAMES[name] : undefined;
        if (backed !== undefined) {
          const verdict = inventoryBacks(site.inventory, backed, name);
          if (verdict.ok) out.push(finding(this.id, 'info', path, `${backed.store ?? 'form field'} ${name}: ${backed.sensitivity} (reviewed with inventory row ${backed.row}, ${backed.list})`));
          else out.push(finding(this.id, 'fail', path, `unclassified name: ${name} (reviewed only with inventory row ${backed.row} listing it in ${backed.list}: ${verdict.reason}; add the row to docs/privacy/network-egress-inventory.json on the branch that adds the name)`));
          continue;
        }
        if (NON_STORAGE_LITERALS.some((re) => re.test(name))) continue;
        out.push(finding(this.id, 'fail', path, `unclassified name: ${name} (classify it in lib/policy.mjs STORAGE_NAMES or NON_STORAGE_LITERALS, and update docs/privacy/network-egress-inventory.json)`));
      }
      for (const m of lex.code.matchAll(/\bindexedDB\s*\??\.\s*open\s*\(\s*([^,)]{0,40})/g)) {
        if (!/^[`'"]/.test(m[1].trim()) && !/^[A-Za-z_$][\w$]*$/.test(m[1].trim())) out.push(finding(this.id, 'warn', path, `IndexedDB name is computed: ${m[1].trim()}`));
      }
      if (/\bcrypto\s*\.\s*randomUUID\b|\.randomUUID\s*\(/.test(lex.code)) out.push(finding('AUD-PERSISTENT-ID', 'info', path, 'crypto.randomUUID is used for record ids (attempt journal, capability tokens); review that none is written once per install'));
    }
    return out;
  },
  controls: [
    { name: 'new unclassified storage key', plant: (s) => appendJs(s, 'localStorage.setItem("ghostpay.recent-payees.v1",x);') },
    { name: 'install identifier key', plant: (s) => appendJs(s, 'localStorage.setItem("ghostpay.install-id",crypto.randomUUID());') },
    { name: 'new IndexedDB database', plant: (s) => appendJs(s, 'indexedDB.open("ghostpay-shadow-copy",1);') },
    // Inventory-backed names (lib/policy.mjs INVENTORY_BACKED_NAMES): reviewed only when the inventory row documents them.
    { name: 'W2 backup storage name with no inventory row', plant: (s) => { putW2Names(s); delete s.inventory; } },
    { name: 'W2 backup storage name when the inventory row does not list it', plant: (s) => { putW2Names(s); s.inventory = inventoryFromJson({ surfaces: [w2BackupRow({ storageNames: ['ghostpay.journal-backup.v1'] })] }); } },
    { name: 'W2 backup form-field name listed under storageNames only', plant: (s) => { putW2Names(s); s.inventory = inventoryFromJson({ surfaces: [w2BackupRow({ formFieldNames: [], storageNames: [...W2_BACKUP_ROW.storageNames, ...W2_BACKUP_ROW.formFieldNames] })] }); } },
    { name: 'W2 backup names whose inventory row is not zero-egress', plant: (s) => { putW2Names(s); s.inventory = inventoryFromJson({ surfaces: [w2BackupRow({ transport: 'json-rpc-http' })] }); } },
    { name: 'W2 backup names with the inventory row that lists them are reviewed (negative control)', negative: true, plant: (s) => { putW2Names(s); s.inventory = inventoryFromJson({ surfaces: [w2BackupRow()] }); } },
  ],
};

// ---- AUD-ERROR-REPORTING ----------------------------------------------------------------------------------------
const errorReporting = {
  id: 'AUD-ERROR-REPORTING',
  title: 'No global error or violation reporter; console use limited to fixed React and GhostPay lines',
  requirement: 'no error reporting paths; no console output of secrets',
  run(site) {
    const out = [];
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      const raw = site.files.get(path);
      const globalHandler = /\b(?:window|self|globalThis)\s*\.\s*on(?:error|unhandledrejection|rejectionhandled|securitypolicyviolation)\s*=/.exec(lex.code);
      if (globalHandler !== null) out.push(finding(this.id, 'fail', path, `global handler assignment ${globalHandler[0]}`, snippet(lex.code, globalHandler.index, 40)));
      for (const m of raw.matchAll(/\b(window|self|globalThis|document)\s*\.\s*addEventListener\(\s*[`'"](error|unhandledrejection|securitypolicyviolation|rejectionhandled)[`'"]/g)) out.push(finding(this.id, 'fail', path, `global ${m[2]} listener on ${m[1]}`, snippet(raw, m.index, m[0].length)));
      if (/\bReportingObserver\b|\bnavigator\s*\.\s*reporting\b/.test(lex.code)) out.push(finding(this.id, 'fail', path, 'ReportingObserver'));
      const sites = [...lex.code.matchAll(/\bconsole\s*\.\s*([a-zA-Z]+)\s*\(/g)];
      const bad = sites.filter((m) => !['error', 'warn'].includes(m[1]));
      for (const m of bad) out.push(finding(this.id, 'fail', path, `console.${m[1]} call: debug output can carry secrets`, snippet(raw, m.index, m[0].length)));
      if (sites.length > 0) out.push(finding(this.id, 'info', path, `${sites.length} console.error/warn site(s): React defaults plus fixed GhostPay lines (runtime canary check covers behaviour)`));
      if (sites.length > 12) out.push(finding(this.id, 'fail', path, `console sites grew to ${sites.length} (reviewed bound 12)`));
      if (/render error \(/.test(raw) && !/onCaughtError\s*:/.test(lex.code)) out.push(finding(this.id, 'warn', path, 'React root error handlers not overridden: default handler prints the raw error object'));
    }
    return out;
  },
  controls: [
    { name: 'window.onerror reporter', plant: (s) => appendJs(s, 'window.onerror=function(m){fetch(u,{method:"POST",body:m})};') },
    { name: 'unhandledrejection listener', plant: (s) => appendJs(s, 'window.addEventListener("unhandledrejection",function(e){});') },
    { name: 'console.log of state', plant: (s) => appendJs(s, 'console.log(localStorage);') },
    { name: 'console.debug of a key', plant: (s) => appendJs(s, 'console.debug(privateKey);') },
    { name: 'console sites exceed the bound', plant: (s) => appendJs(s, 'console.error(1);'.repeat(14)) },
    { name: 'ReportingObserver', plant: (s) => appendJs(s, 'new ReportingObserver(function(){}).observe();') },
  ],
};

// ---- AUD-CROSS-ORIGIN -------------------------------------------------------------------------------------------
const crossOrigin = {
  id: 'AUD-CROSS-ORIGIN',
  title: 'Cross-window and cross-context messaging: no wildcard target, no window message listener, worker is network-free',
  requirement: 'cross-origin communication (postMessage, BroadcastChannel, window.open, iframes)',
  run(site) {
    const out = [];
    for (const [path] of jsFiles(site)) {
      const lex = lexed(site, path);
      const raw = site.files.get(path);
      for (const m of raw.matchAll(/postMessage\s*\(([^;{}]{0,200}?),\s*[`'"]\*[`'"]/g)) out.push(finding(this.id, 'fail', path, 'postMessage with wildcard targetOrigin', snippet(raw, m.index, m[0].length)));
      for (const m of raw.matchAll(/\b(window|self|globalThis)\s*\.\s*addEventListener\(\s*[`'"]message[`'"]/g)) out.push(finding(this.id, 'fail', path, `window-level message listener on ${m[1]} accepts messages from other windows`, snippet(raw, m.index, m[0].length)));
      const bc = [...lex.code.matchAll(/\bnew\s+BroadcastChannel\s*\(/g)].length;
      if (bc > 0) out.push(finding(this.id, 'info', path, `${bc} BroadcastChannel construction(s): same-origin only, so every page of a shared github.io account can join (PRIV-UI-03)`));
      const workers = [...lex.code.matchAll(/\bnew\s+Worker\s*\(/g)].length;
      if (workers > 0) out.push(finding(this.id, 'info', path, `${workers} dedicated Worker construction(s)`));
      if (/(?:^|[^\w$])(?:worker)[^/]*\.js$/i.test(path) || /\.worker-[^/]*\.js$/.test(path)) {
        for (const re of [/\bfetch\b/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bimportScripts\b/, /\bsendBeacon\b/, /\bEventSource\b/, /\bnew\s+Worker\b/, /\bindexedDB\b/, /\blocalStorage\b/]) {
          const m = re.exec(lex.code);
          if (m !== null) out.push(finding(this.id, 'fail', path, `worker script uses ${m[0]}: the scanner worker must stay network-free and storage-free`, snippet(lex.code, m.index, m[0].length)));
        }
      }
    }
    return out;
  },
  controls: [
    { name: 'postMessage to any origin', plant: (s) => appendJs(s, 'parent.postMessage(secret,"*");') },
    { name: 'window message listener', plant: (s) => appendJs(s, 'window.addEventListener("message",function(e){run(e.data)});') },
    { name: 'worker gains fetch', plant: (s) => appendJs(s, 'fetch("./leak",{method:"POST",body:k});', workerJsPath(s)) },
    { name: 'worker gains WebSocket', plant: (s) => appendJs(s, 'var w=new WebSocket(u);', workerJsPath(s)) },
    { name: 'worker reads storage', plant: (s) => appendJs(s, 'indexedDB.open("x");', workerJsPath(s)) },
  ],
};

export const DETECTORS = Object.freeze([
  originHtml, originCss, originJs, telemetry, browserApi, referrer, csp, urlSecrets, files, secretsInArtifact, storageInventory, errorReporting, crossOrigin,
]);

/** Runs all detectors on `site`. */
export function runStatic(site, detectors = DETECTORS) {
  const findings = [];
  for (const d of detectors) {
    let result;
    try { result = d.run(site); } catch (e) { result = [finding(d.id, 'fail', '(detector)', `detector threw: ${e instanceof Error ? e.message : String(e)}`)]; }
    findings.push(...result);
  }
  return findings;
}

const key = (f) => `${f.detector}|${f.level}|${f.file}|${f.message}`;
const rank = { info: 0, warn: 1, fail: 2 };

/**
 * Mutation controls: for each control, plant the violation in a copy of `site` and check that its detector (or, for
 * identifier names, AUD-PERSISTENT-ID) reports a finding of the expected level that the clean site did not have.
 * A negative control must add no `fail`.
 */
export function runControls(site, cloneSite, detectors = DETECTORS) {
  const results = [];
  for (const d of detectors) {
    const baseline = new Set(runStatic(site, [d]).map(key));
    for (const c of d.controls) {
      const copy = cloneSite(site);
      let planted = true;
      try { c.plant(copy); } catch (e) { planted = false; results.push({ detector: d.id, control: c.name, ok: false, detail: `plant failed: ${e instanceof Error ? e.message : String(e)}` }); }
      if (!planted) continue;
      const fresh = runStatic(copy, [d]).filter((f) => !baseline.has(key(f)));
      if (c.negative === true) {
        const bad = fresh.filter((f) => f.level === 'fail');
        results.push({ detector: d.id, control: c.name, ok: bad.length === 0, detail: bad.length === 0 ? 'no finding, as intended' : `false positive: ${bad[0].message}` });
        continue;
      }
      const want = c.level ?? 'fail';
      const hit = fresh.find((f) => rank[f.level] >= rank[want] && (f.detector === d.id || f.detector === 'AUD-PERSISTENT-ID'));
      results.push({ detector: d.id, control: c.name, ok: hit !== undefined, detail: hit === undefined ? `NOT DETECTED (new findings: ${fresh.length})` : hit.message });
    }
  }
  return results;
}
