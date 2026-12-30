#!/usr/bin/env node
// End-to-end run of GhostPay's Privacy Pools V1 adapter against the deployed Sepolia contracts and the real circuit
// files, on a local anvil fork. No transaction leaves the machine; the ASP and relayers are local stand-ins.
//
// Usage (repository root, after `npm ci && npm run build:libs`):
//   node scripts/privacy-pools/stage-artifacts.mjs <dir> [--from <upstream checkout>]
//   node scripts/privacy-pools/sepolia-fork-e2e.mjs --artifacts <dir>/pp-artifacts
//     --anvil <bin>      default $ANVIL_BIN, else `anvil` on PATH
//     --fork-url <url>   default $PP_FORK_URL, else a public Sepolia node that serves state of past blocks
//     --fork-block <n>   default the pinned block below
//     --out <file>       JSON evidence
//   Behind a proxy, set NODE_USE_ENV_PROXY=1.
//
// Exit codes: 0 every scenario passed; 1 a scenario failed; 2 the run could not be set up.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { startFork } from './fork-e2e/anvil.mjs';
import { createContext } from './fork-e2e/context.mjs';
import { createRecorder, toJson } from './fork-e2e/recorder.mjs';
import { beforeApproval, publishApproval } from './fork-e2e/scenarios/approval.mjs';
import { deposits, interruptedDeposit } from './fork-e2e/scenarios/deposits.mjs';
import { interruptedExit, relayedExits, relayerGasRefusal } from './fork-e2e/scenarios/exits.mjs';
import { outsideWorld, upgradeGuard } from './fork-e2e/scenarios/guards.mjs';
import { backupGate, preflight } from './fork-e2e/scenarios/preflight.mjs';
import { interruptedRagequit, ragequits } from './fork-e2e/scenarios/ragequit.mjs';
import { backupRestoreExit, logFreeRecovery } from './fork-e2e/scenarios/recovery.mjs';
import { PINS } from './sepolia-pins.mjs';

const USAGE =
  'usage: sepolia-fork-e2e.mjs --artifacts <dir> [--anvil <bin>] [--fork-url <url>] [--fork-block <n>] [--out <file>]';
/** A finalized Sepolia block of 2026-12-30. */
const DEFAULT_FORK_BLOCK = 12441510;
const DEFAULT_FORK_URL = 'https://sepolia.drpc.org';

// Each builds on the state the earlier ones leave behind.
const SCENARIOS = [
  preflight,
  backupGate,
  deposits,
  interruptedDeposit,
  beforeApproval,
  publishApproval,
  relayedExits,
  interruptedExit,
  relayerGasRefusal,
  ragequits,
  interruptedRagequit,
  backupRestoreExit,
  logFreeRecovery,
  upgradeGuard,
  outsideWorld,
];

function options(argv, env) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      artifacts: { type: 'string' },
      anvil: { type: 'string' },
      'fork-url': { type: 'string' },
      'fork-block': { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (!values.artifacts) throw new Error('--artifacts is required');
  const forkBlock = BigInt(values['fork-block'] ?? DEFAULT_FORK_BLOCK);
  const forkUrl = values['fork-url'] ?? env.PP_FORK_URL ?? DEFAULT_FORK_URL;
  return {
    artifactsDir: resolve(values.artifacts),
    anvil: values.anvil ?? env.ANVIL_BIN ?? 'anvil',
    forkUrl,
    forkBlock,
    out: values.out,
  };
}

/**
 * Upstream's relayer (privacy-pools-core 6f82c0b, packages/relayer/src/providers/sdk.provider.ts) refuses a relay whose
 * gas estimate plus 20% exceeds 1,200,000. Recorded so a change in gas pricing that would block relayed exits is seen.
 */
const UPSTREAM_RELAY_GAS = { bufferPercent: 120n, maximum: 1_200_000n };

function relayGas(relayed) {
  const limits = relayed.map((r) => (r.estimate * UPSTREAM_RELAY_GAS.bufferPercent) / 100n);
  return {
    upstreamMaximum: UPSTREAM_RELAY_GAS.maximum,
    estimates: relayed.map((r) => r.estimate),
    bufferedLimits: limits,
    withinUpstreamMaximum: limits.every((limit) => limit <= UPSTREAM_RELAY_GAS.maximum),
  };
}

/** An RPC URL can carry an API key, so only its host is printed or recorded. */
const redact = (text) => String(text).replace(/https?:\/\/[^\s"'<>)\]]+/g, (url) => new URL(url).hostname);

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

async function evidence(chosen, fork, context, recorder, passed) {
  const block = await context.chain.pub.getBlock({ blockNumber: chosen.forkBlock });
  const node = await context.chain.pub.request({ method: 'anvil_nodeInfo' });
  return {
    schema: 'ghostpay/privacy-pools-v1/sepolia-fork-e2e/1',
    generatedAt: new Date().toISOString(),
    passed,
    code: {
      commit: git(['rev-parse', 'HEAD']),
      dirty: git(['status', '--porcelain', '--', 'packages', 'scripts/privacy-pools']) !== '',
    },
    fork: {
      chainId: PINS.chainId,
      block: chosen.forkBlock,
      blockHash: block.hash,
      rpcHost: new URL(chosen.forkUrl).hostname,
      anvil: fork.version,
      hardfork: node.hardFork,
      node: process.version,
    },
    artifactSha256: context.artifacts,
    aspSnapshot: context.aspSnapshot,
    summary: {
      steps: recorder.steps.length,
      failed: recorder.steps.filter((s) => !s.ok).length,
      transactions: recorder.transactions.length,
    },
    relayGas: relayGas(context.relayed),
    steps: recorder.steps,
    proofs: recorder.proofs,
    transactions: recorder.transactions,
  };
}

export async function main(argv, { env = process.env, log = console.error } = {}) {
  let chosen;
  let fork;
  let context;
  const recorder = createRecorder(log);
  try {
    chosen = options(argv, env);
    fork = await startFork({ bin: chosen.anvil, forkUrl: chosen.forkUrl, forkBlock: chosen.forkBlock });
    context = await createContext({
      url: fork.url,
      forkBlock: chosen.forkBlock,
      artifactsDir: chosen.artifactsDir,
      recorder,
    });
  } catch (error) {
    log(`${redact(error.message)}\n${USAGE}`);
    fork?.stop();
    return 2;
  }
  let passed = true;
  try {
    for (const scenario of SCENARIOS) await scenario(context);
  } catch (error) {
    passed = false;
    log(redact(error.stack ?? error.message));
  }
  try {
    const report = await evidence(chosen, fork, context, recorder, passed);
    if (chosen.out) writeFileSync(chosen.out, `${redact(toJson(report))}\n`);
    log(
      `${passed ? 'passed' : 'FAILED'}: ${String(report.summary.steps)} steps, ${String(report.summary.transactions)} fork transactions`,
    );
  } finally {
    fork.stop();
  }
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // The prover keeps worker threads alive, so the process is ended explicitly.
  process.exit(await main(process.argv.slice(2)));
}
