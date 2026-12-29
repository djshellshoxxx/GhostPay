#!/usr/bin/env node
// Scoped, context-bounded ripgrep wrapper for GhostPay (with pure-Node fallback when rg is absent).
// Respects root .rgignore by default (skipping ~45+ MB of historical dumps, ledgers,
// locales, test vectors, and vendored libraries) with explicit opt-in flags when needed.
//
// Usage:
//   node scripts/agent/search.mjs <pattern>                          # search active code (apps/ packages/ tools/ scripts/)
//   node scripts/agent/search.mjs --scope web <pattern>              # search apps/web/src/
//   node scripts/agent/search.mjs --scope core <pattern>             # search active lean-beta core packages + apps/web/src/
//   node scripts/agent/search.mjs --scope docs <pattern>             # search authoritative docs/ (respects .rgignore)
//   node scripts/agent/search.mjs --scope tests <pattern>            # search test files only
//   node scripts/agent/search.mjs --all <pattern>                    # search ENTIRE repo including .rgignore and hidden paths (except .git)
//   node scripts/agent/search.mjs --include-excluded --scope docs <pattern>
//   node scripts/agent/search.mjs --claims <path-or-term>            # bounded search of docs/ai/ACTIVE_WORK.md
//   node scripts/agent/search.mjs --files-only <pattern>             # list matching file paths only
//   node scripts/agent/search.mjs --limit 40 <pattern>               # cap output lines (default 80; 0 = unlimited)
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_FALLBACK_FILE_BYTES = 32 * 1024 * 1024;
const TEST_FILE_RE = /(\.test\.[^/]+|\.spec\.[^/]+|\.t\.sol)$/;

export const SCOPES = Object.freeze({
  code: ['apps', 'packages', 'tools', 'scripts'],
  web: ['apps/web/src'],
  packages: ['packages'],
  core: [
    'apps/web/src',
    'packages/address-safety/src',
    'packages/chain-adapters/src',
    'packages/core-crypto/src',
    'packages/invoice-schema/src',
    'packages/net-transport/src',
    'packages/payment-uri/src',
    'packages/qr-exchange/src',
    'packages/scan-source/src',
    'packages/secret-box/src',
    'packages/tx-review/src',
    'packages/ux-vault/src',
    'packages/ux-receipts/src',
  ],
  docs: ['docs', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'SECURITY.md'],
  tests: ['apps', 'packages', 'scripts', 'tools'],
  all: ['.'],
});

export function buildRgArgs({
  pattern,
  scope = 'code',
  includeExcluded = false,
  claims = false,
  filesOnly = false,
  fixedStrings = false,
  ignoreCase = false,
  root = ROOT,
}) {
  if (!pattern || typeof pattern !== 'string') throw new Error('A search pattern is required');
  const args = ['--color=never'];
  if (filesOnly) args.push('-l');
  else args.push('-n');
  if (fixedStrings) args.push('-F');
  if (ignoreCase) args.push('-i');

  if (claims) {
    args.push('--no-ignore', '--', pattern, 'docs/ai/ACTIVE_WORK.md');
    return args;
  }
  if (!Object.hasOwn(SCOPES, scope)) {
    throw new Error(`Unknown scope "${scope}". Valid scopes: ${Object.keys(SCOPES).join(', ')}`);
  }
  if (includeExcluded || scope === 'all') {
    args.push('--no-ignore');
  }
  if (scope === 'all') {
    args.push('--hidden', '--glob', '!.git/**');
  }
  if (scope === 'tests') {
    args.push('-g', '*.test.*', '-g', '*.spec.*', '-g', '*.t.sol');
  }
  const targets = SCOPES[scope].filter((p) => p === '.' || existsSync(join(root, p)));
  args.push('--', pattern, ...targets);
  return args;
}

function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

