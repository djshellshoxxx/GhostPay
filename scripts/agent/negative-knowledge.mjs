#!/usr/bin/env node
// Git-blob-pinned negative knowledge ledger (.ai/negative-knowledge.jsonl).
// Stores verified intentional deviations, environment quirks, and scope boundaries keyed by
// exact Git blob SHA-1 hashes so entries auto-invalidate whenever a referenced file changes.
//
// Usage:
//   node scripts/agent/negative-knowledge.mjs --check [--json]
//   node scripts/agent/negative-knowledge.mjs --query <term> [--category <cat>] [--include-stale] [--json]
//   node scripts/agent/negative-knowledge.mjs --for-files <a,b> [--include-stale] [--json]
//   node scripts/agent/negative-knowledge.mjs --refresh-blobs <NK-001|all>
//   node scripts/agent/negative-knowledge.mjs --add --id NK-015 --category deviation --paths a,b --applies-to dir/ --source a#L1 --summary "..."
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const LEDGER_REL_PATH = '.ai/negative-knowledge.jsonl';
export const MAX_ENTRIES = 100;
export const MAX_BYTES = 32 * 1024; // 32 KiB ceiling so ledger never bloats like ACTIVE_WORK.md
export const MAX_SUMMARY_CHARS = 280;
export const VALID_CATEGORIES = new Set([
  'deviation',
  'env-quirk',
  'scope-boundary',
  'verified-non-bug',
]);

const ID_RE = /^NK-\d{3,}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SECRET_RE =
  /(PRIVATE\x20KEY-----|0x[0-9a-fA-F]{64}\b.*(private|secret)|(private|secret|mnemonic).{0,40}0x[0-9a-fA-F]{64}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|\bsk-(proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})/i;

/** Compute the exact Git blob SHA-1 hash for a Buffer without shelling out. */
export function gitBlobSha1(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
}

/** Normalize and validate a repository-relative POSIX path. */
export function normalizeRelPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const norm = posix.normalize(cleaned);
  if (norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
  return norm;
}

/** Resolve a normalized repo-relative path safely inside root. */
function safeResolve(root, relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return null;
  const absRoot = resolve(root);
  const absTarget = resolve(absRoot, norm);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) return null;
  return { norm, absTarget };
}

export function hashFileBlob(root, relPath) {
  const resolved = safeResolve(root, relPath);
  if (!resolved || !existsSync(resolved.absTarget)) return null;
  return gitBlobSha1(readFileSync(resolved.absTarget));
}

export function containsSecretPattern(text) {
  return typeof text === 'string' && SECRET_RE.test(text);
}

/** Parse JSONL ledger content into entries + syntax errors. */
export function parseLedger(content) {
  const entries = [];
  const errors = [];
  const rawLines = content.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        errors.push(`line ${i + 1}: entry must be a JSON object`);
      } else {
        entries.push({ line: i + 1, entry: obj });
      }
    } catch (err) {
      errors.push(`line ${i + 1}: invalid JSON (${err.message})`);
    }
  }
  return { entries, errors };
}

/** Evaluate blob freshness for a single entry without throwing. */
export function checkEntryBlobs(root, entry) {
  const stalePaths = [];
  const missingPaths = [];
  const paths = Array.isArray(entry.paths) ? entry.paths : [];
  const blobs = entry.blobs && typeof entry.blobs === 'object' ? entry.blobs : {};

  for (const p of paths) {
    const actual = hashFileBlob(root, p);
    if (actual === null) {
      missingPaths.push(p);
    } else if (blobs[p] !== actual) {
      stalePaths.push({ path: p, expected: blobs[p] ?? null, actual });
    }
  }
  return {
    fresh: stalePaths.length === 0 && missingPaths.length === 0,
    stalePaths,
    missingPaths,
  };
}

/**
 * Validate ledger schema, size caps, secret safety, and optionally strict blob freshness.
 * Returns { ok, bytes, entryCount, errors, stale, missing, evaluated }.
 */
