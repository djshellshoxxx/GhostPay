#!/usr/bin/env node
// Collects read-only testnet evidence for packages/chain-adapters/config/matrix.json. It never signs or broadcasts.
//
// Usage (after `npm run build:libs`):
//   node scripts/testnet/collect-evidence.mjs collect --out FILE [--chain ID]... [--lag FILE] [--deadline SECONDS]
//   node scripts/testnet/collect-evidence.mjs lag --out FILE --samples N --interval SECONDS [--chain ID]...
//   node scripts/testnet/collect-evidence.mjs apply --evidence FILE --source COMMIT_PERMALINK
//   node scripts/testnet/collect-evidence.mjs readback --manifest deployments/CHAIN_ID.json --out FILE
//
// Public endpoints come from packages/chain-adapters/config/evidence-sources.json. To use other ones for a chain:
//   GHOSTPAY_EVIDENCE_RPC_84532='operator-a=https://...,operator-b=https://...'
// Only host names are ever printed or stored. Behind an HTTP proxy, run Node with NODE_USE_ENV_PROXY=1.
// Exit codes: 0 done (open cells are listed, they are not an error), 1 usage or input error.
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CHAINS, FEEDS, TOKENS, createClient, fetchTransport } from '@ghostpay/chain-adapters';
import { applyCells, canonicalJson, collectChain, loadSamples, loadSources, pacedTransport, readbackDeployment, sampleHeads, summarizeLag } from './evidence.mjs';

const USAGE = 'usage: collect-evidence.mjs collect --out FILE [--chain ID]... [--lag FILE] [--deadline SECONDS] | lag --out FILE --samples N --interval SECONDS [--chain ID]... | apply --evidence FILE --source COMMIT_PERMALINK | readback --manifest CHAIN_ID.json --out FILE';
const ROOT = new URL('../../', import.meta.url);
const CONFIG = new URL('../../packages/chain-adapters/config/', import.meta.url);
const OPTIONS = { collect: ['out', 'chain', 'lag', 'deadline'], lag: ['out', 'chain', 'samples', 'interval'], apply: ['evidence', 'source'], readback: ['manifest', 'out'] };
const GAP_MS = 150;
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const today = () => new Date().toISOString().slice(0, 10);

function parse(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(OPTIONS, command ?? '')) throw new Error(USAGE);
  const options = { chain: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i].replace(/^--/, '');
    const value = rest[i + 1];
    if (!rest[i].startsWith('--') || !OPTIONS[command].includes(name) || value === undefined || value.startsWith('--')) throw new Error(USAGE);
    if (name === 'chain') options.chain.push(value); else options[name] = value;
  }
  return { command, options };
}

function whole(value, name, max) {
  if (value === undefined) throw new Error(USAGE);
  if (!/^[1-9][0-9]{0,6}$/.test(value) || Number(value) > max) throw new Error(`--${name} must be a whole number from 1 to ${max}`);
  return Number(value);
}

