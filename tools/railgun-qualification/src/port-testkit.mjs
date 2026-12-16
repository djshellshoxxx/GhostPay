// Shared setup for the port and recovery qualification runs (local anvil 31337, synthetic assets only).
//
// - deploys UNMODIFIED upstream RAILGUN contracts (contracts.mjs) and the fixture TestToken;
// - sets the verification keys for the pinned shapes from the hash-checked SDK artifacts;
// - builds a 31337 RailgunDeployment whose pins are computed from the local deployment (code hashes, implementation,
//   fee maxima, artifact digests) and validated by the adapter's own validateDeployment;
// - builds a synthetic owner approval record restricted to 31337 and a settlement-provider network policy;
// - provides a TEST-ONLY journal seal/open: a tagged reversible wrapper, NOT encryption. Real authenticated
//   encryption of the journal payload is the integration's job (settlement-railgun README).
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Contract, JsonRpcProvider, Wallet } from 'ethers';
import { startAnvil } from './anvil.mjs';
import * as C from './contracts.mjs';
import * as A from './artifacts.mjs';
import { startRpcFaultProxy } from './port-faults.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO = resolve(ROOT, '..', '..');
/** Adapter and settlement-provider from the repo-relative BUILT dist (npm run build:libs). */
export const RG = await import(pathToFileURL(join(REPO, 'packages/settlement-railgun/dist/index.js')).href);
export const SP = await import(pathToFileURL(join(REPO, 'packages/settlement-provider/dist/index.js')).href);
export const ARTIFACT_DIR = join(ROOT, '.cache', 'artifacts');
export const HARDHAT_PROXY = '0x610178dA211FEF7D417bC0e6FeD39F05609AD788';
export const SHAPES = [[1, 2], [2, 2]];

export const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
export const errInfo = (e) => ({ name: e?.name ?? null, code: e?.code ?? null, reason: e?.reason ?? null, message: String(e?.message ?? e).slice(0, 200) });

export class Recorder {
  constructor() {
    this.checks = [];
    this.defects = [];
  }
  check(id, pass, detail = undefined) {
    this.checks.push(jsonSafe({ id, pass: Boolean(pass), detail }));
    if (!pass) console.error(`CHECK FAILED ${id}: ${JSON.stringify(jsonSafe(detail)).slice(0, 2000)}`);
    return Boolean(pass);
  }
  /** A reproduced defect or limitation: `expected` is what the brief requires, `actual` what happened. */
  defect(id, { severity, expected, actual, reproduced, detail }) {
    this.defects.push(jsonSafe({ id, severity, expected, actual, reproduced: Boolean(reproduced), detail }));
  }
}

export const phase = async (timings, name, fn) => {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    const cpu = process.cpuUsage(cpu0);
    timings[name] = { ms: Math.round(performance.now() - t0), cpuMs: Math.round((cpu.user + cpu.system) / 1000) };
  }
};

/** Expect `fn` to throw; returns the error info (or {threw:false}). */
export async function refusal(fn) {
  try {
    const value = await fn();
    return { threw: false, value };
  } catch (e) {
    return { threw: true, ...errInfo(e), error: e };
  }
}

