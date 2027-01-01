// Stopped and deferred products that must stay out of shipped beta and v1.0 artifacts.
//
// Source of truth for the scope: the owner stop-work directive and shared-core privacy clarification in AGENTS.md
// (2026-11-25) and docs/ai/STOP_WORK_20261125.md. This table is containment only: it never enables, removes or
// changes product code. It lets the lean (GitHub Pages) build and the emitted-artifact check fail closed if a later
// integration renders a stopped product's module into the site.
//
// Matching is on source-relative bundler module ids (relative to apps/web: `src/...`, `../../packages/<pkg>/dist/...`,
// `../../node_modules/@ghostpay/...`); callers must not pass checkout-absolute paths, whose parent directory names
// would otherwise be matched. Patterns are case-insensitive and anchored at a path segment. Shared-core
// mechanisms that the owner retained (stealth destinations, encrypted invoices and history, masking, private links/QR,
// identity verification, reconciliation, receipts, recovery, disclosure and consent) live in core modules that no
// pattern below names. A new pattern must name a product-specific directory, package or file, never a core one.

import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = String.raw`(?:packages|node_modules\/@ghostpay)\/`;
const FEATURE = String.raw`\/src\/features\/(?:future\/)?`;
/** Case-insensitive, anchored at the start of a path segment, tolerant of camelCase, `-` and `_` joins. */
const seg = (word) => new RegExp(String.raw`\/${word}`, 'i');
/** A product directory directly under src/features or src/features/future. */
const feature = (word) => new RegExp(String.raw`${FEATURE}${word}(?:\/|[-_.])`, 'i');

/**
 * @typedef {{ readonly id: string; readonly name: string; readonly status: 'archived' | 'deferred' | 'future-only';
 *   readonly modules: readonly RegExp[] }} StoppedProduct
 */

