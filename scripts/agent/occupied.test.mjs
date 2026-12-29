import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./occupied.mjs', import.meta.url));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const baseEnv = {
  ...cleanEnv,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
const NEWLINE_NAME = 'odd/new\nline.txt';
const ODD_NAMES = ['odd/with space.txt', 'odd/qu"ote.txt', NEWLINE_NAME, 'odd/ünï-日本.txt', 'odd/-dash.txt'];

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'occupied-'));
  dirs.push(dir);
  return dir;
}
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function makeRepo() {
  const root = tempDir();
  const git = (args, env = {}) =>
    execFileSync('git', args, { cwd: root, env: { ...baseEnv, ...env }, encoding: 'utf8' }).trim();
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = (message, daysAgo = 0) => {
    const date = `${Math.floor(Date.now() / 1000) - daysAgo * 86400} +0000`;
    git(['add', '-A']);
    git(['commit', '-q', '--allow-empty', '-m', message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  };
  // Commits `edit` on top of `from` and publishes it only as a remote-tracking ref.
  const branch = (name, edit, { daysAgo = 0, from = 'main' } = {}) => {
    git(['checkout', '-q', '--detach', from]);
    edit();
    commit(name, daysAgo);
    git(['update-ref', `refs/remotes/origin/${name}`, 'HEAD']);
    git(['checkout', '-q', 'main']);
  };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { cwd: root, env: baseEnv, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  git(['init', '-q', '-b', 'main']);
  return { root, git, write, commit, branch, run };
}

const holders = (result) =>
  Object.fromEntries(JSON.parse(result.stdout).holders.map((h) => [h.branch, h.paths]));

describe('occupied.mjs', () => {
  let repo;
  before(() => {
    repo = makeRepo();
    const { root, git, write, commit, branch } = repo;
    for (const f of ['src/held.ts', 'src/landed.ts', 'src/gone.ts', 'src/gone-landed.ts', 'src/mode.sh'])
      write(f, `${f}\n`);
    write('old/moved.ts', 'moved\n');
    write('packages/a/index.ts', 'a\n');
    write('packages/ab/index.ts', 'ab\n');
    commit('initial', 40);

    branch('held', () => write('src/held.ts', 'changed\n'));
    branch('landed', () => {
      write('src/landed.ts', 'same on both\n');
      rmSync(join(root, 'src/gone-landed.ts'));
    });
    branch('deletes', () => rmSync(join(root, 'src/gone.ts')));
    branch('mode', () => chmodSync(join(root, 'src/mode.sh'), 0o755));
    branch('renames', () => {
      mkdirSync(join(root, 'new'), { recursive: true });
      renameSync(join(root, 'old/moved.ts'), join(root, 'new/moved.ts'));
    });
    branch('sibling', () => write('packages/ab/index.ts', 'changed\n'));
    branch('odd', () => ODD_NAMES.forEach((n) => write(n, `${n.length}\n`)));
    branch('stale', () => write('src/stale.ts', 'stale\n'), { daysAgo: 30 });
    for (const name of ['evidence/run1', 'automation/ghostpay-work-claims', 'automation/ghostpay-integration-lock'])
      branch(name, () => write('src/excluded.ts', `${name}\n`));

    git(['checkout', '-q', '--orphan', 'tmp-orphan']);
    commit('orphan');
    git(['update-ref', 'refs/remotes/origin/orphan', 'HEAD']);
    git(['checkout', '-q', 'main']);
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);

    // main lands the same content as the "landed" branch.
    write('src/landed.ts', 'same on both\n');
    rmSync(join(root, 'src/gone-landed.ts'));
    commit('landed on main');
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  });

  it('exits 3 and names the holder of a held path', () => {
    const r = repo.run('src/held.ts');
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /origin\/held/);
    assert.match(r.stdout, /src\/held\.ts/);
    assert.doesNotMatch(r.stdout, /origin\/deletes/);
  });

  it('exits 0 for changes that already landed with an equal blob or deletion', () => {
    const r = repo.run('src/landed.ts', 'src/gone-landed.ts');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /not held by the \d+ scanned refs/);
  });

  it('counts deletions, mode changes and both sides of a rename', () => {
    assert.deepEqual(holders(repo.run('--json', 'src/gone.ts')), { 'origin/deletes': ['src/gone.ts'] });
    assert.deepEqual(holders(repo.run('--json', 'src/mode.sh')), { 'origin/mode': ['src/mode.sh'] });
    assert.deepEqual(holders(repo.run('--json', 'old')), { 'origin/renames': ['old/moved.ts'] });
    assert.deepEqual(holders(repo.run('--json', 'new/')), { 'origin/renames': ['new/moved.ts'] });
  });

  it('matches whole path components only', () => {
    assert.equal(repo.run('packages/a').status, 0);
    assert.equal(repo.run('./packages/ab/').status, 3);
  });

  it('accepts repeated slashes and a trailing /**', () => {
    for (const path of ['packages//ab', './/packages/ab//', 'packages/ab/**', 'packages/ab//**']) {
      const r = repo.run('--json', path);
      assert.equal(r.status, 3, `${path}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout).queried, ['packages/ab'], path);
    }
  });

  it('rejects other globs instead of reporting them as not held', () => {
    for (const path of ['packages/*', 'packages/ab/*.ts', 'packages/**/index.ts', '**', '/**']) {
      const r = repo.run(path);
      assert.equal(r.status, 2, `${path}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /^occupied: /m);
    }
  });

  it('handles spaces, quotes, newlines, non-ASCII and leading dashes', () => {
    for (const name of ODD_NAMES) {
      assert.deepEqual(holders(repo.run('--json', '--', name)), { 'origin/odd': [name] }, JSON.stringify(name));
    }
    const text = repo.run('odd');
    assert.equal(text.status, 3);
    assert.ok(text.stdout.includes(JSON.stringify(NEWLINE_NAME)), text.stdout);
  });

  it('prints the full table and exits 0 without paths', () => {
    const r = repo.run();
    assert.equal(r.status, 0, r.stderr);
    for (const name of ['held', 'deletes', 'renames', 'sibling', 'odd']) assert.ok(r.stdout.includes(`origin/${name}`));
    for (const name of ['landed', 'stale', 'evidence/', 'automation/', 'origin/main', 'origin/HEAD'])
      assert.ok(!r.stdout.includes(name), name);
  });

  it('lists an orphan branch as not comparable; only naming it changes the exit code', () => {
    const r = repo.run('src/held.ts');
    assert.equal(r.status, 3);
    assert.match(r.stderr, /not comparable.*origin\/orphan/);
    const named = repo.run('--branches', 'orphan', 'src/held.ts');
    assert.equal(named.status, 2);
    assert.match(named.stdout, /origin\/held/);
  });

  it('excludes claim and evidence refs by default, names them, and can include them', () => {
    const r = repo.run('src/excluded.ts');
    assert.equal(r.status, 0, r.stderr);
    for (const name of ['evidence/run1', 'automation/ghostpay-work-claims', 'automation/ghostpay-integration-lock'])
      assert.match(r.stderr, new RegExp(`excluded.*origin/${name}`));
    assert.equal(Object.keys(holders(repo.run('--json', '--all-branches', 'src/excluded.ts'))).length, 3);
    assert.deepEqual(Object.keys(holders(repo.run('--json', '--branches', 'evidence/run1', 'src/excluded.ts'))), [
      'origin/evidence/run1',
    ]);
    assert.equal(repo.run('--exclude', 'he*', 'src/held.ts').status, 0);
  });

  it('suggests --all-branches only for refs left out by default', () => {
    const r = repo.run('--exclude', 'he*', 'src/held.ts');
    assert.match(r.stderr, /^excluded by --exclude: origin\/held$/m);
    assert.match(r.stderr, /^excluded by default \(use --all-branches to scan\): .*origin\/evidence\/run1/m);
    assert.doesNotMatch(r.stderr, /use --all-branches.*origin\/held/);
    const all = repo.run('--all-branches', '--exclude', '*', 'src/held.ts');
    assert.doesNotMatch(all.stderr, /use --all-branches/);
    // A ref that both lists match would stay excluded with --all-branches.
    assert.doesNotMatch(repo.run('--exclude', 'evidence/*', 'src/held.ts').stderr, /use --all-branches.*evidence/);
  });

  it('adds named branches to the date window', () => {
    assert.equal(repo.run('src/stale.ts').status, 0);
    assert.equal(repo.run('--since-days', '60', 'src/stale.ts').status, 3);
    const both = ['src/stale.ts', 'src/held.ts'];
    for (const value of ['stale', 'origin/stale', 'refs/remotes/origin/stale']) {
      assert.deepEqual(Object.keys(holders(repo.run('--json', '--branches', value, ...both))).sort(), [
        'origin/held',
        'origin/stale',
      ]);
    }
    const file = join(tempDir(), 'branches.txt');
    writeFileSync(file, '# wanted\n\nstale\r\n');
    assert.equal(repo.run('--branches-file', file, 'src/stale.ts').status, 3);
  });

  it('treats "#" as a comment only in a branches file', () => {
    const r = repo.run('--branches', '#77', 'src/held.ts');
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /No remote branch "#77"/);
  });

  it('counts refs that were not checked in the "not held" line', () => {
    const r = repo.run('src/landed.ts');
    assert.match(r.stderr, /not held by the \d+ scanned refs \(1 not comparable and not checked;/);
  });

  it('has a stable JSON shape', () => {
    const out = JSON.parse(repo.run('--json', 'src/held.ts').stdout);
    assert.deepEqual(Object.keys(out), [
      'base',
      'sinceDays',
      'shallow',
      'queried',
      'scanned',
      'holders',
      'notComparable',
      'excluded',
    ]);
    assert.deepEqual(out.base, { ref: 'origin/main', sha: repo.git(['rev-parse', 'origin/main']) });
    assert.equal(out.sinceDays, 14);
    assert.equal(out.shallow, false);
    assert.deepEqual(out.queried, ['src/held.ts']);
    assert.ok(out.scanned >= 5);
    assert.deepEqual(Object.keys(out.holders[0]), ['branch', 'sha', 'date', 'paths']);
    assert.deepEqual(out.notComparable, ['origin/orphan']);
    assert.equal(out.excluded.length, 3);
  });

  it('exits 2 on usage and Git errors', () => {
    for (const args of [
      ['--nope'],
      ['--base'],
      ['--base', 'no-such-ref'],
      ['--base', '--output=x'],
      ['--since-days', 'x'],
      ['--branches', 'no-such-branch'],
      ['--branches-file', '/no/such/file'],
      ['/abs/path'],
      ['../outside'],
    ]) {
      const r = repo.run(...args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /^occupied: /m);
    }
    const outside = spawnSync(process.execPath, [script], { cwd: tempDir(), env: baseEnv, encoding: 'utf8' });
    assert.equal(outside.status, 2);
  });

  it('states the limits of "not held" in the help text', () => {
    const r = repo.run('--help');
    assert.equal(r.status, 0);
    assert.match(r.stdout, /"not held" covers only the scanned refs/);
    assert.match(r.stdout, /unpushed work/);
    assert.match(r.stdout, /--all-branches +also scan the branches excluded by default: .*evidence\/\*/);
  });

  it('changes no ref, index or worktree file', () => {
    const state = () => [
      repo.git(['for-each-ref']),
      repo.git(['status', '--porcelain']),
      readFileSync(join(repo.root, '.git/HEAD'), 'utf8'),
      readFileSync(join(repo.root, '.git/index')).toString('base64'),
    ];
    const before = state();
    repo.run('--all-branches', 'src');
    assert.deepEqual(state(), before);
  });

  it('warns what a shallow repository can get wrong', () => {
    const clone = tempDir();
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone], { env: baseEnv });
    const r = spawnSync(process.execPath, [script], { cwd: clone, env: baseEnv, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /shallow.*over-report.*not comparable.*not checked/);
  });
});
