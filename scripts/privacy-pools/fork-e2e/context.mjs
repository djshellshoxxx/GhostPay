// Assembles one run: GhostPay's own session, adapter, ASP client and SDK-backed crypto, pointed at the fork and at the
// local stand-ins. Only the third parties are replaced; the contracts and circuit files are the real ones.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TESTNET_MANIFEST, Vault, findEntry } from '@ghostpay/external-pools';
import {
  DEFAULT_ASP_BASE_URL,
  NATIVE_ASSET,
  OxbowAsp,
  PrivacyPoolsSession,
  createViemPpChainReader,
  entrypointAbi,
  formatProof,
  leanImtRoot,
  poolAbi,
} from '@ghostpay/external-pools-privacypools';
import { createSdkCrypto } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import { getAddress, parseEther } from 'viem';

import { createAspStandin } from './asp-standin.mjs';
import { forkActivity, liveAsOfFork } from './asp-source.mjs';
import { forkChain, balanceAbi } from './chain.mjs';
import { createRelayerStandin } from './relayer-standin.mjs';
import { closedTransport } from './transport.mjs';
import { PINS } from '../sepolia-pins.mjs';

export const CHAIN_ID = PINS.chainId;
export const USDC = PINS.pools.USDC.asset;
/** Any 32..64 characters satisfy the contract; no file is published under it. */
const FORK_CID = 'QmGhostPayForkQualificationOnlyNotPublished';

function proving(crypto, recorder) {
  return {
    ...crypto,
    proveWithdrawal: recorder.timed('withdraw', crypto.proveWithdrawal),
    proveRagequit: recorder.timed('ragequit', crypto.proveRagequit),
  };
}

/** The chain reader GhostPay gets. A scan of the history before the fork would be a silent fallback, so it fails. */
function watchedReader(pub, forkBlock) {
  const reader = createViemPpChainReader(() => pub);
  const reads = { logScans: 0, upstreamScans: 0, receipts: 0 };
  return {
    reads,
    chain: {
      ...reader,
      getLogs: (chainId, filter) => {
        reads.logScans += 1;
        if (filter.fromBlock <= forkBlock) {
          reads.upstreamScans += 1;
          return Promise.reject(new Error('harness: scan of history before the fork'));
        }
        return reader.getLogs(chainId, filter);
      },
      getTransactionLogs: (chainId, hash) => {
        reads.receipts += 1;
        return reader.getTransactionLogs(chainId, hash);
      },
    },
  };
}

async function liveState(chain) {
  const pools = new Map();
  const snapshot = {};
  const latestRoot = await chain.pub.readContract({
    address: PINS.entrypoint.address,
    abi: entrypointAbi,
    functionName: 'latestRoot',
  });
  for (const name of ['ETH', 'USDC']) {
    const address = PINS.pools[name].address;
    const read = (functionName) => chain.pub.readContract({ address, abi: poolAbi, functionName });
    const scope = await read('SCOPE');
    const live = await liveAsOfFork(CHAIN_ID, scope, { latestRoot, stateRoot: await read('currentRoot') });
    pools.set(scope, { ...live, address, name });
    snapshot[name] = {
      scope,
      listedAspLeaves: live.listed.aspLeaves,
      listedStateLeaves: live.listed.stateLeaves,
      aspLeavesAtFork: live.aspLeaves.length,
      stateLeavesAtFork: live.stateLeaves.length,
      events: live.events.length,
    };
  }
  return { pools, snapshot, latestRoot, aspLeaves: [...pools.values()][0].aspLeaves };
}

