#!/usr/bin/env node
// Emitted-artifact shared-core privacy retention check (owner clarification, AGENTS.md 2026-11-25:
// "Document and verify core privacy retention and excluded-product dormancy separately before release").
//
// The release-exclusion check (verify-release-exclusions.mjs) proves stopped products are ABSENT from the lean site.
// This check proves the opposite half: every module that carries an owner-retained shared-core privacy mechanism is
// still PRESENT in the lean site (rendered into an application or Worker chunk of the lean module report), and every
// test file that guards it is still in the checkout and still names one of the mechanism's modules.
//
// Usage: node scripts/release/verify-core-retention.mjs <ghostpay-lean-build.json> [<site-dir>]
//   With a site dir, every chunk that carries a core module must also exist as an emitted file in the site.
// Exit 0 with a one-line summary when every mechanism is retained; exit 1 listing every problem otherwise; 2 on usage.
//
// Limitation: presence of a module and of its tests is necessary, not sufficient. This does not prove the module's
// behaviour; the listed tests do that in CI. A mechanism whose module is in the artifact but whose UI is not mounted on
// a lean route is not caught here; docs/release/CORE_PRIVACY_RETENTION.md records route reachability and known gaps.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stoppedProductForModule } from '../../apps/web/scripts/stoppedProducts.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * @typedef {{ readonly path: string; readonly in?: 'app' | 'worker' | 'any' | 'none' }} CoreModule
 *   `path` is repo-relative source. `in` is where the lean report must render it: application chunks (default), the
 *   scanner Worker, either, or `none` for a release tool that is not part of the site (source and tests only).
 * @typedef {{ readonly id: string; readonly name: string; readonly modules: readonly CoreModule[];
 *   readonly tests: readonly string[] }} CoreMechanism
 */

const W = 'apps/web/src/';
const P = (pkg, file) => `packages/${pkg}/src/${file}`;

/**
 * Owner-retained shared-core privacy mechanisms (AGENTS.md owner clarification, docs/ai/STOP_WORK_20261125.md), each
 * with the source modules that implement it in the lean beta and the test files that guard them. Source-verified at
 * the commit recorded in docs/release/CORE_PRIVACY_RETENTION.md. No entry may name a stopped-product module.
 * @type {readonly CoreMechanism[]}
 */
