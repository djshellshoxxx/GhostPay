// Content-level release-exclusion scan of a built lean site (owner stop-work directive, AGENTS.md 2026-11-25).
//
// verify-release-exclusions.mjs proves by module provenance which source files were rendered. That cannot see product
// copy, routes or switches that reach the site through a core module, a locale catalog or a static page. This scan
// reads the emitted text itself: HTML, JavaScript, JSON (locale chunks, build info), CSS, SVG, shipped text files and
// any other file whose bytes are valid UTF-8 text.
//
// Three rule kinds, each tied to a stopped product:
//   name  product names and product-specific phrases (GhostID, GhostPOS, merchant dashboard, off-ramp, device sync, ...)
//   route a stopped-product hash route or view selector (`#/ghostid`, `?view=store`, ...)
//   flag  a VITE_* build switch name; Vite inlines every import.meta.env read, so any surviving name is unexpected
//
// Allowlist: only reviewed text that tells the user a product is NOT available (disclosure copy) or that is not
// product copy at all. Every entry names its rule, the file it applies to, a pattern that must cover the exact span of
// the hit, and a reason. Unused entries are reported so the list cannot silently outlive the copy it reviewed.
//
// Before matching, each file is normalised (normalizeEmittedText): HTML numeric and a few named entities are decoded,
// zero-width and soft-hyphen characters are removed and the text is NFKC-folded, so `Ghost&#73;D`, `Ghost&nbsp;ID`,
// a zero-width space inside a name and fullwidth letters are seen. Names also match their plural (`GhostIDs`,
// `Storefronts`, `off-ramps`, `tip jars`) and `GhostIdentity`; a possessive already matches.
// Limitations (a pattern scan is not a proof): a name written with \u or \x escapes, split across concatenated strings
// or HTML tags, written with homoglyphs of other scripts or in a non-UTF-8 encoding (UTF-16 text contains NUL bytes and
// is skipped as binary) is not seen. A file outside TEXT_FILE is read only when its bytes are valid UTF-8 text, so a text
// payload named like an image or font is scanned and a real binary is not. Module provenance
// (verify-release-exclusions.mjs) stays the primary proof.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Text formats emitted into the lean site. Any other file is scanned only when its bytes are valid UTF-8 text (`looksLikeText`). */
export const TEXT_FILE = /\.(?:html?|[cm]?js|json|webmanifest|css|svg|txt|md|xml|map)$/i;
/** Extensionless files (`_headers`, `_redirects`, `.nojekyll`) are scanned as text too. */
const isText = (name) => TEXT_FILE.test(name) || !/\.[A-Za-z0-9]+$/.test(name.replace(/^\./, ''));
const UTF8 = new TextDecoder('utf-8', { fatal: true });
/**
 * A file outside TEXT_FILE (an image, a font, wasm) that holds plain text under a binary name would otherwise pass
 * unread. Real binaries contain NUL bytes or invalid UTF-8; UTF-16 text is such a case and is not read (a limitation).
 */
function looksLikeText(buf) {
  if (buf.includes(0)) return false;
  try {
    UTF8.decode(buf);
    return true;
  } catch {
    return false;
  }
}
const CONTEXT = 120;

const NAMED_ENTITIES = Object.freeze({ nbsp: '\u00a0', shy: '\u00ad', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d' });
const codePoint = (n) => (Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : undefined);

/**
 * The text a reader or a browser would see, for matching only (the file on disk is not changed): numeric character
 * references (semicolon optional, as browsers accept) and a few named whitespace/format entities are decoded, soft
 * hyphens and zero-width characters are removed, and the result is NFKC-folded (fullwidth and other compatibility
 * letters). A malformed or out-of-range reference is left as written.
 */
export function normalizeEmittedText(text) {
  return text
    .replace(/&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));?/g, (m, hex, dec, name) => {
      if (name !== undefined) return /;$/.test(m) && Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : m;
      return codePoint(hex !== undefined ? Number.parseInt(hex, 16) : Number(dec)) ?? m;
    })
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
    .normalize('NFKC');
}

