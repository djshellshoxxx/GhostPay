// Selection/public-copy basis: GhostPay371d235; current guards add actual build evidence.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeStoppedFlags, stoppedProductForModule, stripStoppedCatalogMessages } from './stoppedProducts.mjs';

export const PROFILE_ENV = 'GHOSTPAY_LOCAL_BUILD_PROFILE';
export const REPORT_ENV = 'GHOSTPAY_LOCAL_MODULE_REPORT';
/** Test-only: lets the CI lean exclusion scenario build with a stopped-product flag. Never set for a release. */
export const ALLOW_FLAGS_ENV = 'GHOSTPAY_LEAN_EXCLUSION_TEST_ALLOW_FLAGS';
/** Public embed SDK assets suppressed by the lean profile (exact top-level file names). */
export const EMBED_SDK_FILES = Object.freeze(['ghostpay-embed-v1.js', 'ghostpay-embed-v2.js']);
const HTML_ENTRY_FILES = ['index.html', 'help.html', 'privacy.html'];

/** Returns 'full' (default) or 'lean'; any other supplied value is rejected. */
export function parseProfile(value) {
  if (value === undefined) return 'full';
  if (value === 'full' || value === 'lean') return value;
  throw new Error(`${PROFILE_ENV} must be exactly "full" or "lean"`);
}

/** Lean only: the './App' import issued by src/main.tsx resolves to the lean entry. Otherwise undefined. */
export function selectAppEntry(profile, source, importer, leanPath) {
  if (parseProfile(profile) !== 'lean' || source !== './App' || importer === undefined) return undefined;
  const normalize = (id) => id.replaceAll('\\', '/').split('?')[0];
  return normalize(importer) === normalize(leanPath).replace(/\/AppLean\.tsx$/, '/main.tsx') ? leanPath : undefined;
}

/**
 * Copies publicDir into outDir, skipping only the given top-level file names. Symlinks and special
 * files are refused (never followed or copied). Returns the copied relative paths (posix separators).
 */
export function copyPublicFiltered(srcRoot, outRoot, skipTopLevel, rejectExecutable = false) {
  const rootStat = lstatSync(srcRoot);
  if (rootStat.isSymbolicLink()) throw new Error('public source root is a symlink (refused)');
  if (!rootStat.isDirectory()) throw new Error('public source root is not a directory (refused)');
  const skip = new Set(skipTopLevel);
  const copied = [];
  const walk = (rel) => {
    const dir = rel === '' ? srcRoot : join(srcRoot, ...rel.split('/'));
    for (const name of readdirSync(dir).sort()) {
      const relPath = rel === '' ? name : posix.join(rel, name);
      if (rel === '' && skip.has(name)) continue;
      if (rejectExecutable && /\.(?:[cm]?js|wasm|html?)$/i.test(name)) {
        throw new Error(`lean public asset is executable and has no module proof: ${relPath}`);
      }
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`public asset is a symlink (refused): ${relPath}`);
      if (st.isDirectory()) {
        mkdirSync(join(outRoot, ...relPath.split('/')), { recursive: true });
        walk(relPath);
      } else if (st.isFile()) {
        mkdirSync(join(outRoot, ...rel.split('/').filter(Boolean)), { recursive: true });
        copyFileSync(full, join(outRoot, ...relPath.split('/')));
        copied.push(relPath);
      } else {
        throw new Error(`public asset is a special file (refused): ${relPath}`);
      }
    }
  };
  mkdirSync(outRoot, { recursive: true });
  walk('');
  return copied;
}

/** Extracts rendered module ids/lengths of every JS chunk; throws if the bundler gave no module metadata. */
export function collectChunkModules(bundle) {
  const out = [];
  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk') continue;
    if (item.modules === null || typeof item.modules !== 'object') {
      throw new Error(`bundler module metadata unavailable for chunk ${String(item.fileName)}`);
    }
    const modules = [];
    for (const [id, m] of Object.entries(item.modules)) {
      if (m === null || typeof m !== 'object') {
        throw new Error(`malformed module entry ${id} in chunk ${String(item.fileName)}`);
      }
      const len = m.renderedLength;
      if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) {
        throw new Error(`invalid renderedLength for module ${id} in chunk ${String(item.fileName)}`);
      }
      modules.push({ id, renderedLength: len });
    }
    out.push({
      fileName: item.fileName,
      modules: modules.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    });
  }
  return out.sort((a, b) => (a.fileName < b.fileName ? -1 : 1));
}

