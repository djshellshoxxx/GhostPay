// Canary-secret scanner and directory snapshot/diff used by the secret-hygiene scenarios. A clean scan only means the
// listed encodings were absent from the listed bytes; callers must say what they did not scan.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

const MIN_CANARY = 12;

function base64Windows(bytes) {
  // Bytes embedded in a longer base64 stream can sit at three alignments; keep the characters each alignment fixes.
  const windows = [];
  for (let pad = 0; pad < 3; pad++) {
    const encoded = Buffer.concat([Buffer.alloc(pad), bytes]).toString('base64');
    const start = Math.ceil((8 * pad) / 6);
    const end = Math.floor((8 * (pad + bytes.length)) / 6);
    if (end > start) windows.push(encoded.slice(start, end));
  }
  return windows;
}

function variantsOf({ label, value }) {
  if (typeof value !== 'string' || value.length < MIN_CANARY) throw new Error(`canary "${label}" must be a string of at least ${MIN_CANARY} characters`);
  const utf8 = Buffer.from(value, 'utf8');
  const variants = [
    { variant: 'utf8', needle: utf8 },
    { variant: 'utf16le', needle: Buffer.from(value, 'utf16le') },
    { variant: 'hex', needle: Buffer.from(utf8.toString('hex')) },
  ];
  for (const window of base64Windows(utf8)) variants.push({ variant: 'base64', needle: Buffer.from(window) });
  const url = encodeURIComponent(value);
  if (url !== value) variants.push({ variant: 'urlencoded', needle: Buffer.from(url) });
  const json = JSON.stringify(value).slice(1, -1);
  if (json !== value) variants.push({ variant: 'json', needle: Buffer.from(json) });
  return variants.map((entry) => ({ label, ...entry }));
}

/** Every occurrence of any canary (any encoding) in `buffer`. */
export function scanBuffer(buffer, canaries) {
  const hay = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const hits = [];
  for (const canary of canaries) {
    for (const { label, variant, needle } of variantsOf(canary)) {
      const offset = hay.indexOf(needle);
      if (offset >= 0) hits.push({ label, variant, offset });
    }
  }
  return hits;
}

/** Walks `dir` without following symlinks. Names, symlink targets and file bytes are all scanned. */
export function scanTreeDetailed(dir, canaries, { maxBytes = 256 * 1024 * 1024 } = {}) {
  const hits = [];
  const skipped = [];
  let files = 0;
  let bytes = 0;
  const visit = (path) => {
    const rel = relative(dir, path);
    if (rel !== '') {
      for (const hit of scanBuffer(Buffer.from(rel), canaries)) hits.push({ ...hit, variant: 'path', path: rel });
    }
    const info = lstatSync(path);
    if (info.isSymbolicLink()) {
      for (const hit of scanBuffer(Buffer.from(readlinkSync(path)), canaries)) hits.push({ ...hit, variant: 'path', path: rel });
    } else if (info.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
    } else if (info.isFile()) {
      if (info.size > maxBytes) {
        skipped.push(rel);
        return;
      }
      files++;
      bytes += info.size;
      for (const hit of scanBuffer(readFileSync(path), canaries)) hits.push({ ...hit, path: rel });
    }
  };
  visit(dir);
  return { hits, files, bytes, skipped };
}

export function scanTree(dir, canaries, options) {
  return scanTreeDetailed(dir, canaries, options).hits;
}

/** Path -> {type, size, sha256}; the tree root itself is not listed. */
export function snapshotTree(dir) {
  const entries = new Map();
  const visit = (path) => {
    const rel = relative(dir, path);
    const info = lstatSync(path);
    if (rel !== '') {
      if (info.isSymbolicLink()) entries.set(rel, { type: 'symlink', size: 0, sha256: createHash('sha256').update(readlinkSync(path)).digest('hex') });
      else if (info.isDirectory()) entries.set(rel, { type: 'dir', size: 0, sha256: '' });
      else if (info.isFile()) entries.set(rel, { type: 'file', size: info.size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
      else entries.set(rel, { type: 'special', size: 0, sha256: '' });
    }
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(dir);
  return entries;
}

export function diffSnapshots(before, after) {
  const added = [];
  const changed = [];
  const removed = [];
  for (const [path, entry] of after) {
    const old = before.get(path);
    if (old === undefined) added.push(path);
    else if (old.type !== entry.type || old.size !== entry.size || old.sha256 !== entry.sha256) changed.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) removed.push(path);
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}