export async function createContext({ url, forkBlock, artifactsDir, recorder }) {
  const chain = forkChain(url, recorder);
  const manifest = TESTNET_MANIFEST;
  const entry = findEntry(manifest, 'privacy-pools', CHAIN_ID);
  const live = await liveState(chain);
  const addresses = new Map([...live.pools].map(([scope, pool]) => [scope, pool.address]));
  const standin = createAspStandin({
    baseUrl: DEFAULT_ASP_BASE_URL,
    chainId: CHAIN_ID,
    aspLeaves: live.aspLeaves,
    pools: live.pools,
    forkActivity: forkActivity(chain.pub, addresses, forkBlock),
  });

  const relayerSigner = await chain.newAccount('10');
  const relayers = {};
  for (const [index, base] of entry.relayers.entries()) {
    const feeReceiver = (await chain.newAccount('1')).address;
    relayers[new URL(base).origin] = { feeBPS: index === 0 ? 10n : 50n, feeReceiver };
  }
  const relayed = [];
  const relayer = createRelayerStandin({
    chainId: CHAIN_ID,
    relayers,
    submit: async (body) => {
      const proof = formatProof({ proof: body.proof, publicSignals: body.publicSignals }, 8);
      const call = {
        address: entry.contracts.entrypoint,
        abi: entrypointAbi,
        functionName: 'relay',
        args: [body.withdrawal, proof, BigInt(body.scope)],
      };
      // What upstream's relayer would measure before agreeing to send it.
      const estimate = await chain.pub.estimateContractGas({ ...call, account: relayerSigner });
      const hash = await chain.wallet(relayerSigner).writeContract(call);
      await chain.mined(hash, 'relayer:relay');
      relayed.push({ hash, estimate });
      return hash;
    },
  });

  const routes = { [new URL(DEFAULT_ASP_BASE_URL).origin]: standin.handle };
  for (const origin of Object.keys(relayers)) routes[origin] = relayer.handle;
  const { transport, refused } = closedTransport({ routes });

  const loadStart = performance.now();
  const sdk = await createSdkCrypto((circuit, kind) =>
    Promise.resolve(new Uint8Array(readFileSync(join(artifactsDir, `${circuit}.${kind}`)))),
  );
  const artifacts = await sdk.artifactDigests();
  const artifactLoadMs = Math.round(performance.now() - loadStart);
  const crypto = proving(sdk, recorder);

  const { chain: reader, reads } = watchedReader(chain.pub, forkBlock);
  const asp = new OxbowAsp({ manifest, chain: reader, transport });
  const deps = { manifest, chain: reader, transport, crypto, asp, stateSource: asp, history: asp };

  /** A session over `storage`: the vault is created on first use and unlocked on every later one, like a reload. */
  async function open(storage, passphrase, { create = false, chainReader = reader } = {}) {
    const vault = create ? await Vault.create(storage, passphrase) : await Vault.open(storage, passphrase);
    const session = new PrivacyPoolsSession({ ...deps, chain: chainReader, vault });
    return { vault, storage, passphrase, session };
  }

  const owner = getAddress(PINS.owner);
  await chain.test.impersonateAccount({ address: owner });
  await chain.test.setBalance({ address: owner, value: parseEther('1') });

  /** Acts as the ASP postman: publishes on the fork the root of the set the stand-in now serves. */
  async function publishRoot() {
    const root = leanImtRoot(standin.leaves());
    const hash = await chain.wallet(owner).writeContract({
      address: entry.contracts.entrypoint,
      abi: entrypointAbi.concat([
        {
          type: 'function',
          name: 'updateRoot',
          stateMutability: 'nonpayable',
          inputs: [
            { name: '_root', type: 'uint256' },
            { name: '_ipfsCID', type: 'string' },
          ],
          outputs: [{ name: '_index', type: 'uint256' }],
        },
      ]),
      functionName: 'updateRoot',
      args: [root, FORK_CID],
    });
    await chain.mined(hash, 'postman:updateRoot');
    return root;
  }

  return {
    chain,
    recorder,
    manifest,
    entry,
    deps,
    crypto: sdk,
    asp,
    standin,
    relayer,
    relayers,
    relayerSigner,
    relayed,
    refused,
    reads,
    open,
    publishRoot,
    owner,
    artifacts,
    artifactLoadMs,
    aspSnapshot: live.snapshot,
    scopes: Object.fromEntries([...live.pools].map(([scope, pool]) => [pool.name, scope])),
    native: NATIVE_ASSET,
    notes: {},
    eth: (address) => chain.pub.getBalance({ address }),
    usdc: (address) =>
      chain.pub.readContract({ address: USDC, abi: balanceAbi, functionName: 'balanceOf', args: [address] }),
  };
}