function loadRgIgnoreMatchers(root) {
  const ignorePath = join(root, '.rgignore');
  if (!existsSync(ignorePath)) return [];
  const raw = readFileSync(ignorePath, 'utf8');
  const matchers = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    const cleaned = (dirOnly ? line.slice(0, -1) : line).replace(/^\/+/, '');
    if (!cleaned) continue;
    const anchored = cleaned.includes('/');
    const re = globToRegExp(cleaned);
    matchers.push({ dirOnly, anchored, re });
  }
  return matchers;
}

function isIgnored(relPosix, isDir, matchers) {
  const name = basename(relPosix);
  for (const m of matchers) {
    if (m.dirOnly && !isDir) continue;
    if (m.anchored) {
      if (m.re.test(relPosix)) return true;
    } else if (m.re.test(name) || m.re.test(relPosix)) {
      return true;
    }
  }
  return false;
}

function buildLineMatcher(pattern, { fixedStrings = false, ignoreCase = false }) {
  if (fixedStrings) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return (line) => (ignoreCase ? line.toLowerCase().includes(needle) : line.includes(needle));
  }
  let re;
  try {
    re = new RegExp(pattern, ignoreCase ? 'i' : '');
  } catch (e) {
    throw new Error(`Invalid regex pattern: ${e.message}`);
  }
  return (line) => re.test(line);
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function collectFiles(root, targets, { includeExcluded, includeHidden, testsOnly, matchers }) {
  const files = [];
  const walk = (absPath, relPosix) => {
    let entries;
    try {
      entries = readdirSync(absPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.name === '.git') continue;
      if (!includeHidden && ent.name.startsWith('.')) continue;
      const childAbs = join(absPath, ent.name);
      const childRel = relPosix ? `${relPosix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!includeExcluded && isIgnored(childRel, true, matchers)) continue;
        walk(childAbs, childRel);
      } else if (ent.isFile()) {
        if (!includeExcluded && isIgnored(childRel, false, matchers)) continue;
        if (testsOnly && !TEST_FILE_RE.test(ent.name)) continue;
        files.push({ absPath: childAbs, relPosix: childRel });
      }
    }
  };

  for (const target of targets) {
    const absTarget = target === '.' ? root : join(root, target);
    if (!existsSync(absTarget)) continue;
    let st;
    try {
      st = statSync(absTarget);
    } catch {
      continue;
    }
    if (st.isFile()) {
      const relPosix = toPosix(relative(root, absTarget));
      if (!includeExcluded && isIgnored(relPosix, false, matchers)) continue;
      if (testsOnly && !TEST_FILE_RE.test(basename(relPosix))) continue;
      files.push({ absPath: absTarget, relPosix });
    } else if (st.isDirectory()) {
      const relPosix = target === '.' ? '' : toPosix(relative(root, absTarget));
      if (relPosix && !includeExcluded && isIgnored(relPosix, true, matchers)) continue;
      walk(absTarget, relPosix);
    }
  }
  return files;
}

function runNodeFallbackSearch(opts, root) {
  const {
    pattern,
    scope = 'code',
    includeExcluded = false,
    claims = false,
    filesOnly = false,
    fixedStrings = false,
    ignoreCase = false,
  } = opts;
  const matcher = buildLineMatcher(pattern, { fixedStrings, ignoreCase });
  const effectiveIncludeExcluded = claims || includeExcluded || scope === 'all';
  const includeHidden = !claims && scope === 'all';
  const testsOnly = !claims && scope === 'tests';
  const targets = claims ? ['docs/ai/ACTIVE_WORK.md'] : SCOPES[scope];
  const matchers = effectiveIncludeExcluded ? [] : loadRgIgnoreMatchers(root);
  const files = collectFiles(root, targets, {
    includeExcluded: effectiveIncludeExcluded,
    includeHidden,
    testsOnly,
    matchers,
  });
  const omitFilename = claims;
  const out = [];

  for (const f of files) {
    let buf;
    try {
      const st = statSync(f.absPath);
      if (st.size > MAX_FALLBACK_FILE_BYTES) continue;
      buf = readFileSync(f.absPath);
    } catch {
      continue;
    }
    const probeLen = Math.min(buf.length, 8192);
    if (buf.subarray(0, probeLen).includes(0)) continue;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (let i = 0; i < lines.length; i++) {
      if (matcher(lines[i])) {
        if (filesOnly) {
          out.push(f.relPosix);
          break;
        }
        out.push(omitFilename ? `${i + 1}:${lines[i]}` : `${f.relPosix}:${i + 1}:${lines[i]}`);
      }
    }
  }
  return out;
}

export function runSearch(opts, { root = ROOT, forceNodeFallback = false } = {}) {
  const limit = opts.limit ?? 80;
  const rgArgs = buildRgArgs({ ...opts, root });
  let lines;
  let engine = 'rg';

  if (forceNodeFallback) {
    engine = 'node';
    lines = runNodeFallbackSearch(opts, root);
  } else {
    const r = spawnSync('rg', rgArgs, {
      cwd: root,
      encoding: 'utf8',
      stdin: 'ignore',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (r.error) {
      if (r.error.code === 'ENOENT') {
        engine = 'node';
        lines = runNodeFallbackSearch(opts, root);
      } else {
        throw r.error;
      }
    } else {
      // rg exits 1 when no matches are found, 2 on error.
      if (r.status === 2) {
        throw new Error(r.stderr.trim() || 'rg failed with exit code 2');
      }
      lines = r.stdout ? r.stdout.split('\n').filter(Boolean) : [];
    }
  }

  const truncated = limit > 0 && lines.length > limit;
  const shown = truncated ? lines.slice(0, limit) : lines;
  return {
    engine,
    rgArgs,
    totalMatches: lines.length,
    shown,
    truncated,
    omitted: truncated ? lines.length - limit : 0,
  };
}

function parseArgs(argv) {
  const opts = {
    scope: 'code',
    includeExcluded: false,
    claims: false,
    filesOnly: false,
    fixedStrings: false,
    ignoreCase: false,
    limit: 80,
    pattern: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--scope') opts.scope = next();
    else if (a === '--all') {
      opts.scope = 'all';
      opts.includeExcluded = true;
    } else if (a === '--include-excluded') opts.includeExcluded = true;
    else if (a === '--claims') {
      opts.claims = true;
      opts.pattern = next();
    } else if (a === '--files-only' || a === '-l') opts.filesOnly = true;
    else if (a === '--fixed' || a === '-F') opts.fixedStrings = true;
    else if (a === '--ignore-case' || a === '-i') opts.ignoreCase = true;
    else if (a === '--limit') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0) throw new Error('--limit must be a non-negative integer');
      opts.limit = n;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else if (opts.pattern === null) {
      opts.pattern = a;
    } else {
      throw new Error(`Unexpected extra argument: ${a}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help || !opts.pattern) {
      console.log(
        'Usage: node scripts/agent/search.mjs [--scope code|web|core|packages|docs|tests|all] ' +
          '[--include-excluded] [--claims <term>] [--files-only] [-F] [-i] [--limit N] <pattern>',
      );
      process.exit(opts.help ? 0 : 1);
    }
    const res = runSearch(opts);
    for (const line of res.shown) console.log(line);
    if (res.totalMatches === 0) {
      console.error(
        `No matches (scope=${opts.claims ? 'claims' : opts.scope}, excluded=${opts.includeExcluded ? 'included' : 'skipped via .rgignore'}).`,
      );
    } else if (res.truncated) {
      console.error(
        `... truncated ${res.omitted} additional match(es) (total ${res.totalMatches}). Narrow --scope or pass --limit ${res.totalMatches}.`,
      );
    }
  } catch (e) {
    console.error(`search: ${e.message}`);
    process.exit(1);
  }
}