export const CORE_MECHANISMS = Object.freeze([
  {
    id: 'C01', name: 'Stealth destinations and local discovery',
    modules: [{ path: P('core-crypto', 'stealth.ts'), in: 'any' }, { path: P('chain-adapters', 'adapter.ts') },
      { path: `${W}lib/scannerCore.ts`, in: 'worker' }, { path: `${W}lib/scanner.worker.ts`, in: 'worker' }, { path: `${W}lib/scanClient.ts` }],
    tests: [P('core-crypto', 'vectors.test.ts'), P('chain-adapters', 'adapter.test.ts'), `${W}lib/scannerCore.test.ts`, `${W}lib/scanClient.test.ts`],
  },
  {
    id: 'C02', name: 'Spending/viewing key separation',
    modules: [{ path: P('core-crypto', 'keys.ts') }, { path: P('secret-box', 'secretBox.ts') }, { path: `${W}lib/session.ts` }],
    tests: [P('core-crypto', 'viewing-key-boundary.test.ts'), P('secret-box', 'secretBox.test.ts'), `${W}lib/session.test.ts`],
  },
  {
    id: 'C03', name: 'Address-reuse warnings',
    modules: [{ path: `${W}lib/destinationReuse.ts` }, { path: `${W}components/DestinationReuseNotice.tsx` }],
    tests: [`${W}lib/destinationReuse.test.ts`, `${W}lib/destinationReuse.fuzz.test.ts`],
  },
  {
    id: 'C04', name: 'Encrypted invoices, storage and history',
    modules: [{ path: P('invoice-schema', 'passphrase.ts') }, { path: `${W}lib/keyVault.ts` }, { path: `${W}lib/tags.ts` },
      { path: `${W}lib/idbStore.ts` }, { path: `${W}lib/reconciliationVault.ts` }, { path: P('ux-vault', 'reconciliation-portable.ts') }],
    tests: [P('invoice-schema', 'passphrase.test.ts'), `${W}lib/keyVault.test.ts`, `${W}lib/tags.test.ts`, `${W}lib/idbStore.test.ts`,
      `${W}lib/reconciliationVault.test.ts`],
  },
  {
    id: 'C05', name: 'Private links and QR',
    modules: [{ path: `${W}lib/fragment.ts` }, { path: P('invoice-schema', 'envelope.ts') }, { path: `${W}lib/qr.ts` },
      { path: `${W}components/PaymentRequestQr.tsx` }, { path: `${W}components/InvoiceSharing.tsx` }],
    tests: [`${W}lib/fragment.test.ts`, P('invoice-schema', 'envelope.test.ts'), `${W}lib/qr.test.ts`, `${W}components/PaymentRequestQr.test.tsx`],
  },
  {
    id: 'C06', name: 'Masking',
    modules: [{ path: `${W}lib/privacyMode.tsx` }, { path: `${W}components/SensitiveContent.tsx` }, { path: `${W}components/PrivacyControls.tsx` }],
    tests: [`${W}lib/privacyMode.test.tsx`, `${W}components/SensitiveContent.test.tsx`, `${W}AppShell.masking.test.tsx`],
  },
  {
    id: 'C07', name: 'Clipboard cleanup',
    modules: [{ path: `${W}lib/clipboardPrivacy.ts` }, { path: `${W}components/SecretBackup.tsx` }],
    tests: [`${W}lib/clipboardPrivacy.test.ts`, `${W}components/SecretBackup.test.tsx`],
  },
  {
    id: 'C08', name: 'Vault and session isolation',
    modules: [{ path: `${W}lib/session.ts` }, { path: `${W}lib/keyVault.ts` }, { path: `${W}lib/appLock.ts` },
      { path: `${W}components/SessionPresentationBoundary.tsx` }, { path: P('secret-box', 'secretBox.ts') }],
    tests: [`${W}lib/session.idleLock.test.ts`, `${W}lib/keyVault.test.ts`, `${W}lib/appLock.test.ts`,
      `${W}components/SessionPresentationBoundary.test.tsx`, P('secret-box', 'secretBox.test.ts')],
  },
  {
    id: 'C09', name: 'Retention controls',
    modules: [{ path: `${W}lib/metadataRetention.ts` }, { path: `${W}components/MetadataRetentionControls.tsx` },
      { path: `${W}lib/useInvoicePreviewRetention.ts` }, { path: `${W}lib/invoiceDraft.ts` }],
    tests: [`${W}lib/metadataRetention.test.ts`, `${W}components/MetadataRetentionControls.test.tsx`,
      `${W}lib/invoiceDraft.retention.test.ts`, `${W}views/Settings.retention.test.tsx`],
  },
  {
    id: 'C10', name: 'External wallet disclosure',
    modules: [{ path: `${W}lib/walletDisclosure.ts` }, { path: `${W}components/WalletDisclosure.tsx` }, { path: `${W}lib/useWalletPrivacy.ts` }],
    tests: [`${W}lib/walletDisclosure.test.ts`, `${W}lib/walletDisclosure.callsites.test.ts`, `${W}components/WalletDisclosure.test.tsx`,
      `${W}views/WalletPrivacy.lifecycle.test.tsx`],
  },
  {
    id: 'C11', name: 'RPC provider disclosure (conversational P14)',
    modules: [{ path: `${W}lib/scanPrivacy.ts` }, { path: `${W}lib/settings.ts` }, { path: `${W}views/Settings.tsx` }],
    tests: [`${W}lib/scanPrivacy.test.ts`, `${W}lib/scanPrivacy.i18n.test.ts`, `${W}views/Settings.scanPrivacy.test.tsx`],
  },
  {
    id: 'C12', name: 'Consent',
    modules: [{ path: `${W}lib/sweep.ts` }, { path: `${W}views/Sweep.tsx` }, { path: `${W}components/CameraImporter.tsx` },
      { path: `${W}components/ReceiptPanel.tsx` }],
    tests: [`${W}views/Sweep.privacy.test.tsx`, `${W}components/CameraImporter.i18n.test.tsx`, `${W}components/ReceiptPanel.invoice.test.tsx`],
  },
  {
    id: 'C13', name: 'Local filtering',
    modules: [{ path: P('core-crypto', 'stealth.ts'), in: 'worker' }, { path: `${W}lib/scannerCore.ts`, in: 'worker' }, { path: `${W}lib/scanSpam.ts` }],
    tests: [`${W}lib/scannerCore.test.ts`, `${W}lib/scannerCore.spam.nocov.test.ts`, `${W}lib/scanSpam.test.ts`],
  },
  {
    id: 'C14', name: 'Tor compatibility and truthful network disclosures',
    modules: [{ path: `${W}lib/scanPrivacy.ts` }, { path: `${W}lib/matchCover.ts` }, { path: P('net-transport', 'fetchTransport.ts') }],
    tests: [`${W}lib/scanPrivacy.transport.test.ts`, `${W}lib/scanPrivacy.integrity.test.ts`, `${W}lib/matchCover.test.ts`],
  },
  {
    id: 'C15', name: 'Sweep linkability warnings',
    modules: [{ path: `${W}lib/sweep.ts` }, { path: `${W}views/Sweep.tsx` }],
    tests: [`${W}lib/sweep.test.ts`, `${W}views/Sweep.test.tsx`],
  },
  {
    id: 'C16', name: 'Selective-disclosure evidence',
    modules: [{ path: P('invoice-schema', 'receipts.ts') }, { path: `${W}lib/receipts.ts` }, { path: `${W}components/ReceiptPanel.tsx` },
      { path: `${W}components/StealthExportPayment.tsx` }],
    tests: [P('invoice-schema', 'receipts.test.ts'), `${W}lib/receipts.test.ts`, `${W}components/ReceiptPanel.test.tsx`,
      `${W}components/StealthExportPayment.test.tsx`],
  },
  {
    id: 'C17', name: 'Encrypted backups and independent recovery',
    modules: [{ path: `${W}lib/keystore.ts` }, { path: P('ux-vault', 'keystore-portable.ts') }, { path: `${W}lib/stealthExport.ts` },
      { path: P('ux-vault', 'stealth-export-portable.ts') }, { path: `${W}lib/paymentKeyExport.ts` },
      { path: `${W}components/StealthExportRecovery.tsx` }, { path: `${W}components/StealthExportMaster.tsx` }, { path: `${W}views/SellerKeys.tsx` },
      { path: 'scripts/recovery/stealth-export-recover.mjs', in: 'none' }],
    tests: [`${W}lib/keystore.test.ts`, P('ux-vault', 'keystore-portable.vectors.test.ts'), P('ux-vault', 'stealth-export-portable.test.ts'),
      `${W}lib/paymentKeyExport.recovery.test.ts`, `${W}components/StealthExportRecovery.test.tsx`, `${W}views/SellerKeys.recovery.test.tsx`,
      'scripts/recovery/stealth-export-recover.test.mjs'],
  },
  {
    id: 'C18', name: 'Qualified privacy settings, no silent downgrade',
    modules: [{ path: `${W}lib/scanPrivacy.ts` }, { path: `${W}lib/privacyMode.tsx` }, { path: `${W}views/Scan.tsx` }],
    tests: [`${W}lib/scanPrivacy.test.ts`, `${W}lib/privacyMode.test.tsx`, `${W}views/Scan.privacy.test.tsx`],
  },
  {
    id: 'C19', name: 'Minimal metadata',
    modules: [{ path: `${W}lib/invoiceCreate.ts` }, { path: P('core-crypto', 'metadata.ts') }],
    tests: [`${W}lib/invoiceCreate.minimal.test.ts`, `${W}lib/invoiceCreate.test.ts`, P('core-crypto', 'metadata.test.ts')],
  },
  {
    id: 'C20', name: 'Pseudonymous seller keys, identity separation and cryptographic verification',
    modules: [{ path: P('invoice-schema', 'sign.ts') }, { path: P('ux-vault', 'seller-scope.ts') }],
    tests: [P('invoice-schema', 'sign.test.ts'), P('invoice-schema', 'pinnedSigner.test.ts'), P('ux-vault', 'portable-parity.test.ts')],
  },
  {
    id: 'C21', name: 'Network isolation and chain validation (approved EVM scope)',
    modules: [{ path: P('chain-adapters', 'config/chains.ts') }, { path: `${W}lib/manifest.ts` }, { path: `${W}lib/pagesOrigin.ts` }, { path: `${W}lib/txGuard.ts` }],
    tests: [P('chain-adapters', 'config.test.ts'), `${W}lib/manifest.test.ts`, `${W}lib/pagesOrigin.test.ts`, `${W}lib/txGuard.test.ts`],
  },
  {
    id: 'C22', name: 'Secure invoice exchange',
    modules: [{ path: P('qr-exchange', 'seller.ts') }, { path: P('qr-exchange', 'multipart.ts') }, { path: P('invoice-schema', 'requestFile.ts') },
      { path: `${W}components/PaymentRequestFileInput.tsx` }],
    tests: [P('qr-exchange', 'seller.test.ts'), P('qr-exchange', 'multipart.test.ts'), P('invoice-schema', 'requestFile.test.ts'),
      `${W}components/PaymentRequestFileInput.test.tsx`],
  },
].map((m) => Object.freeze({ ...m, modules: Object.freeze(m.modules.map((x) => Object.freeze({ in: 'app', ...x }))), tests: Object.freeze(m.tests) })));

