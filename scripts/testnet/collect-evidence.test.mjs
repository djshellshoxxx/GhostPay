import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHAINS } from '@ghostpay/chain-adapters';
import { loadSources } from './evidence.mjs';

const CLI = fileURLToPath(new URL('./collect-evidence.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SOURCES = new URL('../../packages/chain-adapters/config/evidence-sources.json', import.meta.url);
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20_000 });

test('the checked-in sources file is valid and its documented depths are the configured ones', async () => {
  const rows = loadSources(JSON.parse(await readFile(SOURCES, 'utf8')), CHAINS);
  assert.equal(rows.length, CHAINS.filter((c) => c.testnet && c.enabled).length);
  for (const r of rows) assert.equal(r.finality.depth, r.chain.finalityDepth, r.chain.name);
});

test('a file that is not a sampling run is refused before any request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evidence-'));
  try {
    const file = join(dir, 'lag.json');
    const out = join(dir, 'out.json');
    await writeFile(file, JSON.stringify({ schemaVersion: 1, retrieved: '2026-12-24', chains: [] }));
    const r = run('collect', '--chain', '84532', '--lag', file, '--out', out);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /sampling file/);
    await assert.rejects(readFile(out), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('bad arguments stop before any request', () => {
  for (const args of [[], ['broadcast'], ['collect'], ['collect', '--out'], ['collect', '--out', 'x', '--chain', '8453'], ['collect', '--out', 'x', '--chain', '1x'],
    ['collect', '--out', 'x', '--deadline', '0'], ['lag', '--out', 'x', '--samples', '0', '--interval', '1'], ['lag', '--out', 'x', '--samples', '2'],
    ['apply', '--evidence', 'x'], ['apply', '--evidence', 'x', '--source', 'http://x.example/'], ['collect', '--out', 'x', '--key', 'y'],
    ['readback', '--out', 'x'], ['readback', '--manifest', 'deployments/84532.json'], ['readback', '--manifest', 'manifest.json', '--out', 'x'], ['readback', '--manifest', '1.json', '--out', 'x']]) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage|must|not an enabled testnet/, args.join(' '));
  }
});

test('an RPC override with a bad shape is refused without echoing or storing it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evidence-'));
  try {
    const out = join(dir, 'out.json');
    for (const value of [
      'alpha=http://a.invalid/secret-path-key',
      'https://a.invalid/v2/secret-path-key-1,https://b.invalid/v2/secret-path-key-2',
      'https://a.invalid/v2/secret-path-key?x=1,beta=https://b.invalid/',
      'alpha=https://a.invalid/v2/secret-path-key-1,beta=https://a.invalid/v2/secret-path-key-2',
      'alpha=https://a.invalid/secret-path-key,Alpha=https://b.invalid/',
    ]) {
      const r = spawnSync(process.execPath, [CLI, 'collect', '--chain', '84532', '--out', out], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, GHOSTPAY_EVIDENCE_RPC_84532: value } });
      assert.equal(r.status, 1, value);
      assert.match(r.stderr, /GHOSTPAY_EVIDENCE_RPC_84532/);
      assert.ok(!r.stderr.includes('secret-path-key') && !r.stdout.includes('secret-path-key'));
      await assert.rejects(readFile(out), { code: 'ENOENT' });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('apply refuses a source that is not pinned to a commit or does not name the evidence file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evidence-'));
  try {
    const file = join(dir, 'e.json');
    await writeFile(file, JSON.stringify({ schemaVersion: 1, retrieved: '2026-12-24', chains: [] }));
    const base = 'https://github.com/djshellshoxxx/GhostPay/blob';
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    for (const [source, reason] of [
      [`${base}/main/docs/e.json`, /must be a commit permalink/],
      [`https://github.com/o/r/blob/${head}/package.json`, /must be a commit permalink/],
      [`${base}/${head}/docs/../package.json`, /must be a commit permalink/],
      [`${base}/${'0'.repeat(40)}/package.json`, /does not hold/],
      [`${base}/${head}/docs/no-such-file.json`, /does not hold/],
      [`${base}/${head}/package.json`, /differs/],
      [`${base}/${execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT, encoding: 'utf8' }).trim()}/package.json`, /does not hold/],
    ]) {
      const r = run('apply', '--evidence', file, '--source', source);
      assert.equal(r.status, 1, source);
      assert.match(r.stderr, reason, source);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('every matrix cell that cites a checked-in evidence file is a verified cell of that file', async () => {
  const root = new URL('../../', import.meta.url);
  const matrix = JSON.parse(await readFile(new URL('packages/chain-adapters/config/matrix.json', root), 'utf8'));
  const files = new Map();
  const cited = new Set();
  let bound = 0;
  for (const chain of matrix.chains) {
    const cells = [['announcer', chain.announcer], ['registry', chain.registry], ['getLogsMaxRange', chain.getLogsMaxRange],
      ...chain.tokens.flatMap((t) => ['permit', 'blacklist', 'eip3009'].map((k) => [`tokens[${t.symbol}].${k}`, t[k]])),
      ...chain.feeds.map((f) => [`feeds[${f.base}/${f.quote}].acceptance`, f.acceptance])];
    for (const [name, cell] of cells) {
      if (cell.status !== 'verified') continue;
      const path = `chains[${chain.chainId}].${name}`;
      const [, commit, file] = /^https:\/\/github\.com\/djshellshoxxx\/GhostPay\/blob\/([0-9a-f]{40})\/(docs\/chains\/evidence\/[\w.-]+\.json)$/.exec(cell.source) ?? [];
      assert.ok(file, `${path} must cite a checked-in evidence file`);
      cited.add(`${commit}:${file}`);
      if (!files.has(file)) files.set(file, JSON.parse(await readFile(new URL(file, root), 'utf8')));
      const found = files.get(file).chains.find((c) => c.chainId === chain.chainId)?.cells.find((c) => c.path === path);
      assert.equal(found?.status, 'verified', path);
      const value = name.endsWith('acceptance') ? cell.source : found.value;
      assert.deepEqual(cell.value, value, path);
      bound++;
    }
  }
  // A finality cell cites the network's documentation, so the evidence file is found through the other cells.
  for (const chain of matrix.chains.filter((c) => c.enabled && c.finalityDepth.status === 'verified')) {
    const { value, source, retrieved } = chain.finalityDepth;
    const path = `chains[${chain.chainId}].finalityDepth`;
    const found = [...files.values()].flatMap((f) => f.chains).flatMap((c) => c.cells).filter((c) => c.path === path && c.status === 'verified');
    assert.ok(found.some((c) => c.value === value && c.source === source && c.retrieved === retrieved), `${path} is not a verified cell of a checked-in evidence file`);
  }
  assert.ok(bound > 0, 'no cell cites collected evidence');
  for (const object of cited) {
    // A shallow checkout does not hold the cited commit. Where it does, the file must not have changed since.
    const at = spawnSync('git', ['cat-file', 'blob', object], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 });
    if (at.status === 0) assert.ok(at.stdout.equals(await readFile(new URL(object.slice(41), root))), `${object} differs from the checked-in file`);
  }
});
