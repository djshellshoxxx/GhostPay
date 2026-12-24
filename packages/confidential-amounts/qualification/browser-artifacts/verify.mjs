import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const LIMITS = Object.freeze({ files: 128, fileBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, decodedBytes: 16 * 1024 * 1024, decodedFileBytes: 32 * 1024 * 1024, decodedTotalBytes: 64 * 1024 * 1024, literals: 10_000 });

export class ArtifactCheckError extends Error {
  constructor(code) { super(code); this.name = 'ArtifactCheckError'; this.code = code; }
}

function requireCheck(value, code) { if (!value) throw new ArtifactCheckError(code); }
export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/** The locked SDK embeds gzip/base64 WASM and plain-base64 thread-worker source. Never evaluate emitted code. */
export function embeddedPayloads(code, catalog, budget = { decodedBytes: 0 }) {
  requireCheck(Buffer.byteLength(code) <= LIMITS.fileBytes, 'OUTPUT_TOO_LARGE');
  const known = new Map(catalog.map((item) => [item.sha256, item]));
  const found = [];
  let candidates = 0;
  let decodedBytes = 0;
  for (const match of code.matchAll(/(["'`])([A-Za-z0-9+/]{64,}={0,2})\1/g)) {
    requireCheck(++candidates <= LIMITS.literals, 'TOO_MANY_EMBEDDED_LITERALS');
    const encoded = Buffer.from(match[2], 'base64');
    const gzip = encoded[0] === 0x1f && encoded[1] === 0x8b;
    let bytes = encoded;
    if (gzip) {
      try { bytes = gunzipSync(encoded, { maxOutputLength: LIMITS.decodedBytes }); }
      catch { throw new ArtifactCheckError('EMBEDDED_DECODE_FAILED'); }
    }
    requireCheck(bytes.length <= LIMITS.decodedBytes, 'EMBEDDED_TOO_LARGE');
    decodedBytes += bytes.length;
    budget.decodedBytes += bytes.length;
    requireCheck(decodedBytes <= LIMITS.decodedFileBytes && budget.decodedBytes <= LIMITS.decodedTotalBytes, 'EMBEDDED_BUDGET_EXCEEDED');
    const digest = sha256(bytes);
    const item = known.get(digest);
    const wasm = bytes.length >= 8 && bytes.subarray(0, 4).equals(Buffer.from([0, 97, 115, 109]));
    // Unknown ordinary JS string literals are not artifacts. A compressed or WASM payload must be catalogued.
    requireCheck(!gzip || wasm, 'EMBEDDED_WASM_INVALID');
    requireCheck(!wasm || item?.kind === 'wasm', 'UNKNOWN_EMBEDDED_WASM');
    if (!item) continue;
    requireCheck(bytes.length === item.size, 'EMBEDDED_SIZE_MISMATCH');
    requireCheck(encoded.toString('base64') === match[2], 'EMBEDDED_ENCODING_INVALID');
    found.push({ id: item.id, kind: item.kind, family: item.family, version: item.version, size: bytes.length, sha256: digest, encoding: gzip ? 'gzip+base64' : 'base64', offset: match.index });
  }
  return found;
}

function reachable(entry, files) {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    const file = files.get(name);
    requireCheck(file !== undefined, 'OUTPUT_REFERENCE_MISSING');
    seen.add(name);
    for (const target of [...(file.imports ?? []), ...(file.dynamicImports ?? [])]) visit(target);
  };
  visit(entry);
  return seen;
}

/**
 * Verify this isolated build against its freshly captured build inventory and the separately pinned SDK catalog.
 * The inventory is a local build result, not a signature or authentication mechanism for downloaded manifests.
 */
export async function verifyOutput({ directory, files, entryFile, workerEntries, catalog, required }) {
  requireCheck(files.length > 0 && files.length <= LIMITS.files, 'OUTPUT_COUNT_INVALID');
  requireCheck(workerEntries.length === 1, 'WORKER_SHAPE_UNSUPPORTED');
  const root = resolve(directory);
  const byName = new Map();
  const text = new Map();
  const payloads = [];
  const decodeBudget = { decodedBytes: 0 };
  let totalBytes = 0;
  for (const file of files) {
    requireCheck(typeof file.fileName === 'string' && !byName.has(file.fileName), 'OUTPUT_PATH_INVALID');
    const path = resolve(root, file.fileName);
    requireCheck(path.startsWith(root + sep), 'OUTPUT_PATH_INVALID');
    let info;
    try { info = await lstat(path); } catch { throw new ArtifactCheckError('OUTPUT_MISSING'); }
    requireCheck(info.isFile() && !info.isSymbolicLink(), 'OUTPUT_PATH_INVALID');
    requireCheck(info.size <= LIMITS.fileBytes && (totalBytes += info.size) <= LIMITS.totalBytes, 'OUTPUT_TOO_LARGE');
    requireCheck(info.size === file.size, 'OUTPUT_SIZE_MISMATCH');
    const bytes = await readFile(path);
    requireCheck(sha256(bytes) === file.sha256, 'OUTPUT_HASH_MISMATCH');
    byName.set(file.fileName, file);
    if (/\.(?:m?js)$/.test(file.fileName)) {
      const code = bytes.toString('utf8');
      text.set(file.fileName, code);
      for (const payload of embeddedPayloads(code, catalog, decodeBudget)) payloads.push({ file: file.fileName, ...payload });
    }
  }
  const main = reachable(entryFile, byName);
  const worker = reachable(workerEntries[0], byName);
  // Vite rewrites the SDK's actual new Worker(new URL(...)) reference into a main-graph chunk.
  requireCheck([...main].some((name) => text.get(name)?.includes(workerEntries[0])), 'WORKER_REFERENCE_MISSING');
  const groups = { main, worker };
  const checks = [];
  for (const [group, ids] of Object.entries(required)) {
    requireCheck(groups[group] !== undefined, 'ARTIFACT_GROUP_INVALID');
    for (const id of ids) {
      const matches = payloads.filter((payload) => groups[group].has(payload.file) && payload.id === id);
      requireCheck(matches.length > 0, 'REQUIRED_EMBEDDED_ARTIFACT_MISSING');
      checks.push({ group, id, files: [...new Set(matches.map((match) => match.file))] });
    }
  }
  return { status: 'verified-offline-build', totalBytes, decodedBytes: decodeBudget.decodedBytes, fileCount: files.length, checks, embedded: payloads };
}