/** Writes JSON to a NEW absolute file (create-exclusive); never overwrites an existing path. */
export function writeReportExclusive(path, report) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error(`${REPORT_ENV} must be an absolute path`);
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

function cleanId(id) {
  const plain = id.replace(/^\0/, '').replaceAll('\\', '/').split('?')[0];
  return plain.startsWith('file:') ? fileURLToPath(plain).replaceAll('\\', '/') : plain;
}

function collectLeanChunks(bundle, webRoot) {
  const chunks = collectChunkModules(bundle);
  if (chunks.length === 0) throw new Error('lean build chunk metadata is missing');
  for (const chunk of chunks) {
    if (chunk.modules.length === 0) throw new Error('lean chunk module provenance is missing');
    const original = Object.values(bundle).find((item) => item.type === 'chunk' && item.fileName === chunk.fileName);
    for (const module of chunk.modules) {
      const detail = original.modules[module.id];
      const exports = detail.renderedExports;
      if ((module.renderedLength > 0 && !Array.isArray(exports))
          || (exports !== undefined && (!Array.isArray(exports) || exports.some((name) => typeof name !== 'string')))) {
        throw new Error(`lean rendered export metadata unavailable: ${module.id}`);
      }
      const id = cleanId(module.id);
      const path = `/${id}`;
      if (module.renderedLength > 0) {
        const feature = /\/src\/features\/(?:btc|solana|tron|policy|railgun|privacypools|future\/railgun-settlement)\//.test(path);
        const entry = /\/src\/App\.tsx$/.test(path);
        const archive = /\/src\/(?:components\/(?:TagArchive|BackupPanel)\.tsx|lib\/tagArchive\.ts)$/.test(path);
        const embedProtocol = /\/src\/lib\/embedProtocol\.ts$/.test(path);
        const deferredPackage = /\/(?:packages|node_modules\/@ghostpay)\/(?:btc-silent-payments|btc-family|btc-payjoin|chain-solana|chain-tron|chain-evm-extra|solana-stealth|tron-adapter|policy-scheme|pool-[^/]+|external-pools(?:-[^/]+)?|settlement-[^/]+|pir-[^/]+)(?:\/|$)/.test(path)
          || /\/tools\/railgun-[^/]+\/|\/@railgun-community(?:\/|\+)/.test(path);
        if (feature || entry || archive || embedProtocol || deferredPackage) throw new Error(`lean build rendered excluded module: ${id}`);
        // Owner stop-work containment (AGENTS.md 2026-11-25): stopped and deferred products never ship in the lean site.
        // Matched on the web-root-relative id, the same form the emitted report and its verifier use.
        const stopped = stoppedProductForModule(isAbsolute(id) ? relative(webRoot, id).replaceAll('\\', '/') : id);
        if (stopped !== undefined) throw new Error(`lean build rendered excluded stopped-product module (${stopped.id} ${stopped.name}): ${id}`);
        if (/\/src\/lib\/embedHost\.ts$/.test(path) && exports.some((name) => name !== 'notifyEmbedDone')) {
          throw new Error('lean build rendered embedding startup/profile exports');
        }
      }
      const sourceId = isAbsolute(id) ? relative(webRoot, id).replaceAll('\\', '/') : id;
      if (isAbsolute(sourceId)) throw new Error('lean module metadata cannot be made source-relative');
      module.id = `${module.id.startsWith('\0') ? 'virtual:' : ''}${sourceId}`;
      module.renderedExports = exports ?? [];
    }
  }
  return chunks;
}

function reportOutsideOutput(reportPath, outDir) {
  if (reportPath === undefined) return;
  const rel = relative(outDir, resolve(reportPath));
  if (rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))) {
    throw new Error(`${REPORT_ENV} must not be inside the web output directory`);
  }
}

function checkOutputModules(root, allowed) {
  if (!existsSync(root)) return;
  const walk = (rel) => {
    const path = rel === '' ? root : join(root, ...rel.split('/'));
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error(`lean output symlink refused: ${rel}`);
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) walk(rel === '' ? name : posix.join(rel, name));
    } else if (!info.isFile()) throw new Error(`lean output special file refused: ${rel}`);
    else if (/\.(?:[cm]?js|wasm|html?)$/i.test(rel) && !allowed.has(rel)) throw new Error(`lean output executable has no module proof: ${rel}`);
  };
  walk('');
}

