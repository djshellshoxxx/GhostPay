// Shared setup for the port and recovery qualification runs (local anvil 31337, synthetic assets only).
//
// - deploys UNMODIFIED upstream RAILGUN contracts (contracts.mjs) and the fixture TestToken;
// - sets the verification keys for the pinned shapes from the hash-checked SDK artifacts;
// - builds a 31337 RailgunDeployment whose pins are computed from the local deployment (code hashes, implementation,
//   fee maxima, artifact digests) and validated by the adapter's own validateDeployment;
// - builds a synthetic owner approval record restricted to 31337 and a settlement-provider network policy;
// - provides a TEST-ONLY journal seal/open: a tagged reversible wrapper that binds the SealContext (open refuses another
//   context) but is NOT encryption. Real authenticated encryption of the journal payload is the integration's job
//   (settlement-railgun README);
// - wires a provider to the FINAL R1 API (createRailgunProvider): expected wallet, content-key secret, bound owner
//   approval, and a live recovery state (branded backup confirmation, inventory carried on with nextInventoryFrom() from
//   recoveryBindings() on every read, received notes from the engine, local engine state from the real restore port).
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
export const errInfo = (e) => ({ name: e?.name ?? null, code: e?.code ?? null, reason: e?.reason ?? null, detail: e?.detail ?? null, message: String(e?.message ?? e).slice(0, 200) });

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
  /** An accepted residual: a documented limitation that this local run cannot exercise or fix (reported as `todo`). */
  residual(id, { severity, why, detail }) {
    (this.residuals ??= []).push(jsonSafe({ id, severity, why, detail }));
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

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
/** Digests of the cached circuit files as they are now. The deployment pins are made from an earlier read, at the setup. */
export async function cachedArtifactDigests(shape, dir = ARTIFACT_DIR) {
  const [zkeySha256, wasmSha256] = await Promise.all(['zkey', 'wasm'].map(async (f) => sha256(await readFile(join(dir, 'artifacts-v2.1', shape, f)))));
  return { zkeySha256, wasmSha256 };
}
const DIGEST = /^[0-9a-f]{64}$/;
/**
 * REG-INFO-1 / W6S-06: the prover loaded this shape after `since`, and the digests of the loaded bytes are the ones that the
 * port gave to the adapter, the deployment pins, and the cached files at the time of the check (cachedArtifactDigests). The
 * other half, that the port answers with the loaded bytes and not with the pins, is the tampered cache of port-e2e `f.vi`.
 */
export function artifactDigestsHold({ since, load, reported, pinned, onDisk }) {
  if (!load || !(load.seq > since)) return false;
  return ['zkeySha256', 'wasmSha256'].every((k) => DIGEST.test(load[k]) && [reported, pinned, onDisk].every((x) => x?.[k] === load[k]));
}

/** Expect `fn` to throw; returns the error info (or {threw:false}). */
export async function refusal(fn) {
  try {
    const value = await fn();
    return { threw: false, value };
  } catch (e) {
    return { threw: true, ...errInfo(e), error: e };
  }
}

const ctxBytes = (ctx) => {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.intentDigest !== 'string' || !Number.isSafeInteger(ctx.version) || typeof ctx.state !== 'string') {
    throw new Error('seal context missing or malformed');
  }
  return new TextEncoder().encode(JSON.stringify([ctx.intentDigest, ctx.version, ctx.state]));
};

/**
 * TEST-ONLY seal/open (see header): tag | 4-byte context length | context | plaintext. `open` refuses any other
 * SealContext (the FINAL API contract: the context is associated data). Reversible and readable: NOT encryption.
 */
export function testSealer() {
  const tag = new TextEncoder().encode('ghostpay-test-seal-NOT-ENCRYPTION/v2:');
  let sealed = 0;
  const split = (s) => {
    if (!(s instanceof Uint8Array) || s.length < tag.length + 4 || tag.some((b, i) => s[i] !== b)) throw new Error('not a test-sealed payload');
    const n = new DataView(s.buffer, s.byteOffset + tag.length, 4).getUint32(0);
    if (s.length < tag.length + 4 + n) throw new Error('not a test-sealed payload');
    return { ctx: s.subarray(tag.length + 4, tag.length + 4 + n), plain: s.slice(tag.length + 4 + n) };
  };
  return {
    seal: async (plain, ctx) => {
      const c = ctxBytes(ctx);
      sealed += 1;
      const out = new Uint8Array(tag.length + 4 + c.length + plain.length);
      out.set(tag);
      new DataView(out.buffer, tag.length, 4).setUint32(0, c.length);
      out.set(c, tag.length + 4);
      out.set(plain, tag.length + 4 + c.length);
      return out;
    },
    open: async (s, ctx) => {
      const parts = split(s);
      let want;
      try {
        want = ctxBytes(ctx);
      } catch {
        throw new Error('seal context does not match');
      }
      if (want.length !== parts.ctx.length || want.some((b, i) => parts.ctx[i] !== b)) throw new Error('seal context does not match');
      return parts.plain;
    },
    /** Test introspection of a journal payload (the adapter's JournalPayload JSON). */
    peek: (s) => JSON.parse(new TextDecoder().decode(split(s).plain)),
    count: () => sealed,
  };
}

/**
 * Anvil + upstream deployment + token + verification keys + adapter configuration.
 * @param {{mints: Array<[string, bigint]>}} o  token mints (synthetic EOAs)
 */