/** A table path must be a plain relative POSIX path: no absolute, backslash, empty or dot segments. */
function safeRelative(p) {
  return typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.includes('\\')
    && p.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** The id the bundler would give a repo-relative source path, relative to apps/web (stoppedProducts.mjs convention). */
function bundlerIds(repoPath) {
  if (repoPath.startsWith('apps/web/')) return [repoPath.slice('apps/web/'.length)];
  const dist = distPath(repoPath);
  return [`../../${repoPath}`, ...(dist === undefined ? [] : [`../../${dist}`])];
}

/** packages/<pkg>/src/<x>.ts(x) -> packages/<pkg>/dist/<x>.js; undefined for anything else. */
function distPath(repoPath) {
  const m = /^(packages\/[^/]+)\/src\/(.+)\.(?:tsx?|mts)$/.exec(repoPath);
  return m === null ? undefined : `${m[1]}/dist/${m[2]}.js`;
}

/** Stem a guarding test must name: the module file name without extension (`scanner.worker`, `stealth-export-recover`). */
function stem(repoPath) {
  return basename(repoPath).replace(/\.(?:[cm]?[jt]sx?)$/, '');
}

/**
 * Validates the table itself: unique ids, safe paths, at least one module and test per mechanism, and no module or
 * test path that a stopped-product pattern matches (the two release checks must not overlap).
 */
export function checkTable(table = CORE_MECHANISMS) {
  const problems = [];
  const ids = new Set();
  if (!Array.isArray(table) || table.length === 0) return ['core retention table is empty'];
  for (const m of table) {
    if (typeof m?.id !== 'string' || !/^C\d{2}$/.test(m.id)) { problems.push(`core mechanism has an invalid id: ${JSON.stringify(m?.id)}`); continue; }
    if (ids.has(m.id)) problems.push(`${m.id}: duplicate mechanism id`);
    ids.add(m.id);
    if (!Array.isArray(m.modules) || m.modules.length === 0) problems.push(`${m.id}: lists no module`);
    if (!Array.isArray(m.tests) || m.tests.length === 0) problems.push(`${m.id}: lists no guarding test`);
    for (const mod of m.modules ?? []) {
      if (!safeRelative(mod?.path)) { problems.push(`${m.id}: module path is not a safe relative path: ${JSON.stringify(mod?.path)}`); continue; }
      if (!['app', 'worker', 'any', 'none'].includes(mod.in)) problems.push(`${m.id}: module ${mod.path} has an invalid placement`);
      for (const id of [mod.path, ...bundlerIds(mod.path)]) {
        const product = stoppedProductForModule(id);
        if (product !== undefined) problems.push(`${m.id}: core module ${mod.path} matches stopped product ${product.id} ${product.name}`);
      }
    }
    for (const t of m.tests ?? []) {
      if (!safeRelative(t)) { problems.push(`${m.id}: test path is not a safe relative path: ${JSON.stringify(t)}`); continue; }
      const product = stoppedProductForModule(t);
      if (product !== undefined) problems.push(`${m.id}: guarding test ${t} matches stopped product ${product.id} ${product.name}`);
    }
  }
  return [...new Set(problems)];
}

function regularNonEmptyFile(full) {
  try {
    const st = lstatSync(full);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Checks the checkout: every listed source module exists, and every guarding test exists as a non-empty regular file
 * that names at least one of its mechanism's module stems (a test that no longer touches the module guards nothing).
 * A workspace-package test may instead sit in the same package as one of the modules: those tests import the package
 * barrel (`./index.js`), not the module file.
 */
export function checkSource(root = ROOT, table = CORE_MECHANISMS) {
  const problems = [];
  for (const m of table) {
    for (const mod of m.modules) {
      if (!regularNonEmptyFile(join(root, mod.path))) problems.push(`${m.id} ${m.name}: core module missing from the checkout: ${mod.path}`);
    }
    const stems = [...new Set(m.modules.map((mod) => stem(mod.path)))];
    const pkgs = new Set(m.modules.map((mod) => /^packages\/[^/]+\/src\//.exec(mod.path)?.[0]).filter((x) => x !== undefined));
    for (const t of m.tests) {
      const full = join(root, t);
      if (!regularNonEmptyFile(full)) { problems.push(`${m.id} ${m.name}: guarding test missing: ${t}`); continue; }
      if ([...pkgs].some((pkg) => t.startsWith(pkg))) continue;
      const text = readFileSync(full, 'utf8');
      if (!stems.some((s) => text.includes(s))) problems.push(`${m.id} ${m.name}: guarding test ${t} names none of ${stems.join(', ')}`);
    }
  }
  return problems;
}

/** Normalizes a bundler module id (relative to apps/web) to a repo-relative POSIX path; undefined if it is not one. */
export function repoPathOfModule(id) {
  if (typeof id !== 'string' || id === '') return undefined;
  let p = id.replace(/^\0/, '').replace(/^virtual:/, '').replaceAll('\\', '/').split('?')[0];
  if (p.startsWith('/')) return undefined; // checkout-absolute ids are not produced by the lean writer; never guess
  p = posix.normalize(posix.join('apps/web', p));
  if (p.startsWith('../') || p === '..') return undefined;
  const nm = /^node_modules\/@ghostpay\/([^/]+)\/(.+)$/.exec(p);
  return nm === null ? p : `packages/${nm[1]}/${nm[2]}`;
}

/**
 * Collects rendered modules from a ghostpay-lean-build/1 report: repo path -> Set of placements ('app' | 'worker') and
 * the chunk file names that carry it. Malformed containers are problems, never read as empty.
 */
function renderedModules(report, problems) {
  const rendered = new Map();
  const add = (chunk, where, label) => {
    if (chunk === null || typeof chunk !== 'object' || typeof chunk.fileName !== 'string' || chunk.fileName === '' || !Array.isArray(chunk.modules)) {
      problems.push(`${label} is malformed`);
      return;
    }
    for (const m of chunk.modules) {
      const len = m?.renderedLength;
      if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) continue;
      const path = repoPathOfModule(m?.id);
      if (path === undefined) continue;
      const entry = rendered.get(path) ?? { where: new Set(), chunks: new Set() };
      entry.where.add(where);
      entry.chunks.add(chunk.fileName);
      rendered.set(path, entry);
    }
  };
  if (!Array.isArray(report.chunks) || report.chunks.length === 0) problems.push('lean report lists no application chunks');
  else report.chunks.forEach((c, i) => { add(c, 'app', `lean report chunk ${String(i)}`); });
  if (!Array.isArray(report.workers) || report.workers.length === 0) problems.push('lean report lists no Worker build evidence');
  else {
    report.workers.forEach((w, i) => {
      if (!Array.isArray(w?.chunks) || w.chunks.length === 0) problems.push(`lean report worker ${String(i)} has no chunk list`);
      else w.chunks.forEach((c, j) => { add(c, 'worker', `lean report worker ${String(i)} chunk ${String(j)}`); });
    });
  }
  return rendered;
}

/**
 * Checks a parsed lean report: every artifact module of every mechanism is rendered (renderedLength > 0) in the
 * required placement. Returns { problems, modules, chunks } where modules counts distinct retained core modules found
 * and chunks is the set of chunk file names that carry them.
 */
export function checkReportRetention(report, table = CORE_MECHANISMS) {
  const problems = [];
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return { problems: ['lean report is not an object'], modules: 0, chunks: new Set() };
  if (report.format !== 'ghostpay-lean-build/1') problems.push('lean report has an unexpected format');
  if (report.profile !== 'lean') problems.push('core retention is only verified for the lean profile');
  const rendered = renderedModules(report, problems);
  const found = new Set();
  const chunks = new Set();
  for (const m of table) {
    for (const mod of m.modules) {
      if (mod.in === 'none') continue;
      const candidates = [mod.path, distPath(mod.path)].filter((p) => p !== undefined);
      const hits = candidates.map((p) => rendered.get(p)).filter((e) => e !== undefined);
      const where = new Set(hits.flatMap((e) => [...e.where]));
      const ok = mod.in === 'any' ? where.size > 0 : where.has(mod.in);
      if (!ok) {
        const place = mod.in === 'any' ? 'any chunk' : mod.in === 'worker' ? 'the scanner Worker' : 'an application chunk';
        problems.push(`${m.id} ${m.name}: core module not rendered into ${place} of the lean site: ${mod.path}`);
        continue;
      }
      found.add(mod.path);
      for (const e of hits) for (const c of e.chunks) chunks.add(c);
    }
  }
  return { problems, modules: found.size, chunks };
}

/** Every chunk that carries a retained core module must be an emitted regular file in the site. */
export function checkSiteRetention(siteDir, chunks) {
  const problems = [];
  for (const name of [...chunks].sort()) {
    if (!safeRelative(name)) { problems.push(`core chunk name is not a safe relative path: ${JSON.stringify(name)}`); continue; }
    if (!regularNonEmptyFile(join(siteDir, name))) problems.push(`core chunk was not emitted into the site: ${name}`);
  }
  return problems;
}

/** Full check: table, checkout, lean report and, optionally, the emitted site directory. */
export function verifyCoreRetention(reportPath, siteDir, { root = ROOT, table = CORE_MECHANISMS } = {}) {
  const problems = [...checkTable(table), ...checkSource(root, table)];
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (e) {
    return { problems: [...problems, `cannot read lean report: ${e instanceof Error ? e.message : String(e)}`], modules: 0 };
  }
  const fromReport = checkReportRetention(report, table);
  problems.push(...fromReport.problems);
  if (siteDir !== undefined) {
    if (!existsSync(siteDir)) problems.push(`site directory not found: ${siteDir}`);
    else problems.push(...checkSiteRetention(siteDir, fromReport.chunks));
  }
  return { problems, modules: fromReport.modules };
}

function isMain() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  const [reportPath, siteDir] = process.argv.slice(2);
  if (reportPath === undefined) {
    console.error('usage: verify-core-retention.mjs <ghostpay-lean-build.json> [<site-dir>]');
    process.exit(2);
  }
  const { problems, modules } = verifyCoreRetention(reportPath, siteDir);
  if (problems.length > 0) {
    console.error('Core privacy retention verification FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  const tests = new Set(CORE_MECHANISMS.flatMap((m) => m.tests)).size;
  console.log(`Core privacy retention verified: ${String(CORE_MECHANISMS.length)} mechanisms, ${String(modules)} core modules rendered into the lean site${siteDir === undefined ? '' : ' and emitted'}, ${String(tests)} guarding test files present.`);
}