/** Rows of the sources file for the requested chains, with any per-chain RPC override applied. */
async function selected(ids) {
  const raw = await json(new URL('evidence-sources.json', CONFIG));
  for (const row of raw.chains) {
    const name = `GHOSTPAY_EVIDENCE_RPC_${row.chainId}`;
    const override = process.env[name];
    if (override === undefined || override === '') continue;
    // An entry without a name must be refused here: its URL, API key included, would otherwise pass for the operator name.
    const entries = override.split(',').map((entry) => /^\s*([^=:/?#]+)=(https:\/\/\S+)\s*$/.exec(entry));
    row.providers = entries.map((entry) => ({ operator: entry?.[1].trim() ?? '', url: entry?.[2] ?? '' }));
    try { loadSources({ ...raw, chains: [row] }, CHAINS.filter((c) => c.chainId === row.chainId)); } catch {
      throw new Error(`${name} must be 'operator=https://...,operator=https://...' with at least two operators on different sites`);
    }
  }
  const rows = loadSources(raw, CHAINS);
  for (const id of ids) if (!rows.some((r) => String(r.chain.chainId) === id)) throw new Error(`${id} is not an enabled testnet`);
  return ids.length === 0 ? rows : rows.filter((r) => ids.includes(String(r.chain.chainId)));
}

async function collect(options) {
  if (options.out === undefined) throw new Error(USAGE);
  const seconds = whole(options.deadline ?? '600', 'deadline', 3600);
  const rows = await selected(options.chain);
  const lag = options.lag === undefined ? undefined : loadSamples(await json(options.lag), rows.map((r) => r.chain.chainId));
  const signal = AbortSignal.timeout(seconds * 1000);
  const transport = pacedTransport(fetchTransport, GAP_MS);
  const chains = await Promise.all(rows.map((row) => {
    const own = (list) => list.filter((entry) => entry.chainId === row.chain.chainId);
    return collectChain({ ...row, signal, transport, tokens: own(TOKENS), feeds: own(FEEDS), lag: lag?.get(row.chain.chainId) });
  }));
  for (const evidence of chains) {
    const open = evidence.cells.filter((c) => c.status !== 'verified');
    console.log(`${evidence.name}: ${evidence.cells.length - open.length} verified, ${open.length} open`);
    for (const cell of open) console.log(`  open ${cell.path}: ${cell.reason}`);
  }
  await writeFile(options.out, canonicalJson({ schemaVersion: 1, retrieved: today(), chains }));
}

async function sample(options) {
  if (options.out === undefined) throw new Error(USAGE);
  const samples = whole(options.samples, 'samples', 10_000);
  const interval = whole(options.interval, 'interval', 3600);
  const rows = await selected(options.chain);
  const startedAt = new Date().toISOString();
  const transport = pacedTransport(fetchTransport, GAP_MS);
  const open = rows.map(({ chain, providers }) => ({ chain, heads: [], providers: providers.map((p) => ({ url: p.url, host: new URL(p.url).hostname, operator: p.operator })) }));
  for (let i = 0; i < samples; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    await Promise.all(open.map(async (c) => {
      // One that could not be opened is tried again in every round.
      await Promise.all(c.providers.map(async (p) => { try { p.client ??= await createClient(c.chain, p.url, { retries: 2, transport }); } catch { /* counted as a failed sample */ } }));
      c.heads.push(...await sampleHeads(c.providers));
    }));
    // Written after every round, so that an interrupted run keeps what it saw.
    await writeFile(options.out, canonicalJson({
      schemaVersion: 1, startedAt, endedAt: new Date().toISOString(), rounds: i + 1, intervalSeconds: interval,
      chains: open.map((c) => ({ chainId: c.chain.chainId, ...summarizeLag(c.heads) })),
    }));
  }
  for (const c of open) if (summarizeLag(c.heads).providers.length < 2) console.error(`warning: ${c.chain.name} has no samples from two providers; its depth will stay open`);
}

async function apply(options) {
  const { evidence, source } = options;
  if (evidence === undefined || source === undefined) throw new Error(USAGE);
  const [, commit, file] = /^https:\/\/github\.com\/djshellshoxxx\/GhostPay\/blob\/([0-9a-f]{40})\/((?:[\w-][\w.-]*\/)*[\w-][\w.-]*)$/.exec(source) ?? [];
  if (commit === undefined) throw new Error('--source must be a commit permalink of the evidence file in this repository');
  // `^{commit}` refuses the hash of a tree, which would otherwise resolve as well.
  const git = (...args) => promisify(execFile)('git', args, { cwd: fileURLToPath(ROOT), encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
    .catch(() => { throw new Error(`commit ${commit} does not hold ${file}; commit the evidence first`); });
  await git('rev-parse', '--verify', '--quiet', `${commit}^{commit}`);
  const committed = await git('cat-file', 'blob', `${commit}:${file}`);
  if (!committed.stdout.equals(await readFile(evidence))) throw new Error('--evidence differs from the committed file that --source names');
  const path = new URL('matrix.json', CONFIG);
  await writeFile(path, `${JSON.stringify(applyCells(await json(path), await json(evidence), source), null, 2)}\n`);
  console.log(`updated ${fileURLToPath(path)}; run node scripts/check-chain-matrix.mjs`);
}

async function readback(options) {
  const { manifest, out } = options;
  const id = /^([1-9][0-9]*)\.json$/.exec(basename(manifest ?? ''))?.[1];
  if (id === undefined || out === undefined) throw new Error(USAGE);
  const [row] = await selected([id]);
  const report = await readbackDeployment({ ...row, text: await readFile(manifest, 'utf8'), transport: pacedTransport(fetchTransport, GAP_MS) });
  await writeFile(out, canonicalJson({ schemaVersion: 1, retrieved: today(), deployment: report }));
  console.log(`READBACK OK for ${row.chain.name} (${id}) through ${report.providers.map((p) => p.host).join(' and ')}; manifest sha256 ${report.manifestSha256}`);
}

try {
  const { command, options } = parse(process.argv.slice(2));
  await { collect, lag: sample, apply, readback }[command](options);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'invalid input');
  process.exitCode = 1;
}