/** TEST-ONLY seal/open: tag + bytes, reversible, NOT encryption (see header). */
export function testSealer() {
  const tag = new TextEncoder().encode('ghostpay-test-seal-NOT-ENCRYPTION/v1:');
  let sealed = 0;
  return {
    seal: async (plain) => {
      sealed += 1;
      const out = new Uint8Array(tag.length + plain.length);
      out.set(tag);
      out.set(plain, tag.length);
      return out;
    },
    open: async (s) => {
      if (s.length < tag.length || tag.some((b, i) => s[i] !== b)) throw new Error('not a test-sealed payload');
      return s.slice(tag.length);
    },
    /** Test introspection of a journal payload (the adapter's JournalPayload JSON). */
    peek: (s) => JSON.parse(new TextDecoder().decode(s.slice(tag.length))),
    count: () => sealed,
  };
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/**
 * Anvil + upstream deployment + token + verification keys + adapter configuration.
 * @param {{mints: Array<[string, bigint]>}} o  token mints (synthetic EOAs)
 */
export async function setupLocalRailgun({ log = () => {} } = {}) {
  const timings = {};
  const anvil = await startAnvil();
  const provider = new JsonRpcProvider(anvil.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
  const faults = await startRpcFaultProxy(anvil.url);
  try {
    const build = await phase(timings, 'forgeBuild', () => C.buildUpstreamContracts(join(ROOT, '.cache')));
    const treasury = Wallet.createRandom().address;
    const dep = await phase(timings, 'deploy', () => C.deployUpstream({ provider, build, expectedProxy: HARDHAT_PROXY, treasury }));
    log(`deployed proxy ${dep.proxy}`);
    // Verification keys for the pinned shapes, from the cached SDK artifacts after independent hash checks.
    const artifacts = {};
    const pins = {};
    const official = RG.officialArtifactPins();
    for (const [n, m] of SHAPES) {
      const shape = A.shapeString(n, m);
      const integrity = await A.verifyShapeArtifacts(ARTIFACT_DIR, shape);
      if (!(integrity.zkey.ok && integrity.wasm.ok && integrity.vkey.matchesKeyExportedFromZkey)) throw new Error(`artifact integrity failed for ${shape} (run the phase-1 e2e once to populate .cache/artifacts)`);
      const vk = await C.ensureVerificationKey({ provider, proxy: dep.proxy, abi: build.out.RailgunSmartWallet.abi, nullifiers: n, commitments: m, vkey: integrity.vkeyObject, artifactsIPFSHash: C.upstreamArtifactsIPFSHash(n, m) });
      const vkeyDigest = await RG.canonicalVkeyDigest(RG.normalizeVkey(integrity.vkeyObject, 2 + n + m));
      pins[shape] = { vkeyDigest, zkeySha256: integrity.zkey.sha256, wasmSha256: integrity.wasm.sha256 };
      artifacts[shape] = { ...pins[shape], setOnChain: vk.matches, equalsOfficialPin: JSON.stringify(pins[shape]) === JSON.stringify(official[shape]) };
    }
    const deploymentRaw = {
      id: 'railgun-v2-local-31337',
      chainId: 31337,
      proxy: dep.proxy.toLowerCase(),
      proxyCodeHash: dep.runtimeCodeHashes.proxy,
      implementation: dep.implementation.toLowerCase(),
      implementationCodeHash: dep.runtimeCodeHashes.implementation,
      shieldFeeBpsMax: Number(dep.fees.shieldBps),
      unshieldFeeBpsMax: Number(dep.fees.unshieldBps),
      artifacts: pins,
      poiRequired: false,
      status: 'synthetic',
      provenance: [
        `local anvil ${anvil.version}; upstream Railgun-Privacy/contract @${C.RG_EXPECTED_COMMIT.slice(0, 8)} built with solc ${build.compiler}, 200 runs`,
        'pins computed by tools/railgun-qualification/src/port-testkit.mjs from the live local deployment',
      ],
    };
    const deployment = RG.validateDeployment(deploymentRaw);
    return {
      anvil, provider, faults, build, dep, deployment, deploymentRaw, artifacts, treasury, timings,
      railgunAbi: build.out.RailgunSmartWallet.abi,
      railgun: new Contract(dep.proxy, build.out.RailgunSmartWallet.abi, provider),
      async close() {
        await faults.close();
        provider.destroy();
        await anvil.stop();
      },
    };
  } catch (e) {
    await faults.close();
    provider.destroy();
    await anvil.stop();
    throw e;
  }
}

/** Token + policy + approval for an existing setup. Decimals are read from the deployed token (fixture: 18). */
export async function setupToken(env, mints) {
  const token = await C.deployTestToken({ provider: env.provider, mints });
  const address = token.address.toLowerCase();
  const policy = SP.createNetworkPolicy({ chainIds: [31337], assets: [{ chainId: 31337, address, decimals: token.decimals, symbol: token.symbol.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 16) || 'TEST', status: 'synthetic' }] });
  const approval = Object.freeze({ approvalId: 'synthetic-local-31337-port-qualification', scope: RG.RAILGUN_PROVIDER_ID, chainIds: [31337], expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  return { token, address, policy, approval, erc20: new Contract(token.address, token.abi, env.provider) };
}

export function newIntent({ operation, submission = 'self-submission', asset, amount, recipient, ttl = 3600 }) {
  const now = Math.floor(Date.now() / 1000);
  return SP.createIntent({ providerId: RG.RAILGUN_PROVIDER_ID, operation, submission, chainId: 31337, asset, amount, recipient, createdAt: now, expiresAt: now + ttl });
}

/** Sign client-side with a synthetic EOA and broadcast to anvil. Returns the mined receipt. */
export async function signAndSend(signer, tx) {
  const populated = await signer.populateTransaction({
    to: tx.to, data: tx.data, value: tx.value, gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, type: 2, chainId: BigInt(tx.chainId),
  });
  const raw = await signer.signTransaction(populated);
  const sent = await signer.provider.broadcastTransaction(raw);
  return sent.wait();
}

export const mine = (env, blocks) => env.anvil.rpc('anvil_mine', [`0x${blocks.toString(16)}`]);
export const fileSha256 = sha256;
