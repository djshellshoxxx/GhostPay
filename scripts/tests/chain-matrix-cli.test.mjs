import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { CHAINS } from '../../packages/chain-adapters/dist/config/chains.js';
import { TOKENS } from '../../packages/chain-adapters/dist/config/tokens.js';
import { FEEDS } from '../../packages/chain-adapters/dist/quote.js';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../check-chain-matrix.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30_000 });

test('checked-in provenance inventory matches all built runtime chains, tokens and feeds', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /14 chains, 9 tokens, 4 feeds/);
});
test('actual release command fails closed while enabled chains lack runtime/deployment acceptance', () => {
  const result = run('--release');
  assert.equal(result.status, 1, result.stderr);
  for (const field of ['announcer', 'registry', 'deployment', 'permit', 'acceptance']) {
    assert.match(result.stderr, new RegExp(`${field}.*required release cell is not verified`));
  }
  assert.doesNotMatch(result.stdout, /passed/);
});
test('unknown flags cannot turn the release command into an inventory-only success', () => {
  for (const args of [['--release=false'], ['--release', '--unknown'], ['--release', '--pending-json']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage:/);
  }
});

test('qualification lists exactly the cells rejected by the release gate with reasons', () => {
  const pending = run('--pending-json');
  assert.equal(pending.status, 0, pending.stderr);
  const cells = JSON.parse(pending.stdout);
  const release = run('--release');
  assert.equal(release.status, 1);
  assert.deepEqual(cells.map(({ path }) => path + ': required release cell is not verified'),
    release.stderr.trim().replace(/^Chain matrix rejected: /, '').split('\n'));
  assert.ok(cells.length > 0);
  for (const cell of cells) {
    assert.ok(['unverified', 'n/a'].includes(cell.status));
    assert.ok(cell.reason.trim());
  }
});

test('C3 pins nominal testnet block times and checks matrix depths against sampled lag', () => {
  const matrix = JSON.parse(readFileSync(new URL('../../packages/chain-adapters/config/matrix.json', import.meta.url), 'utf8'));
  const lag = JSON.parse(readFileSync(new URL('../../docs/chains/evidence/finality-lag-2026-12-24.json', import.meta.url), 'utf8'));
  const testnets = CHAINS.filter(chain => chain.enabled && chain.testnet);
  assert.deepEqual(testnets.map(c => [c.chainId, c.finalityDepth, c.blockTimeMs]), [
    [11155111, 128, 12000],
    [84532, 10000, 200],
    [11155420, 1200, 2000],
    [421614, 14400, 250],
    [80002, 128, 1000],
    [97, 240, 450],
    [43113, 12, 1400],
  ]);
  assert.deepEqual(lag.chains.map(c => c.chainId), testnets.map(c => c.chainId));
  for (const { chainId, finalityDepth } of testnets) {
    const cell = matrix.chains.find(c => c.chainId === chainId).finalityDepth;
    assert.equal(cell.status, 'verified');
    assert.equal(cell.retrieved, '2026-12-24');
    assert.equal(cell.value, finalityDepth);
    const sample = lag.chains.find(c => c.chainId === chainId);
    assert.ok(new Set(sample.providers.map(p => p.operator)).size >= 2);
    assert.equal(sample.samples, sample.providers.reduce((sum, p) => sum + p.samples, 0));
    assert.equal(sample.maxLag, Math.max(...sample.providers.map(p => p.maxLag)));
    assert.ok(finalityDepth > sample.maxLag, String(chainId));
  }
});

test('operator checklist lists exactly the enabled testnets, default depths, tokens and feeds', () => {
  const guide = readFileSync(new URL('../../docs/operators/chain-enablement-checklist.md', import.meta.url), 'utf8');
  const rows = guide.split('\n').filter(line => /^\| [^|]+ \| \d+ \|/.test(line));
  const enabled = CHAINS.filter(chain => chain.enabled);
  assert.ok(enabled.every(chain => chain.testnet && chain.getLogsMaxRange === 1000));
  assert.deepEqual(rows, enabled.map(({ chainId, name, nativeSymbol, finalityDepth }) => {
    const tokens = TOKENS.filter(t => t.chainId === chainId).map(t => t.symbol).join(', ') || '—';
    const feeds = FEEDS.filter(f => f.chainId === chainId).map(f => `${f.base}/${f.quote}`).join(', ') || '—';
    return `| ${name} | ${chainId} | ${nativeSymbol} | ${finalityDepth} | ${tokens} | ${feeds} |`;
  }));
});