export function validateLedger(root, content, { strictBlobs = true } = {}) {
  const bytes = Buffer.byteLength(content, 'utf8');
  const { entries, errors: parseErrors } = parseLedger(content);
  const errors = [...parseErrors];
  const stale = [];
  const missing = [];
  const evaluated = [];
  const seenIds = new Set();

  if (bytes > MAX_BYTES) {
    errors.push(`ledger size ${bytes} bytes exceeds ${MAX_BYTES}-byte hard cap`);
  }
  if (entries.length > MAX_ENTRIES) {
    errors.push(`entry count ${entries.length} exceeds ${MAX_ENTRIES}-entry hard cap`);
  }
  if (containsSecretPattern(content)) {
    errors.push('ledger contains text matching a committed-secret pattern');
  }

  for (const { line, entry } of entries) {
    const prefix = `line ${line} (${entry.id ?? 'no-id'})`;
    if (typeof entry.id !== 'string' || !ID_RE.test(entry.id)) {
      errors.push(`${prefix}: invalid id (expected NK-001 style)`);
    } else if (seenIds.has(entry.id)) {
      errors.push(`${prefix}: duplicate id ${entry.id}`);
    } else {
      seenIds.add(entry.id);
    }

    if (!VALID_CATEGORIES.has(entry.category)) {
      errors.push(`${prefix}: invalid category "${entry.category}"`);
    }

    if (typeof entry.summary !== 'string' || !entry.summary.trim()) {
      errors.push(`${prefix}: summary must be a non-empty string`);
    } else {
      if (entry.summary.length > MAX_SUMMARY_CHARS) {
        errors.push(`${prefix}: summary length ${entry.summary.length} exceeds ${MAX_SUMMARY_CHARS} chars`);
      }
      if (/[\r\n]/.test(entry.summary)) {
        errors.push(`${prefix}: summary must be single-line`);
      }
    }

    if (typeof entry.recordedAt !== 'string' || !ISO_DATE_RE.test(entry.recordedAt)) {
      errors.push(`${prefix}: recordedAt must be YYYY-MM-DD`);
    }

    if (typeof entry.source !== 'string' || !entry.source.trim()) {
      errors.push(`${prefix}: source must be a non-empty file reference`);
    } else {
      const sourcePath = entry.source.split('#')[0];
      const resolvedSource = safeResolve(root, sourcePath);
      if (!resolvedSource || (strictBlobs && !existsSync(resolvedSource.absTarget))) {
        errors.push(`${prefix}: source file not found (${sourcePath})`);
      }
    }

    if (!Array.isArray(entry.paths) || entry.paths.length === 0) {
      errors.push(`${prefix}: paths must be a non-empty string array`);
    } else {
      const seenPaths = new Set();
      for (const rawP of entry.paths) {
        const norm = normalizeRelPath(rawP);
        if (!norm || norm !== rawP) {
          errors.push(`${prefix}: invalid or non-normalized path "${rawP}"`);
        } else if (seenPaths.has(norm)) {
          errors.push(`${prefix}: duplicate path "${norm}"`);
        } else {
          seenPaths.add(norm);
        }
      }
      if (!entry.blobs || typeof entry.blobs !== 'object' || Array.isArray(entry.blobs)) {
        errors.push(`${prefix}: blobs must be an object mapping each pinned path to a Git blob SHA-1`);
      } else {
        const blobKeys = Object.keys(entry.blobs);
        for (const p of seenPaths) {
          if (typeof entry.blobs[p] !== 'string' || !SHA1_RE.test(entry.blobs[p])) {
            errors.push(`${prefix}: invalid or missing blob SHA-1 for "${p}"`);
          }
        }
        for (const k of blobKeys) {
          if (!seenPaths.has(k)) {
            errors.push(`${prefix}: blobs contains unpinned extra path "${k}"`);
          }
        }
      }
    }

    if (entry.appliesTo !== undefined) {
      if (!Array.isArray(entry.appliesTo) || entry.appliesTo.length === 0) {
        errors.push(`${prefix}: appliesTo must be a non-empty array when present`);
      } else {
        for (const scope of entry.appliesTo) {
          if (typeof scope !== 'string' || !scope.trim() || scope.includes('..') || scope.startsWith('/')) {
            errors.push(`${prefix}: invalid appliesTo scope "${scope}"`);
          }
        }
      }
    }

    const status = checkEntryBlobs(root, entry);
    const ref = typeof entry.source === 'string' && entry.source.split('#')[0];
    const source = ref && safeResolve(root, ref);
    if (source && !existsSync(source.absTarget) && !status.missingPaths.includes(ref)) {
      status.missingPaths.push(ref);
      status.fresh = false;
    }
    for (const m of status.missingPaths) missing.push({ id: entry.id, path: m });
    for (const s of status.stalePaths) stale.push({ id: entry.id, ...s });
    evaluated.push({ entry, ...status });
  }

  if (strictBlobs && missing.length > 0) {
    for (const m of missing) errors.push(`${m.id}: pinned file missing (${m.path})`);
  }
  if (strictBlobs && stale.length > 0) {
    for (const s of stale) {
      errors.push(`${s.id}: stale blob for ${s.path} (pinned ${s.expected?.slice(0, 12)}, current ${s.actual.slice(0, 12)})`);
    }
  }

  return {
    ok: errors.length === 0,
    bytes,
    entryCount: entries.length,
    errors,
    stale,
    missing,
    evaluated,
  };
}

