#!/usr/bin/env node
// Read-only provenance check for the 0xbow Privacy Pools V1 deployment on Ethereum Sepolia.
// Uses eth_chainId, eth_getBlockByNumber, eth_getCode, eth_getStorageAt and eth_call. It never signs or sends.
//
// Usage (from the repository root, after `npm ci`):
//   node scripts/privacy-pools/verify-sepolia-deployment.mjs [--artifacts <dir>] [--forge-out <dir>] [--out <file>]
//     --artifacts  directory with the six circuit files (stage-artifacts.mjs writes <outDir>/pp-artifacts):
//                  checks their SHA-256 and that both verification keys are embedded in the deployed verifiers
//     --forge-out  forge `out` directory built from the pinned upstream commit: byte-for-byte comparison
//     --out        write the JSON evidence here instead of stdout
//   env PP_SEPOLIA_RPC_A, PP_SEPOLIA_RPC_B   two RPCs on different hosts (defaults are public nodes)
//
// Exit codes: 0 all checks passed on both nodes; 1 a mismatch; 2 could not verify (usage or RPC failure).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createPublicClient, http } from 'viem';

import { readArtifactPins } from './manifest-pins.mjs';
import { checkNode } from './node-checks.mjs';
import { PINS } from './sepolia-pins.mjs';
import { isMain } from '../lib/is-main.mjs';

export const verifyUsage =
  'usage: verify-sepolia-deployment.mjs [--artifacts <dir>] [--forge-out <dir>] [--out <file>] ' +
  '(env PP_SEPOLIA_RPC_A, PP_SEPOLIA_RPC_B on different hosts)';

const DEFAULT_RPCS = ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org'];

/** An RPC URL can carry an API key in its path or query, so only host names are ever printed or recorded. */
const redact = (text) =>
  String(text).replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi, (url) => {
    try {
      return new URL(url).hostname;
    } catch {
      return '<url>';
    }
  });

function options(argv, env) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: { artifacts: { type: 'string' }, 'forge-out': { type: 'string' }, out: { type: 'string' } },
  });
  const urls = [env.PP_SEPOLIA_RPC_A || DEFAULT_RPCS[0], env.PP_SEPOLIA_RPC_B || DEFAULT_RPCS[1]];
  const hosts = urls.map((url) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('an RPC setting is not a URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      throw new Error('an RPC setting is not an http(s) URL');
    const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
    if (host.endsWith('.onion'))
      throw new Error('an RPC setting must not use a .onion host');
    return host;
  });
  if (hosts[0] === hosts[1]) throw new Error('the two RPCs must be on different hosts');
  return { ...values, urls, hosts };
}

/** Digest checks and the parsed verification keys for the files in `dir`. */
function readArtifacts(dir, artifactPins, report) {
  const digests = {};
  const vkeys = {};
  for (const [name, expected] of Object.entries(artifactPins)) {
    const path = join(dir, name);
    const bytes = existsSync(path) ? readFileSync(path) : undefined;
    if (bytes) digests[name] = createHash('sha256').update(bytes).digest('hex');
    report(`artifact sha256 ${name}`, digests[name] === expected, digests[name] ?? 'missing');
    // Parsed even on a digest mismatch, so the evidence also says whether the key fits the deployed verifier.
    if (bytes && name.endsWith('.vkey'))
      vkeys[name.slice(0, -'.vkey'.length)] = JSON.parse(bytes.toString('utf8'));
  }
  return { digests, vkeys: vkeys.withdraw && vkeys.commitment ? vkeys : undefined };
}

async function verify({ urls, hosts, artifacts, forgeOut, pins, artifactPins, retryCount }) {
  const checks = [];
  const reporter = (rpc) => (name, ok, observed) => checks.push({ rpc, name, ok: ok === true, observed });
  const clients = urls.map((url) =>
    createPublicClient({
      transport: http(url, { retryCount, retryDelay: 1500, timeout: 60_000, fetchOptions: { redirect: 'error' } }),
      ccipRead: false,
    }),
  );

  const files = artifacts
    ? readArtifacts(artifacts, artifactPins ?? readArtifactPins(), reporter('local'))
    : undefined;
  const { number } = await clients[0].getBlock({ blockTag: 'finalized' });
  const blocks = await Promise.all(clients.map((client) => client.getBlock({ blockNumber: number })));
  reporter('both')(
    'RPCs agree on finalized block hash',
    blocks[0].hash === blocks[1].hash,
    blocks.map((b) => b.hash),
  );
  for (const [index, client] of clients.entries()) {
    await checkNode({
      client,
      pins,
      blockNumber: number,
      report: reporter(hosts[index]),
      vkeys: files?.vkeys,
      forgeOut,
    });
  }
  return {
    schema: 'ghostpay/privacy-pools-v1/sepolia-provenance/1',
    generatedAt: new Date().toISOString(),
    chainId: pins.chainId,
    upstream: pins.upstream,
    block: { number: String(number), hash: blocks[0].hash },
    rpcHosts: hosts,
    inputs: { artifacts: Boolean(files), forgeOut: Boolean(forgeOut) },
    ...(files ? { artifactSha256: files.digests } : {}),
    summary: { checks: checks.length, failed: checks.filter((check) => !check.ok).length },
    checks,
  };
}

/** Returns the exit code. `pins`, `artifactPins` and `retryCount` are injectable for offline runs. */
export async function main(
  argv,
  { env = process.env, pins = PINS, artifactPins, retryCount = 6, log = console.error } = {},
) {
  let chosen;
  try {
    chosen = options(argv, env);
  } catch (error) {
    log(`${redact(error.message)}\n${verifyUsage}`);
    return 2;
  }
  try {
    const { artifacts, out, urls, hosts } = chosen;
    const evidence = await verify({
      urls,
      hosts,
      artifacts,
      forgeOut: chosen['forge-out'],
      pins,
      artifactPins,
      retryCount,
    });
    const json = `${JSON.stringify(evidence, null, 1)}\n`;
    if (out) writeFileSync(out, json);
    else process.stdout.write(json);
    const failed = evidence.checks.filter((check) => !check.ok);
    for (const check of failed)
      log(`MISMATCH ${check.rpc}: ${check.name}: ${JSON.stringify(check.observed)}`);
    log(`${evidence.summary.checks} checks at block ${evidence.block.number}, ${failed.length} failed`);
    return failed.length === 0 ? 0 : 1;
  } catch (error) {
    log(`could not verify: ${redact(error.shortMessage ?? error.message)}`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