/** @typedef {{ id: string; product: string; kind: 'name' | 'route' | 'flag'; re: RegExp }} ContentRule */

/** Case-insensitive letters without the `i` flag, so the end guard below can stay case-sensitive. */
const ci = (part) => part.replace(/[a-z]/g, (ch) => `[${ch}${ch.toUpperCase()}]`);
/**
 * A product phrase: words joined by an optional space, `_` or `-`. No leading word boundary, an optional plural `s`
 * and a case-sensitive end guard `(?![a-z])`, so camelCase and minified identifiers match (`useGhostId`,
 * `ghostIdOfflineReview`, `merchantDashboardView`, `offRampPanel`) and so do plurals (`GhostIDs`, `Storefronts`,
 * `off-ramps`, `tip jars`), while a longer lowercase word does not (`ghostidea`, `ghostposition`, `ghostposes`).
 */
const phrase = (...parts) => `${parts.map(ci).join(String.raw`[\s_-]?`)}${ci('s')}?(?![a-z])`;
const rule = (id, product, ...phrases) => ({ id, product, kind: 'name', re: new RegExp(phrases.join('|'), 'g') });

/** @type {readonly ContentRule[]} Global regexps; product-specific phrases only, never a shared-core word on its own. */
export const CONTENT_RULES = Object.freeze([
  rule('F01-name', 'F01 GhostTips', phrase('ghost', 'tips?'), phrase('tip', 'jar')),
  rule('F02-name', 'F02 GhostStore', phrase('ghost', 'store'), phrase('storefront')),
  rule('F04-name', 'F04 Merchant dashboard', phrase('merchant', 'dashboard')),
  rule('F08-name', 'F08 GhostID', phrase('ghost', 'id'), phrase('ghost', 'identit(?:y|ies)')),
  rule('F09-name', 'F09 GhostPOS', phrase('ghost', 'pos'), phrase('points?', 'of', 'sale'), phrase('pos', 'terminal')),
  rule('F11-name', 'F11 GhostTeams', phrase('ghost', 'teams?')),
  rule('F12-name', 'F12 GhostBridge', phrase('ghost', 'bridge'), phrase('p2p', 'off', 'ramp')),
  rule('F13-name', 'F13 Fiat conversion', phrase('fiat', 'conversion'), phrase('off', 'ramp')),
  rule('F14-name', 'F14 Multi-chain routing', phrase('multi', 'chain', 'rout(?:e|es|er|ing)?'), phrase('cross', 'chain')),
  rule('P07-name', 'P07 Device sync', phrase('device', 'sync(?:ing|ed|hronisation|hronization)?')),
  {
    id: 'stopped-route', product: 'stopped-product route', kind: 'route',
    re: /(?:#\/|[?&#]view=)(?:ghost[-_]?)?(?:tips?(?:jar)?|store|storefront|catalog|dashboard|analytics|id|identity|pos|terminal|teams?|bridge|off[-_]?ramp|fiat|sync|device[-_]?sync|routing|multi[-_]?chain)\b/gi,
  },
  { id: 'build-flag', product: 'build-time activation switch', kind: 'flag', re: /\bVITE_[A-Z0-9_]+\b/g },
].map((r) => Object.freeze(r)));

/**
 * @typedef {{ rule: string; file: RegExp; context?: RegExp; tail?: RegExp; region?: RegExp; reason: string }} AllowEntry
 * `file` matches the site-relative path; `context` must match the text window around the hit and `tail` the text that
 * starts at the hit; `region` is matched against the whole file and the hit must lie inside its match, for reviewed
 * spans longer than the context window. A region is admitted only when it matches exactly once in the file: two or more
 * matches (a copy appended or planted next to the genuine one) admit nothing, report every hit and fail the file. At
 * least one of the three is required (checked at load), so no entry admits a bare product name.
 */

/** @type {readonly AllowEntry[]} Reviewed against apps/web/help.html, apps/web/locales/en.json and src/i18n/securityKeys.ts. */
export const CONTENT_ALLOWLIST = Object.freeze([
  {
    rule: 'F04-name', file: /^help\.html$/,
    context: /Aggregate merchant dashboard \(totals and records\)<\/th><td><span class="status status-unsupported">Unsupported<\/span> beta and v1\.0/,
    reason: 'Disclosure copy: the feature table marks the merchant dashboard Unsupported for beta and v1.0 and says ordinary invoice status remains.',
  },
  {
    rule: 'F09-name', file: /^help\.html$/,
    context: /Point-of-sale terminal and NFC<\/th><td><span class="status status-unsupported">Unsupported<\/span> beta and v1\.0/,
    reason: 'Disclosure copy: the feature table marks the POS terminal Unsupported for beta and v1.0 and says ordinary invoice QR remains.',
  },
  {
    rule: 'P07-name', file: /^assets\/[\w-]+\.js$/,
    context: /Downloads, backups and device sync may keep a copy\./,
    reason: 'Shared-core retention warning (requestFile.downloadHint): operating-system or cloud sync of a downloaded file may keep a copy. It is not GhostPay P07 device synchronization.',
  },
  {
    rule: 'F08-name', file: /^assets\/index-[\w-]+\.js$/,
    // The whole `ghostIdOfflineReview:[...]` array literal of the shared translation-safety table
    // (SECURITY_KEY_GROUPS in apps/web/src/i18n/securityKeys.ts): only quoted `ghostId.review.<Word>` entries, nothing
    // else. A key used anywhere else (a t(...) call site, `"key":"copy"`, another array) is outside the region. The copy
    // itself is stripped from lean catalogs (LEAN_STRIPPED_MESSAGE_PREFIXES in apps/web/scripts/stoppedProducts.mjs).
    region: /ghostIdOfflineReview:\[(?:[`'"]ghostId\.review\.[A-Za-z]+[`'"],)*[`'"]ghostId\.review\.[A-Za-z]+[`'"],?\]/g,
    reason: 'Not product copy: i18n key identifiers in the shared security-key table; no message text ships and no lean module renders them.',
  },
].map((e) => {
  if (!(e.context instanceof RegExp) && !(e.tail instanceof RegExp) && !(e.region instanceof RegExp)) throw new Error(`content allowlist entry ${e.rule} has no context, tail or region pattern`);
  if (e.region instanceof RegExp && !e.region.global) throw new Error(`content allowlist entry ${e.rule} region pattern must be global`);
  if (typeof e.reason !== 'string' || e.reason.length < 20) throw new Error(`content allowlist entry ${e.rule} has no reason`);
  return Object.freeze(e);
}));

function walkFiles(siteDir) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue; // checkSiteExclusions reports symlinks; never follow one here
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files.push(relative(siteDir, full).split(sep).join('/'));
    }
  };
  walk(siteDir);
  return files;
}

