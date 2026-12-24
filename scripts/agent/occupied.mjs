#!/usr/bin/env node
// Which live remote branches hold these paths? Reads local Git objects only: no fetch, no network, no ref or
// worktree change. A branch holds a path when it changed it since its merge base with the base ref and its tip
// still differs from the base tip there, so changes that already landed do not count.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const DEFAULT_EXCLUDES = ['automation/ghostpay-integration-lock', 'automation/ghostpay-work-claims', 'evidence/*'];
const USAGE = `Usage: node scripts/agent/occupied.mjs [options] [--] [path or directory prefix ...]

Which live remote branches hold these paths, from local Git objects only (no fetch).
Paths are relative to the repository root; a trailing "/**" is ignored and no other "*" is accepted.
Without paths the full table is printed.

  --base REF             compare with this ref (default origin/main)
  --since-days N         scan branches whose tip is at most N days old (default 14)
  --branches a,b         also scan these branches, whatever their age or exclusion
  --branches-file FILE   same, one branch per line ("#" starts a comment line)
  --exclude GLOB         skip matching branches (repeatable; "*" also matches "/")
  --all-branches         also scan the branches excluded by default: ${DEFAULT_EXCLUDES.join(', ')}
  --json                 machine-readable output

Exit status with paths: 0 none held, 3 at least one held. Without paths: 0.
2 on a usage or Git error, or when a named branch is not comparable with the base.
"not held" covers only the scanned refs, as last fetched. It says nothing about unpushed work.`;

function parseArgs(argv) {
  const opts = { base: 'origin/main', sinceDays: 14, branches: [], excludes: [], all: false, json: false, paths: [] };
  const names = (list) => list.map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--') {
      opts.paths.push(...argv.slice(i + 1));
      break;
    } else if (a === '--base') opts.base = next();
    else if (a === '--since-days') {
      const v = next();
      if (!/^\d+$/.test(v)) throw new Error('--since-days needs a whole number');
      opts.sinceDays = Number(v);
    } else if (a === '--branches') opts.branches.push(...names(next().split(',')));
    else if (a === '--branches-file') {
      const listed = names(readFileSync(next(), 'utf8').split('\n'));
      opts.branches.push(...listed.filter((s) => !s.startsWith('#')));
    }
    else if (a === '--exclude') opts.excludes.push(next());
    else if (a === '--all-branches') opts.all = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) throw new Error(`Unknown argument: ${a}`);
    else opts.paths.push(a);
  }
  opts.paths = opts.paths.map((p) => {
    // docs/ai/ACTIVE_WORK.md writes owned directories as "dir/**".
    const path = p
      .replace(/\/{2,}/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/(\/\*\*)*\/?$/, '');
    // Such a path would match nothing and read as "not held".
    if (!path || path.startsWith('/') || /\*|(^|\/)\.\.?(\/|$)/.test(path))
      throw new Error(`Not a repository-relative path: ${JSON.stringify(p)}`);
    return path;
  });
  return opts;
}

