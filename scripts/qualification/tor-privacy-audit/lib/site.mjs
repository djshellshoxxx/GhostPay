// Loading, cloning and mutating a built Pages site in memory. The static detectors only ever read a Site, so a
// mutation control plants a violation by editing the in-memory copy; nothing on disk is touched.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { lexJs } from './lexjs.mjs';

/** Extensions read as UTF-8 text; every other file is kept as a byte length only. */
export const TEXT_EXTENSIONS = Object.freeze(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.txt', '.xml', '.map', '.webmanifest']);

export const extOf = (path) => {
  const base = posix.basename(path);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
};

/**
 * @typedef {{ label: string, files: Map<string, string>, binary: Map<string, number> }} Site
 * `files` maps a site-relative POSIX path to its text; `binary` maps non-text paths to their size. `inventory` is the
 * repository inventory (lib/inventory.mjs) the run was given, when there is one; no detector needs it except to accept a
 * reviewed name that the inventory documents.
 */

/** Reads every regular file below `dir`. A symlink anywhere is refused: the artifact must be plain files. */
export function loadSite(dir, label = dir) {
  /** @type {Site} */
  const site = { label, files: new Map(), binary: new Map() };
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name);
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) throw new Error(`symlink in site: ${r}`);
      if (st.isDirectory()) walk(a, r);
      else if (st.isFile()) {
        if (TEXT_EXTENSIONS.includes(extOf(r))) site.files.set(r, readFileSync(a, 'utf8'));
        else site.binary.set(r, st.size);
      }
    }
  };
  walk(dir, '');
  return site;
}

/** A Site from an object of path -> text (tests and mutation controls). */
export function siteFromObject(files, label = 'synthetic') {
  return { label, files: new Map(Object.entries(files)), binary: new Map() };
}

export function cloneSite(site) {
  return { label: site.label, files: new Map(site.files), binary: new Map(site.binary), ...(site.inventory === undefined ? {} : { inventory: site.inventory }) };
}

/** The main application bundle (assets/index-*.js). */
export const entryJs = (site) => [...site.files.keys()].find((p) => /^assets\/index-[^/]*\.js$/.test(p)) ?? [...site.files.keys()].find((p) => extOf(p) === '.js');
export const htmlFiles = (site) => [...site.files].filter(([p]) => extOf(p) === '.html');
export const cssFiles = (site) => [...site.files].filter(([p]) => extOf(p) === '.css');
export const jsFiles = (site) => [...site.files].filter(([p]) => extOf(p) === '.js' || extOf(p) === '.mjs');

const lexCache = new WeakMap();
/** Lexed view of a JavaScript file of `site` (cached per site object and text). */
export function lexed(site, path) {
  const text = site.files.get(path);
  if (text === undefined) throw new Error(`no such file: ${path}`);
  let byPath = lexCache.get(site);
  if (byPath === undefined) { byPath = new Map(); lexCache.set(site, byPath); }
  const hit = byPath.get(path);
  if (hit !== undefined && hit.text === text) return hit.lex;
  const lex = lexJs(text);
  byPath.set(path, { text, lex });
  return lex;
}

/** A short single-line context around `index` for evidence, with control characters removed. */
export function snippet(text, index, length = 0, radius = 50) {
  const from = Math.max(0, index - radius);
  return text.slice(from, Math.min(text.length, index + length + radius)).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}
