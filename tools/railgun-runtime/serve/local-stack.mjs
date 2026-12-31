// Local chain for the runtime: anvil 31337, the unchanged upstream RAILGUN contracts, the verification keys of the
// pinned circuits and a test token. Writes the `railgun-local.json` that the web app reads on a loopback origin.
//
//   node serve/local-stack.mjs [--config <file>] [--mint <0x address>=<base units>]...
//
// It needs forge and anvil, the fixtures of scripts/integration/prepare-external-fixtures.mjs, the installed
// dependencies of tools/railgun-qualification and the built packages (npm run build:libs). It fails when one is missing.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Contract, JsonRpcProvider, Wallet, isAddress } from 'ethers';
import { CACHE, HARNESS } from '../fetch-artifacts.mjs';
import { ARTIFACTS } from '../src/pins.mjs';
import { isMain } from '../../../scripts/lib/is-main.mjs';

const ROOT = join(import.meta.dirname, '..');
const REPO = join(ROOT, '..', '..');
/** Proxy of the SDK for chain 31337. Upstream deploys to the same address from a fresh chain. */
const PROXY = '0x610178dA211FEF7D417bC0e6FeD39F05609AD788';
const APPROVAL_SECONDS = 7 * 24 * 3600;
const GAS_MONEY = 10n ** 19n;

async function load(file, hint) {
  if (!existsSync(file)) throw new Error(`${file} is missing: ${hint}`);
  return import(pathToFileURL(file).href);
}

/**
 * @param {{mints?: Array<[string, bigint]>, log?: (line: string) => void}} [o]
 * @returns {Promise<{url: string, anvil: object, provider: JsonRpcProvider, config: object, token: Contract, railgun: Contract, close: () => Promise<void>}>}
 */
export async function startLocalStack({ mints = [], log = () => {} } = {}) {
  const deps = 'run npm ci --ignore-scripts in tools/railgun-qualification, or set RG_HARNESS';
  if (!existsSync(join(HARNESS, 'node_modules', 'circomlibjs'))) throw new Error(`the dependencies of ${HARNESS} are missing: ${deps}`);
  const { startAnvil } = await load(join(HARNESS, 'src', 'anvil.mjs'), deps);
  const C = await load(join(HARNESS, 'src', 'contracts.mjs'), deps);
  const RG = await load(join(REPO, 'packages/settlement-railgun/dist/index.js'), 'run npm run build:libs in the repository root');

  const anvil = await startAnvil();
  const provider = new JsonRpcProvider(anvil.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
  const close = async () => {
    provider.destroy();
    await anvil.stop();
  };
  try {
    const build = C.buildUpstreamContracts(join(ROOT, '.cache'));
    const { abi } = build.out.RailgunSmartWallet;
    const dep = await C.deployUpstream({ provider, build, expectedProxy: PROXY, treasury: Wallet.createRandom().address });
    const pins = {};
    for (const [shape, a] of Object.entries(ARTIFACTS)) {
      const [nullifiers, commitments] = shape.split('x').map(Number);
      const vkey = JSON.parse(readFileSync(join(CACHE, shape, 'vkey.json'), 'utf8'));
      const set = await C.ensureVerificationKey({ provider, proxy: dep.proxy, abi, nullifiers, commitments, vkey, artifactsIPFSHash: C.upstreamArtifactsIPFSHash(nullifiers, commitments) });
      if (!set.matches) throw new Error(`the verification key of ${shape} differs on chain`);
      pins[shape] = { vkeyDigest: await RG.canonicalVkeyDigest(RG.normalizeVkey(vkey, 2 + nullifiers + commitments)), zkeySha256: a.zkey, wasmSha256: a.wasm };
    }
    const token = await C.deployTestToken({ provider, mints });
    for (const [to] of mints) await anvil.rpc('anvil_setBalance', [to, `0x${GAS_MONEY.toString(16)}`]);
    let deploymentBlock = 0;
    while (await provider.getCode(dep.proxy, deploymentBlock) === '0x') deploymentBlock += 1;
    const deployment = {
      id: 'railgun-v2-local-31337', chainId: 31337, proxy: dep.proxy.toLowerCase(), proxyCodeHash: dep.runtimeCodeHashes.proxy,
      implementation: dep.implementation.toLowerCase(), implementationCodeHash: dep.runtimeCodeHashes.implementation,
      shieldFeeBpsMax: Number(dep.fees.shieldBps), unshieldFeeBpsMax: Number(dep.fees.unshieldBps), artifacts: pins, poiRequired: false, status: 'synthetic',
      provenance: [`local anvil, upstream Railgun-Privacy/contract @${C.RG_EXPECTED_COMMIT.slice(0, 8)}, solc ${build.compiler}`, 'pins computed by tools/railgun-runtime/serve/local-stack.mjs from this deployment'],
    };
    const deploymentDigest = await RG.railgunDeploymentDigest(RG.validateDeployment(deployment));
    const now = Math.floor(Date.now() / 1000);
    const config = {
      format: 'ghostpay.railgun-local/v1', chainId: 31337, rpcPath: '/rpc', deploymentBlock, deployment,
      // A test record for a throwaway chain. It approves nothing outside 31337.
      approval: {
        approvalId: 'synthetic-local-31337', scope: RG.RAILGUN_PROVIDER_ID, chainIds: [31337], issuedAt: now - 60, expiresAt: now + APPROVAL_SECONDS,
        deploymentDigest, providerVersion: RG.RAILGUN_PROVIDER_VERSION,
      },
      assets: [{ address: token.address.toLowerCase(), symbol: token.symbol.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 16) || 'TEST', decimals: token.decimals }],
    };
    log(`anvil ${anvil.url} (chain 31337)`);
    log(`RAILGUN proxy ${deployment.proxy} at block ${deploymentBlock}`);
    log(`token ${config.assets[0].address} ${config.assets[0].symbol}, ${config.assets[0].decimals} decimals`);
    const signer = await provider.getSigner(C.HARDHAT_DEPLOYER);
    return { url: anvil.url, anvil, provider, config, token: new Contract(token.address, token.abi, signer), railgun: new Contract(dep.proxy, abi, provider), close };
  } catch (e) {
    await close();
    throw e;
  }
}

/** `0xaddress=base units` */
export function parseMint(text) {
  const [address, amount, ...rest] = String(text).split('=');
  if (rest.length > 0 || !isAddress(address) || !/^[1-9][0-9]{0,37}$/.test(amount ?? '')) throw new Error(`bad --mint value: ${text}`);
  return [address, BigInt(amount)];
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { config: { type: 'string', default: 'railgun-local.json' }, mint: { type: 'string', multiple: true, default: [] } } });
    const stack = await startLocalStack({ mints: values.mint.map(parseMint), log: console.log });
    const file = resolve(values.config);
    writeFileSync(file, `${JSON.stringify(stack.config, null, 2)}\n`);
    console.log(`wrote ${file}`);
    console.log(`next: npm run serve -- --web <web dist> --runtime dist/railgun-runtime --rpc ${stack.url} --config ${file}`);
    console.log('stop with Ctrl-C');
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
