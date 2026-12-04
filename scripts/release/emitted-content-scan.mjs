// Content-level release-exclusion scan of a built lean site (owner stop-work directive, AGENTS.md 2026-11-25).
//
// verify-release-exclusions.mjs proves by module provenance which source files were rendered. That cannot see product
// copy, routes or switches that reach the site through a core module, a locale catalog or a static page. This scan
// reads the emitted text itself: HTML, JavaScript, JSON (locale chunks, build info), CSS, SVG and shipped text files.
//
// Three rule kinds, each tied to a stopped product:
//   name  product names and product-specific phrases (GhostID, GhostPOS, merchant dashboard, off-ramp, device sync, ...)
//   route a stopped-product hash route or view selector (`#/ghostid`, `?view=store`, ...)
//   flag  a VITE_* build switch name; Vite inlines every import.meta.env read, so any surviving name is unexpected
//
// Allowlist: only reviewed text that tells the user a product is NOT available (disclosure copy) or that is not
// product copy at all. Limitation: a name written with \u escapes or split across concatenated strings is not seen;
// module provenance (verify-release-exclusions.mjs) stays the primary proof. Every entry names its rule, the file it applies to, a pattern that must cover the exact span of
// the hit, and a reason. Unused entries are reported so the list cannot silently outlive the copy it reviewed.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Text formats emitted into the lean site. Anything else (images other than SVG, fonts, wasm) is not scanned. */
export const TEXT_FILE = /\.(?:html?|[cm]?js|json|webmanifest|css|svg|txt|md|xml|map)$/i;
/** Extensionless files (`_headers`, `_redirects`, `.nojekyll`) are scanned as text too. */
const isText = (name) => TEXT_FILE.test(name) || !/\.[A-Za-z0-9]+$/.test(name.replace(/^\./, ''));
const CONTEXT = 120;

/** @typedef {{ id: string; product: string; kind: 'name' | 'route' | 'flag'; re: RegExp }} ContentRule */

/** Case-insensitive letters without the `i` flag, so the end guard below can stay case-sensitive. */
const ci = (part) => part.replace(/[a-z]/g, (ch) => `[${ch}${ch.toUpperCase()}]`);
/**
 * A product phrase: words joined by an optional space, `_` or `-`. No leading word boundary and a case-sensitive end
 * guard `(?![a-z])`, so camelCase and minified identifiers match (`useGhostId`, `ghostIdOfflineReview`,
 * `merchantDashboardView`, `offRampPanel`) while a longer lowercase word does not (`ghostidea`, `ghostposition`).
 */
const phrase = (...parts) => `${parts.map(ci).join(String.raw`[\s_-]?`)}(?![a-z])`;
const rule = (id, product, ...phrases) => ({ id, product, kind: 'name', re: new RegExp(phrases.join('|'), 'g') });

/** @type {readonly ContentRule[]} Global regexps; product-specific phrases only, never a shared-core word on its own. */
export const CONTENT_RULES = Object.freeze([
  rule('F01-name', 'F01 GhostTips', phrase('ghost', 'tips?'), phrase('tip', 'jar')),
  rule('F02-name', 'F02 GhostStore', phrase('ghost', 'store'), phrase('storefront')),
  rule('F04-name', 'F04 Merchant dashboard', phrase('merchant', 'dashboard')),
  rule('F08-name', 'F08 GhostID', phrase('ghost', 'id')),
  rule('F09-name', 'F09 GhostPOS', phrase('ghost', 'pos'), phrase('point', 'of', 'sale'), phrase('pos', 'terminal')),
  rule('F11-name', 'F11 GhostTeams', phrase('ghost', 'teams?')),
  rule('F12-name', 'F12 GhostBridge', phrase('ghost', 'bridge'), phrase('p2p', 'off', 'ramp')),
  rule('F13-name', 'F13 Fiat conversion', phrase('fiat', 'conversion'), phrase('off', 'ramp')),
  rule('F14-name', 'F14 Multi-chain routing', phrase('multi', 'chain', 'rout(?:e|es|er|ing)?'), phrase('cross', 'chain')),
  rule('P07-name', 'P07 Device sync', phrase('device', 'sync(?:ing|ed|hronisation|hronization)?')),
  {
    id: 'stopped-route', product: 'stopped-product route', kind: 'route',
    re: /(?:#\/|[?&#]view=)(?:ghost[-_]?)?(?:tips?|store|storefront|catalog|dashboard|analytics|id|identity|pos|terminal|teams?|bridge|off[-_]?ramp|fiat|sync|device[-_]?sync|routing|multichain)\b/gi,
  },
  { id: 'build-flag', product: 'build-time activation switch', kind: 'flag', re: /\bVITE_[A-Z0-9_]+\b/g },
].map((r) => Object.freeze(r)));

/**
 * @typedef {{ rule: string; file: RegExp; context?: RegExp; tail?: RegExp; reason: string }} AllowEntry
 * `file` matches the site-relative path; `context` must match the text window around the hit and `tail` the text that
 * starts at the hit. At least one of the two is required (checked at load), so no entry admits a bare product name.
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
    // Key identifiers in the shared translation-safety table (SECURITY_KEY_GROUPS.ghostIdOfflineReview): a quoted key
    // name followed by `,` or `]`, never `"key":"copy"`. The copy itself is stripped from lean catalogs
    // (LEAN_STRIPPED_MESSAGE_PREFIXES in apps/web/scripts/stoppedProducts.mjs).
    tail: /^ghostId(?:\.review\.[A-Za-z]+[`'"][,\]]|OfflineReview:\[[`'"]ghostId\.review\.)/,
    reason: 'Not product copy: i18n key identifiers in the shared security-key table; no message text ships and no lean module renders them.',
  },
].map((e) => {
  if (!(e.context instanceof RegExp) && !(e.tail instanceof RegExp)) throw new Error(`content allowlist entry ${e.rule} has no context or tail pattern`);
  if (typeof e.reason !== 'string' || e.reason.length < 20) throw new Error(`content allowlist entry ${e.rule} has no reason`);
  return Object.freeze(e);
}));

function walkText(siteDir) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue; // checkSiteExclusions reports symlinks; never follow one here
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && isText(name)) files.push(relative(siteDir, full).split(sep).join('/'));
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

/**
 * Scans every emitted text file of a site directory. Returns { problems, unusedAllow, files, hits }: problems lists
 * each non-allowlisted hit; unusedAllow lists allowlist entries that matched nothing (stale review).
 */
export function scanSiteContent(siteDir, { allowlist = CONTENT_ALLOWLIST, rules = CONTENT_RULES } = {}) {
  const problems = [];
  const used = new Set();
  let hitCount = 0;
  const files = walkText(siteDir);
  for (const rel of files) {
    let text;
    try {
      text = readFileSync(join(siteDir, ...rel.split('/')), 'utf8');
    } catch (e) {
      problems.push(`${rel}: cannot read emitted text (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    for (const hit of scanText(text, rules)) {
      hitCount += 1;
      const allowed = allowlist.findIndex((a) => a.rule === hit.rule && a.file.test(rel)
        && (a.context !== undefined || a.tail !== undefined)
        && (a.context === undefined || reviewedContextCoversHit(a.context, hit)) && (a.tail === undefined || a.tail.test(hit.tail)));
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
