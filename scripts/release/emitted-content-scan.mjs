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
// product copy at all. Every entry names its rule, the file it applies to, a pattern that must match the text around
// the hit, and a reason. Unused entries are reported so the list cannot silently outlive the copy it reviewed.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Text formats emitted into the lean site. Anything else (images other than SVG, fonts, wasm) is not scanned. */
export const TEXT_FILE = /\.(?:html?|[cm]?js|json|webmanifest|css|svg|txt|md|xml)$/i;
const CONTEXT = 120;

/** @typedef {{ id: string; product: string; kind: 'name' | 'route' | 'flag'; re: RegExp }} ContentRule */

/** @type {readonly ContentRule[]} Global regexps; product-specific phrases only, never a shared-core word on its own. */
export const CONTENT_RULES = Object.freeze([
  { id: 'F01-name', product: 'F01 GhostTips', kind: 'name', re: /\bghost[\s_-]?tips?\b|\btip[\s_-]?jar\b/gi },
  { id: 'F02-name', product: 'F02 GhostStore', kind: 'name', re: /\bghost[\s_-]?store\b|\bstorefront\b/gi },
  { id: 'F04-name', product: 'F04 Merchant dashboard', kind: 'name', re: /\bmerchant[\s_-]?dashboard\b/gi },
  { id: 'F08-name', product: 'F08 GhostID', kind: 'name', re: /\bghost[\s_-]?id\b/gi },
  { id: 'F09-name', product: 'F09 GhostPOS', kind: 'name', re: /\bghost[\s_-]?pos\b|\bpoint[\s-]of[\s-]sale\b|\bpos[\s_-]?terminal\b/gi },
  { id: 'F11-name', product: 'F11 GhostTeams', kind: 'name', re: /\bghost[\s_-]?teams?\b/gi },
  { id: 'F12-name', product: 'F12 GhostBridge', kind: 'name', re: /\bghost[\s_-]?bridge\b|\bp2p[\s_-]?off[\s_-]?ramp\b/gi },
  { id: 'F13-name', product: 'F13 Fiat conversion', kind: 'name', re: /\bfiat[\s_-]?conversion\b|\boff[\s_-]?ramp\b/gi },
  { id: 'F14-name', product: 'F14 Multi-chain routing', kind: 'name', re: /\bmulti[\s_-]?chain[\s_-]?rout|\bcross[\s_-]?chain\b/gi },
  { id: 'P07-name', product: 'P07 Device sync', kind: 'name', re: /\bdevice[\s_-]?sync/gi },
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
    tail: /^ghostId\.review\.[A-Za-z]+[`'"][,\]]/,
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
      else if (st.isFile() && TEXT_FILE.test(name)) files.push(relative(siteDir, full).split(sep).join('/'));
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
        context: text.slice(start, m.index + m[0].length + CONTEXT), tail: text.slice(m.index, m.index + m[0].length + CONTEXT),
      });
    }
  }
  return hits;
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
        && (a.context === undefined || a.context.test(hit.context)) && (a.tail === undefined || a.tail.test(hit.tail)));
      if (allowed >= 0) {
        used.add(allowed);
        continue;
      }
      const snippet = hit.context.slice(Math.max(0, hit.context.indexOf(hit.match) - 40), hit.context.indexOf(hit.match) + hit.match.length + 40).replace(/\s+/g, ' ');
      problems.push(`${rel}: ${hit.product} ${hit.kind} "${hit.match}" emitted into the site: …${snippet}…`);
    }
  }
  const unusedAllow = allowlist.filter((_, i) => !used.has(i)).map((a) => `${a.rule} ${String(a.file)}: ${a.reason}`);
  return { problems, unusedAllow, files: files.length, hits: hitCount };
}