/**
 * Vite plugins for the profile. Both app profiles build the local HTML pages as bundler entries;
 * only lean or explicitly requested reports add module-evidence/output behavior.
 */
export function localBuildProfilePlugins(opts) {
  const profile = parseProfile(opts.env[PROFILE_ENV]);
  const reportPath = opts.env[REPORT_ENV];
  if (reportPath !== undefined && !isAbsolute(reportPath)) throw new Error(`${REPORT_ENV} must be an absolute path`);
  const plugins = [];
  const webRoot = dirname(dirname(opts.leanAppPath));
  if (opts.worker !== true) {
    const standalonePages = new Set(HTML_ENTRY_FILES.slice(1).map((file) => resolve(webRoot, file)));
    plugins.push({
      name: 'ghostpay-local-html-entries',
      apply: 'build',
      config(config) {
        const build = config.build ??= {};
        const bundler = build.rolldownOptions ??= build.rollupOptions ?? {};
        const current = bundler.input ?? config.input;
        const pages = HTML_ENTRY_FILES.map((file) => [file.slice(0, -5), resolve(webRoot, file)]);
        // Assign the combined input once: Vite's generic array merge would otherwise duplicate existing entries.
        if (current === undefined) bundler.input = Object.fromEntries(pages);
        else if (typeof current === 'string' || Array.isArray(current)) {
          bundler.input = [...new Set([...(typeof current === 'string' ? [current] : current), ...pages.map(([, path]) => path)])];
        } else {
          const inputs = { ...current };
          for (const [name, path] of pages) {
            if (Object.values(inputs).includes(path)) continue;
            const key = `ghostpay-${name}`;
            if (Object.hasOwn(inputs, key)) throw new Error(`web HTML entry name already used: ${key}`);
            inputs[key] = path;
          }
          bundler.input = inputs;
        }
      },
      transformIndexHtml: {
        order: 'post',
        handler(html, context) {
          if (!standalonePages.has(context.filename) || context.bundle === undefined) return html;
          // cssCodeSplit:false injects the app's shared reset/print CSS into every entry. These two documents
          // explicitly load public/help.css and must not inherit the bill-only rule that hides other print content.
          const styles = new Set(Object.values(context.bundle)
            .filter((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
            .flatMap((item) => [item.fileName, `./${item.fileName}`]));
          return html.replace(/<link\b[^>]*>/gi, (tag) => {
            const href = /\bhref\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
            return /\brel\s*=\s*(["'])stylesheet\1/i.test(tag) && styles.has(href) ? '' : tag;
          });
        },
      },
    });
  }
  if (profile === 'full' && reportPath === undefined) return plugins;
  const workerEvidence = opts.workerEvidence ?? [];
  /** Stopped-product activation flags the test-only override admitted into this lean build (normally empty). */
  const overriddenFlags = [];
  if (profile === 'lean' && opts.worker !== true) {
    const localeRoots = [...new Set([webRoot, existsSync(webRoot) ? realpathSync(webRoot) : webRoot].map((root) => `${root.replaceAll('\\', '/')}/locales/`))];
    plugins.push({
      name: 'ghostpay-local-lean-entry',
      enforce: 'pre',
      apply: 'build',
      // Owner stop-work containment (AGENTS.md 2026-11-25): a truthy stopped-product activation flag from the process
      // environment or any Vite env file (config.env) refuses the lean build instead of shipping a gated product.
      configResolved(config) {
        const active = activeStoppedFlags(config.env, opts.env);
        if (active.length === 0) return;
        const list = active.map((f) => `${f.flag} (${f.product})`).join(', ');
        // Test-only escape hatch for the CI exclusion scenario that proves a flagged lean build still omits the
        // product (ci.yml ghostid-native lean-with-flag). Read from the process environment only (Vite env files load
        // VITE_* keys alone), and stripped by scripts/pages/build-pages.sh (`env -i`), so a Pages build never sees it.
        if (opts.env[ALLOW_FLAGS_ENV] === '1') {
          config.logger.warn(`lean exclusion test build with stopped-product activation flag(s) (${ALLOW_FLAGS_ENV}=1): ${list}. Not a release artifact.`);
          // Recorded in the emitted lean report, so scripts/release/verify-release-exclusions.mjs refuses this output
          // whoever built it (a manual build with the override exported cannot become release evidence).
          overriddenFlags.push(...active.map((f) => f.flag));
          return;
        }
        throw new Error(`lean build refuses stopped-product activation flag(s): ${list}`);
      },
      resolveId(source, importer) {
        return selectAppEntry(profile, source, importer, opts.leanAppPath);
      },
      // Stopped-product copy in the shipped locale catalogs (apps/web/locales/*.json) is removed from the lean site.
      // Vite ids are real paths, so a checkout reached through a symlink is matched by both spellings of the root.
      transform(code, id) {
        const [path, query = ''] = id.replace(/^\0/, '').replaceAll('\\', '/').split('?');
        if (!path.endsWith('.json') || !localeRoots.some((root) => path.startsWith(root))) return undefined;
        // Any form other than a plain JSON module import would carry the unstripped text (fails closed).
        if (query !== '' && query !== 'import') throw new Error(`lean build cannot strip stopped-product copy from locale import ?${query}: ${path}`);
        return { code: stripStoppedCatalogMessages(code).text, map: null };
      },
    });
  }
  let outDir;
  let configRoot;
  let publicCopied = [];
  let chunks;
  plugins.push({
    name: 'ghostpay-local-profile-output',
    apply: 'build',
    configResolved(config) {
      configRoot = config.root;
      outDir = resolve(config.root, config.build.outDir);
      if (opts.worker !== true) reportOutsideOutput(reportPath, outDir);
    },
    buildStart() {
      chunks = undefined;
      publicCopied = [];
      if (opts.worker !== true) workerEvidence.length = 0;
    },
    generateBundle(_o, bundle) {
      chunks = profile === 'lean' ? collectLeanChunks(bundle, webRoot) : collectChunkModules(bundle);
      if (opts.worker === true) workerEvidence.push({ chunks });
    },
    writeBundle(o, bundle) {
      if (opts.worker === true) return;
      const dest = o.dir === undefined ? outDir : resolve(configRoot, o.dir);
      reportOutsideOutput(reportPath, dest);
      if (profile === 'lean') {
        if (chunks === undefined) throw new Error('lean build module metadata is missing');
        if (bundle === undefined || bundle === null) throw new Error('lean final bundle metadata is missing');
        // Vite can emit HTML after our generateBundle hook. Only final writeBundle
        // metadata may admit emitted assets, and its chunks must pass the same proof.
        chunks = collectLeanChunks(bundle, webRoot);
        if (workerEvidence.length === 0) throw new Error('lean Worker build evidence is missing');
        const workerChunks = new Set(workerEvidence.flatMap((worker) => worker.chunks.map((chunk) => chunk.fileName)));
        const assets = Object.values(bundle).filter((item) => item.type === 'asset').map((item) => item.fileName);
        for (const name of assets) {
          if (/\.(?:[cm]?js|wasm)$/i.test(name) && !workerChunks.has(name)) throw new Error(`lean executable asset has no Worker module proof: ${name}`);
        }
        for (const sdk of EMBED_SDK_FILES) {
          if (existsSync(join(dest, sdk))) throw new Error(`lean output retains excluded embed asset: ${sdk}`);
        }
        const allowed = new Set([...chunks.map((chunk) => chunk.fileName), ...workerChunks, ...assets.filter((name) => /\.html?$/i.test(name))]);
        checkOutputModules(dest, allowed);
        publicCopied = copyPublicFiltered(opts.publicDir, dest, EMBED_SDK_FILES, true);
        checkOutputModules(dest, allowed);
        const report = {
          format: 'ghostpay-lean-build/1', profile, chunks, workers: workerEvidence, publicCopied,
          ...(overriddenFlags.length > 0 ? { exclusionTestOverride: [...new Set(overriddenFlags)] } : {}),
        };
        writeFileSync(join(dest, 'ghostpay-lean-build.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
      }
      if (reportPath !== undefined) writeReportExclusive(reportPath, { profile, chunks, workers: workerEvidence, publicCopied });
    },
  });
  return plugins;
}