export async function setupLocalRailgun({ log = () => {}, minConfirmations } = {}) {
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
      ...(minConfirmations === undefined ? {} : { minConfirmations }),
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

/**
 * Token + policy + approval for an existing setup. Decimals are read from the deployed token (fixture: 18). The
 * synthetic owner approval is bound to the deployment digest and provider version (R1 FINAL API); 31337 needs no
 * approval verifier.
 */
export async function setupToken(env, mints) {
  const token = await C.deployTestToken({ provider: env.provider, mints });
  const address = token.address.toLowerCase();
  const policy = SP.createNetworkPolicy({ chainIds: [31337], assets: [{ chainId: 31337, address, decimals: token.decimals, symbol: token.symbol.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 16) || 'TEST', status: 'synthetic' }] });
  const now = Math.floor(Date.now() / 1000);
  const approval = Object.freeze({
    approvalId: 'synthetic-local-31337-port-qualification', scope: RG.RAILGUN_PROVIDER_ID, chainIds: [31337], expiresAt: now + 3600, issuedAt: now - 60,
    deploymentDigest: await RG.railgunDeploymentDigest(env.deployment), providerVersion: RG.RAILGUN_PROVIDER_VERSION,
  });
  return { token, address, policy, approval, erc20: new Contract(token.address, token.abi, env.provider) };
}

/** Synthetic per-wallet content-key secret (test only; a real one is derived from the vault key). */
export const syntheticContentKeySecret = () => new Uint8Array(randomBytes(32));

/**
 * A provider wired to the FINAL R1 API for ONE wallet: the expected wallet is the restore port's re-derived 0zk address,
 * the backup confirmation is branded by `confirmRailgunBackup` over that port, and `recoveryState` makes the next inventory
 * with `nextInventoryFrom` on every read, as an integration has to (R2, REG-4), with the restore port's current local state.
 * @param {object} o
 * @param {object} o.base  shared options (deployment, policy, reader, verifier, seal, open, approval)
 * @param {object} o.port  RailgunEnginePort
 * @param {object} o.journal  IntentJournalPort of this wallet
 * @param {object} o.restore  RailgunRestorePort of this wallet (deriveRailgunAddress, readLocalState)
 * @param {number} o.creationBlock  wallet creation block recorded in the inventory
 * @param {() => Promise<string|null>} [o.restorePhase]  restore session phase (default: no restore session)
 * @param {() => Promise<{firstBlock:number,lastBlock:number,scannedFromBlock:number}|null>} [o.activity]  blocks of the notes that the
 *   engine found (port-engine.mjs walletActivity). Never a value that the runner knows from elsewhere (REG-5)
 * @param {object} [o.extra]  option overrides
 */
export async function createRailgunProvider({ base, port, journal, restore, creationBlock, contentKeySecret = syntheticContentKeySecret(), restorePhase = async () => null, activity = async () => null, extra = {} }) {
  const wallet = await restore.deriveRailgunAddress();
  const walletFingerprint = await RG.railgunWalletFingerprint(wallet);
  const backupConfirmation = await RG.confirmRailgunBackup({ walletFingerprint, port: restore, now: Math.floor(Date.now() / 1000) - 1 });
  const stored = async (inv) => RG.decodeInventory(await RG.encodeInventory(inv));
  const self = {
    provider: null,
    reads: 0,
    inventory: await stored(RG.buildInventory({
      walletFingerprint, derivationIndex: 0, usesMnemonicPassword: false, sequence: 1, journalCoverage: 'complete', journalRecordCount: 0,
      chains: [{ chainId: 31337, creationBlock, firstActivityBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [],
    })),
  };
  const recoveryState = async () => {
    self.reads += 1;
    const local = await restore.readLocalState(31337);
    const { journal: views, journalRecordCount, intents, ownActivity } = await self.provider.recoveryBindings({ previous: self.inventory });
    self.inventory = await stored(RG.nextInventoryFrom(self.inventory, {
      chainId: 31337, journal: views, journalRecordCount, intents, ownActivity, receivedActivity: local.walletLoaded ? await activity() : null,
      fullScan: local.scannedToBlock === null || local.scannedAt === null ? null : { block: local.scannedToBlock, at: local.scannedAt },
    }));
    return { inventory: self.inventory, backupConfirmation, local, restorePhase: await restorePhase() };
  };
  const provider = await RG.createRailgunSettlementProvider({
    ...base, journal, port, expectedWallet: wallet, contentKeySecret, recoveryState, ...extra,
  });
  self.provider = provider;
  return Object.assign(Object.create(null), { provider, wallet, walletFingerprint, backupConfirmation, recoveryState, recoveryReads: () => self.reads });
}

/** The provider's own quote for `intent` (what the UI shows the user), then authorize with it as `reviewed` (R1 W6-08). */
export async function prepareFor(provider, intent) {
  const m = { deposit: provider.prepareDeposit, 'private-transfer': provider.preparePrivateTransfer, withdrawal: provider.prepareWithdrawal }[intent.operation];
  if (typeof m !== 'function') throw new Error('operation not offered');
  return m(intent);
}
/**
 * Authorize with the reviewed quote. When the quote itself is refused, authorizes WITHOUT one so the refusal under
 * test comes from `authorize` (CONSENT_REQUIRED would otherwise mask it): the returned refusal then names the quote.
 */
export async function authorizeReviewed(provider, intent, ctx = {}) {
  let reviewed;
  try {
    reviewed = await prepareFor(provider, intent);
  } catch {
    reviewed = undefined;
  }
  return provider.authorize(intent, { ...(reviewed === undefined ? {} : { reviewed }), ...ctx });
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