/** @type {readonly StoppedProduct[]} Ordered: the first matching product is reported. */
export const STOPPED_PRODUCTS = Object.freeze([
  {
    id: 'F01', name: 'GhostTips', status: 'archived',
    modules: [new RegExp(String.raw`\/${PKG}ux-links\/(?:src|dist)\/tip\.(?:[cm]?[jt]s|d\.ts)$`), seg('ghost[-_]?tips?'), feature('tips?')],
  },
  { id: 'F02', name: 'GhostStore', status: 'deferred', modules: [seg('ghost[-_]?store'), feature('(?:store|storefront|catalog)')] },
  { id: 'F04', name: 'Merchant dashboard', status: 'deferred', modules: [seg('merchant[-_]?dashboard'), feature('dashboard')] },
  { id: 'F08', name: 'GhostID', status: 'deferred', modules: [seg('ghost[-_]?id'), feature('(?:identity|merchant[-_]?identity)')] },
  {
    id: 'F09', name: 'GhostPOS', status: 'archived',
    modules: [seg('pos[-_]?terminal'), new RegExp(String.raw`\/${PKG}merchant-hooks\/`), seg('ghost[-_]?pos'), feature('pos')],
  },
  { id: 'F11', name: 'GhostTeams', status: 'deferred', modules: [seg('ghost[-_]?teams?'), feature('teams?')] },
  { id: 'F12', name: 'GhostBridge / P2P-Offramp integration', status: 'deferred', modules: [seg('ghost[-_]?bridge'), seg('p2p[-_]?off[-_]?ramp')] },
  {
    id: 'F13', name: 'Fiat conversion', status: 'archived',
    modules: [seg('fiat[-_]?conversion'), feature('fiat'), new RegExp(String.raw`\/${PKG}ux-fiat\/`), seg('off[-_]?ramp')],
  },
  { id: 'F14', name: 'Multi-chain routing', status: 'deferred', modules: [seg('multi[-_]?chain[-_]?rout'), feature('(?:multi[-_]?chain|cross[-_]?chain)')] },
  { id: 'P07', name: 'Encrypted device synchronization', status: 'deferred', modules: [seg('(?:encrypted[-_]?)?device[-_]?sync')] },
  // Every catalog proposal under src/features/future is FUTURE ONLY (docs/future/privacy-first/README.md). Workspace
  // packages keep dormant future-only cores under src/future (e.g. P13 confidential amounts) or their built dist/future.
  {
    id: 'FUTURE', name: 'Future-only feature proposal', status: 'future-only',
    modules: [/\/src\/features\/future\//, new RegExp(String.raw`\/${PKG}[^/]+\/(?:src|dist)\/future\/`)],
  },
].map((p) => Object.freeze({ ...p, modules: Object.freeze(p.modules) })));

function normalize(id, suffix) {
  let clean = id.replace(/^(?:\0|virtual:)+/, '').split(suffix)[0];
  if (/^file:/i.test(clean)) {
    try {
      // A raw `#` left in the id is part of a directory name, not a URL fragment.
      clean = fileURLToPath(clean.replaceAll('#', '%23'));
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
  const normalized = posix.normalize(clean.startsWith('/') ? clean : `/${clean}`);
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

/** Returns the stopped product a module id belongs to, or undefined for core and unrelated modules. */
export function stoppedProductForModule(id) {
  if (typeof id !== 'string' || id === '') return undefined;
  // `#` starts a suffix in a module id but can also be part of a directory name, so both readings are checked.
  const paths = [normalize(id, /[?#]/), normalize(id, '?')];
  return STOPPED_PRODUCTS.find((product) => product.modules.some((re) => paths.some((path) => re.test(path))));
}

/**
 * Build-time switches that would activate a stopped product or a capability the lean (Pages) profile excludes. The
 * lean build refuses to start when any is set truthy, whether it came from the process environment or a Vite `.env*`
 * file (scripts/pages/build-pages.sh clears the process environment, but Vite still reads env files in apps/web).
 * Containment only: the full profile keeps honouring them for development, and no source behind a flag is changed.
 * @type {readonly { readonly flag: string; readonly product: string; readonly reason: string }[]}
 */
export const STOPPED_ACTIVATION_FLAGS = Object.freeze([
  { flag: 'VITE_GHOSTID_OFFLINE_REVIEW', product: 'F08 GhostID', reason: 'renders the GhostID offline profile reviewer (MerchantProfilePanel)' },
  { flag: 'VITE_EMBED_IFRAME', product: 'lean-excluded embed iframe mode', reason: 'starts the iframe embedding host (MerchantProfilePanel startEmbedHost)' },
  { flag: 'VITE_GHOSTPAY_EXPERIMENTAL_POLICY', product: 'lean-excluded experimental policy accounts', reason: 'mounts the experimental policy view (features/policy/flag.ts)' },
  { flag: 'VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN', product: 'lean-excluded experimental RAILGUN view', reason: 'mounts the experimental RAILGUN view (App.tsx railgunView)' },
  { flag: 'VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256', product: 'lean-excluded experimental RAILGUN view', reason: 'pins the RAILGUN runtime the view loads (features/railgun/flow/deps.ts)' },
  { flag: 'VITE_GHOSTPAY_PRIVACY_POOLS_V1', product: 'lean-excluded Privacy Pools V1', reason: 'mounts features/privacypools (opt-in local build only)' },
].map((f) => Object.freeze(f)));

/** False only for unset, empty, "0" and "false" (any case, surrounding space ignored); every other value activates. */
export function isTruthyFlag(value) {
  if (value === undefined || value === null || value === false) return false;
  const text = String(value).trim().toLowerCase();
  return text !== '' && text !== '0' && text !== 'false';
}

/** Returns every stopped-product activation flag that is set truthy in the given environment record(s). */
export function activeStoppedFlags(...envs) {
  return STOPPED_ACTIVATION_FLAGS.filter(({ flag }) => envs.some((env) => env !== null && typeof env === 'object' && isTruthyFlag(env[flag])));
}

/**
 * Message-key prefixes whose copy belongs only to a stopped product's dormant UI. The lean build removes them from the
 * shipped locale catalogs so the product's copy is not emitted into the site; the full profile and the source catalogs
 * keep them (preserved source, persisted-format compatibility untouched: these are display strings only).
 */
export const LEAN_STRIPPED_MESSAGE_PREFIXES = Object.freeze([
  Object.freeze({ prefix: 'ghostId.', product: 'F08 GhostID', reason: 'offline profile reviewer copy; its only renderer is gated off and excluded from lean' }),
  Object.freeze({ prefix: 'railgun.', product: 'experimental RAILGUN view', reason: 'full-profile view copy; the view is flag-gated and excluded from lean' }),
  Object.freeze({ prefix: 'privacyPools.', product: 'Privacy Pools V1', reason: 'view copy; the view exists only in the opt-in local build' }),
]);

/**
 * Removes stopped-product messages from one locale catalog's JSON text. Throws on anything that is not a
 * `{ _meta, messages: { [key]: string } }` catalog, so a malformed catalog fails the build instead of shipping as-is.
 * Returns { text, removed } where text is the canonical JSON of the filtered catalog.
 */
export function stripStoppedCatalogMessages(jsonText) {
  const catalog = JSON.parse(jsonText);
  const messages = catalog?.messages;
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)
      || messages === null || typeof messages !== 'object' || Array.isArray(messages)) {
    throw new Error('locale catalog has no messages object');
  }
  const kept = {};
  const removed = [];
  for (const [key, value] of Object.entries(messages)) {
    if (LEAN_STRIPPED_MESSAGE_PREFIXES.some(({ prefix }) => key.startsWith(prefix))) removed.push(key);
    else kept[key] = value;
  }
  return { text: JSON.stringify({ ...catalog, messages: kept }), removed };
}