/** Scans one text for every rule. Returns hits { rule, product, kind, match, index, context }. */
export function scanText(text, rules = CONTENT_RULES) {
  const hits = [];
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      const start = Math.max(0, m.index - CONTEXT);
      hits.push({
        rule: rule.id, product: rule.product, kind: rule.kind, match: m[0], index: m.index,
        contextIndex: m.index - start, context: text.slice(start, m.index + m[0].length + CONTEXT), tail: text.slice(m.index, m.index + m[0].length + CONTEXT),
      });
    }
  }
  return hits;
}

/** Accept this hit only when its entire span belongs to an occurrence of the reviewed phrase. */
function reviewedContextCoversHit(pattern, hit) {
  const occurrences = new RegExp(pattern.source, pattern.global ? pattern.flags : pattern.flags + 'g');
  const hitEnd = hit.contextIndex + hit.match.length;
  for (const occurrence of hit.context.matchAll(occurrences)) {
    if (occurrence.index <= hit.contextIndex && hitEnd <= occurrence.index + occurrence[0].length) return true;
  }
  return false;
}

/** Every match of a whole-file region pattern. Admission needs exactly one: see AllowEntry. */
function regionMatches(pattern, text) {
  return Array.from(text.matchAll(pattern), (m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** Accept this hit only when its entire span lies inside the single match of a whole-file region pattern. */
function regionCoversHit(matches, hit) {
  const hitEnd = hit.index + hit.match.length;
  return matches.length === 1 && matches[0].start <= hit.index && hitEnd <= matches[0].end;
}

/**
 * Scans every emitted text file of a site directory. Returns { problems, unusedAllow, files, hits }: problems lists
 * each non-allowlisted hit; unusedAllow lists allowlist entries that matched nothing (stale review).
 */
export function scanSiteContent(siteDir, { allowlist = CONTENT_ALLOWLIST, rules = CONTENT_RULES } = {}) {
  const problems = [];
  let rootStat;
  try {
    rootStat = lstatSync(siteDir);
  } catch (e) {
    return { problems: [`cannot inspect site directory ${siteDir}: ${e instanceof Error ? e.message : String(e)}`], unusedAllow: [], files: 0, hits: 0 };
  }
  if (rootStat.isSymbolicLink()) {
    return { problems: [`site directory is a symlink (refused): ${siteDir}`], unusedAllow: [], files: 0, hits: 0 };
  }
  if (!rootStat.isDirectory()) {
    return { problems: [`site directory is not a directory: ${siteDir}`], unusedAllow: [], files: 0, hits: 0 };
  }
  const used = new Set();
  let hitCount = 0;
  const files = [];
  for (const rel of walkFiles(siteDir)) {
    let text;
    try {
      const bytes = readFileSync(join(siteDir, ...rel.split('/')));
      if (!isText(rel.split('/').at(-1)) && !looksLikeText(bytes)) continue;
      text = bytes.toString('utf8');
    } catch (e) {
      problems.push(`${rel}: cannot read emitted text (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    files.push(rel);
    text = normalizeEmittedText(text);
    const regions = allowlist.map((a) => (a.region !== undefined && a.file.test(rel) ? regionMatches(a.region, text) : []));
    regions.forEach((matches, i) => {
      if (matches.length > 1) problems.push(`${rel}: ${matches.length} regions match the reviewed ${allowlist[i].rule} pattern; exactly one is admitted, so none is: ${matches.map((m) => `@${m.start}`).join(', ')}`);
    });
    for (const hit of scanText(text, rules)) {
      hitCount += 1;
      const allowed = allowlist.findIndex((a, i) => a.rule === hit.rule && a.file.test(rel)
        && (a.context !== undefined || a.tail !== undefined || a.region !== undefined)
        && (a.context === undefined || reviewedContextCoversHit(a.context, hit)) && (a.tail === undefined || a.tail.test(hit.tail))
        && (a.region === undefined || regionCoversHit(regions[i], hit)));
      if (allowed >= 0) {
        used.add(allowed);
        continue;
      }
      const snippet = hit.context.slice(Math.max(0, hit.contextIndex - 40), hit.contextIndex + hit.match.length + 40).replace(/\s+/g, ' ');
      problems.push(`${rel}: ${hit.product} ${hit.kind} "${hit.match}" emitted into the site: …${snippet}…`);
    }
  }
  // An empty or wrong directory must never read as a clean site.
  if (files.length === 0) problems.push('no emitted text files found: not a built site');
  else if (!files.includes('index.html')) problems.push('emitted site has no index.html: not a built lean site');
  const unusedAllow = allowlist.filter((_, i) => !used.has(i)).map((a) => `${a.rule} ${String(a.file)}: ${a.reason}`);
  return { problems, unusedAllow, files: files.length, hits: hitCount };
}