// latin1 keeps every byte of a path distinct, whatever its encoding.
function git(args, allowed = [0]) {
  const r = spawnSync('git', ['--no-replace-objects', ...args], {
    encoding: 'latin1',
    maxBuffer: 256 * 1024 * 1024,
    // An empty protocol list stops a partial clone from fetching missing objects.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  });
  if (r.error) throw new Error(`git ${args[0]}: ${r.error.message}`);
  if (!allowed.includes(r.status)) throw new Error(`git ${args[0]} failed: ${fromBytes(r.stderr).trim()}`);
  return r.stdout;
}

const fromBytes = (s) => Buffer.from(s, 'latin1').toString('utf8');
const toBytes = (s) => Buffer.from(s, 'utf8').toString('latin1');
const lines = (s) => s.split('\n').filter(Boolean);

function globRegExp(glob) {
  const source = glob.replace(/[.+^${}()|[\]\\*?]/g, (c) => (c === '*' ? '.*' : c === '?' ? '.' : `\\${c}`));
  return new RegExp(`^${source}$`);
}

function remoteRefs(baseSha) {
  const format = '%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)';
  const rows = (extra) =>
    lines(git(['for-each-ref', `--format=${format}`, ...extra, 'refs/remotes'])).flatMap((line) => {
      const [refname, sha, date, symref] = fromBytes(line).split('\0');
      if (symref) return [];
      const name = refname.slice('refs/remotes/'.length);
      return [{ refname, name, branch: name.slice(name.indexOf('/') + 1), sha, date: Number(date) }];
    });
  return { all: rows([]), unmerged: new Set(rows([`--no-merged=${baseSha}`]).map((r) => r.refname)) };
}

function selectRefs(opts, baseSha) {
  const { all, unmerged } = remoteRefs(baseSha);
  const named = new Set();
  for (const wanted of opts.branches) {
    const found = all.filter((r) => [r.refname, r.name, r.branch].includes(wanted));
    if (!found.length) throw new Error(`No remote branch ${JSON.stringify(wanted)}`);
    found.forEach((r) => named.add(r.refname));
  }
  const byUser = opts.excludes.map(globRegExp);
  const cutoff = Date.now() / 1000 - opts.sinceDays * 86400;
  const byDefault = opts.all ? [] : DEFAULT_EXCLUDES.map(globRegExp);
  const selected = [];
  const excluded = [];
  const defaultOnly = new Set();
  for (const ref of all) {
    if (!unmerged.has(ref.refname)) continue;
    if (!named.has(ref.refname)) {
      if (ref.date < cutoff) continue;
      const matched = (res) => res.some((re) => re.test(ref.branch) || re.test(ref.name));
      const user = matched(byUser);
      if (user || matched(byDefault)) {
        excluded.push(ref.name);
        if (!user) defaultOnly.add(ref.name);
        continue;
      }
    }
    selected.push({ ...ref, named: named.has(ref.refname) });
  }
  return { selected, excluded, defaultOnly };
}

function baseTree(sha) {
  const entries = new Map();
  for (const row of git(['ls-tree', '-r', '-z', '--full-tree', sha]).split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, , oid] = row.slice(0, tab).split(' ');
    entries.set(row.slice(tab + 1), `${mode} ${oid}`);
  }
  return entries;
}

/** Paths the branch changed since the merge base that still differ from the base tip; null without a merge base. */
function heldPaths(baseSha, tree, tip) {
  const mergeBases = lines(git(['merge-base', '--all', baseSha, tip], [0, 1]));
  if (!mergeBases.length) return null;
  const held = new Set();
  // Criss-cross history has several merge bases; their union errs towards "held".
  for (const mergeBase of mergeBases) {
    const fields = git(['diff-tree', '-r', '-z', '--no-renames', '--ignore-submodules=none', mergeBase, tip]).split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [, mode, , oid, status] = fields[i].split(' ');
      const path = fields[i + 1];
      const landed = status === 'D' ? !tree.has(path) : tree.get(path) === `${mode} ${oid}`;
      if (!landed) held.add(path);
    }
  }
  return [...held].sort();
}

// Quote names that would break or disguise a line of output.
const shown = (s) => (/[\u0000-\u001f\u007f"\\]/.test(s) ? JSON.stringify(s) : s);

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const baseSha = git(['rev-parse', '--verify', '--end-of-options', `${opts.base}^{commit}`]).trim();
  const shallow = git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
  const { selected, excluded, defaultOnly } = selectRefs(opts, baseSha);
  const tree = baseTree(baseSha);
  const wanted = opts.paths.map(toBytes);
  const matches = (path) => !wanted.length || wanted.some((w) => path === w || path.startsWith(`${w}/`));

  const holders = [];
  const notComparable = [];
  let namedNotComparable = false;
  for (const ref of selected) {
    const held = heldPaths(baseSha, tree, ref.sha);
    if (held === null) {
      notComparable.push(ref.name);
      namedNotComparable ||= ref.named;
      continue;
    }
    const paths = held.filter(matches).map(fromBytes);
    if (paths.length)
      holders.push({ branch: ref.name, sha: ref.sha, date: new Date(ref.date * 1000).toISOString(), paths });
  }
  const scanned = selected.length - notComparable.length;

  if (shallow)
    console.error('warning: shallow repository, results may over-report and refs may be not comparable (not checked)');
  const report = (label, names) => names.length && console.error(`${label}: ${names.join(' ')}`);
  report('excluded by default (use --all-branches to scan)', excluded.filter((n) => defaultOnly.has(n)));
  report('excluded by --exclude', excluded.filter((n) => !defaultOnly.has(n)));
  if (notComparable.length) console.error(`not comparable with ${opts.base}: ${notComparable.join(' ')}`);
  if (opts.json) {
    const out = {
      base: { ref: opts.base, sha: baseSha },
      sinceDays: opts.sinceDays,
      shallow,
      queried: opts.paths,
      scanned,
      holders,
      notComparable,
      excluded,
    };
    console.log(JSON.stringify(out, null, 2));
  } else {
    for (const h of holders) {
      console.log(`${h.branch}  ${h.sha.slice(0, 9)}  ${h.date.slice(0, 10)}  ${h.paths.length} path(s)`);
      for (const p of h.paths) console.log(`  ${shown(p)}`);
    }
    const unchecked = notComparable.length ? `${notComparable.length} not comparable and not checked; ` : '';
    const none = `not held by the ${scanned} scanned refs`;
    if (!holders.length) console.error(`${none} (${unchecked}unpushed work is not visible)`);
  }
  if (namedNotComparable) return 2;
  return wanted.length && holders.length ? 3 : 0;
}

try {
  // Not process.exit(): it can cut off piped output.
  process.exitCode = main();
} catch (e) {
  console.error(`occupied: ${e.message}`);
  process.exitCode = 2;
}
