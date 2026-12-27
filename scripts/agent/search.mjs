#!/usr/bin/env node
// Scoped, context-bounded ripgrep wrapper for GhostPay.
// Respects root .rgignore by default (skipping ~45+ MB of historical dumps, ledgers,
// locales, test vectors, and vendored libraries) with explicit opt-in flags when needed.
//
// Usage:
//   node scripts/agent/search.mjs <pattern>                          # search active code (apps/ packages/ tools/ scripts/)
//   node scripts/agent/search.mjs --scope web <pattern>              # search apps/web/src/
//   node scripts/agent/search.mjs --scope core <pattern>             # search active lean-beta core packages + apps/web/src/
//   node scripts/agent/search.mjs --scope docs <pattern>             # search authoritative docs/ (respects .rgignore)
//   node scripts/agent/search.mjs --scope tests <pattern>            # search test files only
//   node scripts/agent/search.mjs --all <pattern>                    # search ENTIRE repo including .rgignore paths
//   node scripts/agent/search.mjs --include-excluded --scope docs <pattern>
//   node scripts/agent/search.mjs --claims <path-or-term>            # bounded search of docs/ai/ACTIVE_WORK.md
//   node scripts/agent/search.mjs --files-only <pattern>             # list matching file paths only
//   node scripts/agent/search.mjs --limit 40 <pattern>               # cap output lines (default 80)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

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
    args.push('--no-ignore', '--max-count=30', '--', pattern, 'docs/ai/ACTIVE_WORK.md');
    return args;
  }
  if (!Object.hasOwn(SCOPES, scope)) {
    throw new Error(`Unknown scope "${scope}". Valid scopes: ${Object.keys(SCOPES).join(', ')}`);
  }
  if (includeExcluded || scope === 'all') {
    args.push('--no-ignore');
  }
  if (scope === 'tests') {
    args.push('-g', '*.test.*', '-g', '*.spec.*', '-g', '*.t.sol');
  }
  const targets = SCOPES[scope].filter((p) => p === '.' || existsSync(join(root, p)));
  args.push('--', pattern, ...targets);
  return args;
}

export function runSearch(opts, { root = ROOT } = {}) {
  const limit = opts.limit ?? 80;
  const rgArgs = buildRgArgs({ ...opts, root });
  const r = spawnSync('rg', rgArgs, {
    cwd: root,
    encoding: 'utf8',
    stdin: 'ignore',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) {
    if (r.error.code === 'ENOENT') {
      throw new Error('ripgrep (rg) is not installed on PATH');
    }
    throw r.error;
  }
  // rg exits 1 when no matches are found, 2 on error.
  if (r.status === 2) {
    throw new Error(r.stderr.trim() || 'rg failed with exit code 2');
  }
  const lines = r.stdout ? r.stdout.split('\n').filter(Boolean) : [];
  const truncated = limit > 0 && lines.length > limit;
  const shown = truncated ? lines.slice(0, limit) : lines;
  return {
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