function scopeMatchesFile(scope, filePath) {
  const cleanScope = scope.replace(/^\.\//, '');
  const cleanFile = filePath.replace(/^\.\//, '').replace(/\/+$/, '');
  if (cleanScope === '*') return true;
  const trimmedScope = cleanScope.replace(/\/+$/, '');
  return cleanFile === trimmedScope || cleanFile.startsWith(`${trimmedScope}/`);
}

/** Query evaluated entries; auto-excludes stale/missing entries unless includeStale is true. */
export function queryEvaluated(evaluated, { query = null, forFiles = null, category = null, includeStale = false } = {}) {
  const q = query ? query.toLowerCase() : null;
  const files = forFiles ? forFiles.map((f) => normalizeRelPath(f)).filter(Boolean) : null;
  const matches = [];
  let suppressedStale = 0;

  for (const item of evaluated) {
    const { entry, fresh } = item;
    if (category && entry.category !== category) continue;

    let hit = true;
    if (q) {
      const haystack = [
        entry.id,
        entry.category,
        entry.summary,
        entry.source,
        ...(entry.paths ?? []),
        ...(entry.appliesTo ?? []),
      ]
        .join(' ')
        .toLowerCase();
      hit = haystack.includes(q);
    }

    if (hit && files && files.length > 0) {
      const scopes = [...(entry.paths ?? []), ...(entry.appliesTo ?? [])];
      hit = files.some((f) => scopes.some((s) => scopeMatchesFile(s, f)));
    }

    if (!hit) continue;
    if (!fresh && !includeStale) {
      suppressedStale++;
      continue;
    }
    matches.push(item);
  }

  return { matches, suppressedStale };
}

function serializeLedger(entries) {
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

function parseArgs(argv) {
  const opts = {
    mode: null,
    query: null,
    forFiles: null,
    category: null,
    includeStale: false,
    json: false,
    refreshTarget: null,
    add: {},
  };
  const next = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.mode = 'check';
    else if (a === '--query') {
      opts.mode = 'query';
      opts.query = next(i++, a);
    } else if (a === '--for-files') {
      opts.mode = 'query';
      opts.forFiles = next(i++, a).split(',').filter(Boolean);
    } else if (a === '--category') {
      opts.category = next(i++, a);
    } else if (a === '--include-stale') {
      opts.includeStale = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--refresh-blobs') {
      opts.mode = 'refresh';
      opts.refreshTarget = next(i++, a);
    } else if (a === '--add') {
      opts.mode = 'add';
    } else if (a === '--id') opts.add.id = next(i++, a);
    else if (a === '--paths') opts.add.paths = next(i++, a).split(',').filter(Boolean);
    else if (a === '--applies-to') opts.add.appliesTo = next(i++, a).split(',').filter(Boolean);
    else if (a === '--source') opts.add.source = next(i++, a);
    else if (a === '--summary') opts.add.summary = next(i++, a);
    else if (a === '-h' || a === '--help') {
      console.log(
        [
          'Usage:',
          '  node scripts/agent/negative-knowledge.mjs --check [--json]',
          '  node scripts/agent/negative-knowledge.mjs --query <term> [--category <cat>] [--include-stale] [--json]',
          '  node scripts/agent/negative-knowledge.mjs --for-files <path1,path2> [--include-stale] [--json]',
          '  node scripts/agent/negative-knowledge.mjs --refresh-blobs <NK-001|all>',
          '  node scripts/agent/negative-knowledge.mjs --add --id NK-015 --category <cat> --paths <a,b> [--applies-to <dir/>] --source <ref> --summary "<text>"',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!opts.mode) opts.mode = 'query';
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ledgerAbs = join(DEFAULT_ROOT, LEDGER_REL_PATH);
  if (!existsSync(ledgerAbs)) {
    console.error(`Missing ledger: ${LEDGER_REL_PATH}`);
    process.exit(1);
  }
  const content = readFileSync(ledgerAbs, 'utf8');

  if (opts.mode === 'check') {
    const res = validateLedger(DEFAULT_ROOT, content, { strictBlobs: true });
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: res.ok,
            ledger: LEDGER_REL_PATH,
            entryCount: res.entryCount,
            maxEntries: MAX_ENTRIES,
            bytes: res.bytes,
            maxBytes: MAX_BYTES,
            staleCount: res.stale.length,
            missingCount: res.missing.length,
            errors: res.errors,
          },
          null,
          2,
        ),
      );
    } else if (res.ok) {
      console.log(
        `OK: ${LEDGER_REL_PATH} (${res.entryCount}/${MAX_ENTRIES} entries, ${res.bytes}/${MAX_BYTES} bytes, 0 stale blobs).`,
      );
    } else {
      console.error(`FAILED: ${LEDGER_REL_PATH} validation errors (${res.errors.length}):`);
      for (const e of res.errors) console.error(`  - ${e}`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (opts.mode === 'query') {
    const res = validateLedger(DEFAULT_ROOT, content, { strictBlobs: false });
    if (!res.ok) {
      console.error(`Ledger schema errors in ${LEDGER_REL_PATH}:`);
      for (const e of res.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    const { matches, suppressedStale } = queryEvaluated(res.evaluated, {
      query: opts.query,
      forFiles: opts.forFiles,
      category: opts.category,
      includeStale: opts.includeStale,
    });
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            matches: matches.map((m) => ({
              ...m.entry,
              fresh: m.fresh,
              stalePaths: m.stalePaths.map((s) => s.path),
            })),
            suppressedStale,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (matches.length === 0) {
      console.log(`No matching fresh entries in ${LEDGER_REL_PATH}.`);
    } else {
      for (const m of matches) {
        const tag = m.fresh ? '' : ` [STALE: re-verify ${m.stalePaths.map((s) => s.path).join(', ')}]`;
        console.log(`${m.entry.id} [${m.entry.category}]${tag} ${m.entry.summary} (${m.entry.source})`);
      }
    }
    if (suppressedStale > 0) {
      console.log(
        `Note: ${suppressedStale} matching stale entry/entries omitted because pinned files changed (pass --include-stale to inspect and re-verify).`,
      );
    }
    return;
  }

  if (opts.mode === 'refresh') {
    const parsed = parseLedger(content);
    if (parsed.errors.length > 0) {
      for (const e of parsed.errors) console.error(e);
      process.exit(1);
    }
    let updated = 0;
    const nextEntries = parsed.entries.map(({ entry }) => {
      if (opts.refreshTarget !== 'all' && entry.id !== opts.refreshTarget) return entry;
      const nextBlobs = {};
      for (const p of entry.paths) {
        const h = hashFileBlob(DEFAULT_ROOT, p);
        if (!h) throw new Error(`Cannot refresh ${entry.id}: pinned path missing (${p})`);
        nextBlobs[p] = h;
      }
      updated++;
      return { ...entry, blobs: nextBlobs, recordedAt: new Date().toISOString().slice(0, 10) };
    });
    if (updated === 0) {
      console.error(`No entry matched "${opts.refreshTarget}".`);
      process.exit(1);
    }
    const serialized = serializeLedger(nextEntries);
    const check = validateLedger(DEFAULT_ROOT, serialized, { strictBlobs: false });
    const invalid = check.evaluated.filter(({ entry, fresh }) =>
      !fresh && (opts.refreshTarget === 'all' || entry.id === opts.refreshTarget));
    if (invalid.length) throw new Error('Refreshed entry still has missing or stale references');
    if (!check.ok) {
      for (const e of check.errors) console.error(e);
      process.exit(1);
    }
    writeFileSync(ledgerAbs, serialized, 'utf8');
    console.log(`Refreshed ${updated} entry/entries in ${LEDGER_REL_PATH}.`);
    return;
  }

  if (opts.mode === 'add') {
    const { id, paths, appliesTo, source, summary } = opts.add;
    const category = opts.category;
    if (!id || !category || !paths?.length || !source || !summary) {
      console.error('--add requires --id, --category, --paths, --source, and --summary');
      process.exit(1);
    }
    const blobs = {};
    const normPaths = [];
    for (const rawP of paths) {
      const norm = normalizeRelPath(rawP);
      if (!norm) throw new Error(`Invalid path: ${rawP}`);
      const h = hashFileBlob(DEFAULT_ROOT, norm);
      if (!h) throw new Error(`File not found for blob pin: ${norm}`);
      normPaths.push(norm);
      blobs[norm] = h;
    }
    const parsed = parseLedger(content);
    if (parsed.errors.length > 0) throw new Error(parsed.errors.join('; '));
    const entry = {
      id,
      category,
      paths: normPaths,
      ...(appliesTo?.length ? { appliesTo } : {}),
      blobs,
      summary: summary.trim(),
      source: source.trim(),
      recordedAt: new Date().toISOString().slice(0, 10),
    };
    const nextContent = serializeLedger([...parsed.entries.map((e) => e.entry), entry]);
    const check = validateLedger(DEFAULT_ROOT, nextContent, { strictBlobs: true });
    if (!check.ok) {
      for (const e of check.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    writeFileSync(ledgerAbs, nextContent, 'utf8');
    console.log(`Added ${id} to ${LEDGER_REL_PATH} (${check.entryCount}/${MAX_ENTRIES} entries).`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
