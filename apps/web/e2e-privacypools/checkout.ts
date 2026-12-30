/**
 * What Scan needs before it finds a payment: this repository's own checkout contracts on the local chain, and a copy of
 * the Privacy Pools build whose bundle carries a manifest naming them, signed with the public Playwright test key. The
 * build under test carries no manifest, so Scan is off in it. Same sources and settings; only the manifest is added.
 * The token at the USDC address is the repository's test ERC-20, not Circle's contract.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANONICAL_ANNOUNCER, canonicalManifestJson, loadDeployment, manifestDigest, verifyManifestOnChain, type RpcClient } from '@ghostpay/chain-adapters';
import { buildErc20Metadata, buildNativeMetadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseEther, parseGwei, type Abi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { KEYSTORE_V1 } from '../../../packages/ux-vault/src/keystore-portable.vectors.testutil';
import { SEPOLIA, USDC, startChain, type Chain } from './chain';
import { DIST } from './site';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const CONTRACTS = fileURLToPath(new URL('../../../packages/contracts', import.meta.url));
/** A fixed deployer, so every test's chain has the contracts at the addresses the bundled manifest names. */
const DEPLOYER = privateKeyToAccount(`0x${'c4'.repeat(32)}`);
const FEE_RECIPIENT: Address = '0x00000000000000000000000000000000000fee02';
/** Gas money sent along with a token payment, so the one-time address can pay for its own deposit and return. */
export const GAS_BUFFER = parseEther('0.02');

interface Artifact {
  readonly abi: Abi;
  readonly bytecode: { readonly object: Hex };
  readonly deployedBytecode: { readonly object: Hex };
  readonly metadata: { readonly compiler: { readonly version: string } };
}

export interface Contracts {
  readonly router: Artifact;
  readonly sweepRelayer: Artifact;
  readonly announcer: Artifact;
  readonly token: Artifact;
}

/** `SOLC_BIN`, or a `solc-0.8.28` on PATH, builds offline; otherwise forge fetches the compiler itself. */
function compile(work: string): Contracts {
  const solc = process.env['SOLC_BIN']
    ?? (process.env['PATH'] ?? '').split(delimiter).map((dir) => join(dir, 'solc-0.8.28')).find((path) => existsSync(path));
  const out = join(work, 'forge-out');
  execFileSync('forge', [
    'build', 'src/GhostPayRouter.sol', 'src/GhostPaySweepRelayer.sol', 'test/utils/ERC5564Announcer.sol', 'test/mocks/MockERC20.sol',
    '--out', out, '--cache-path', join(work, 'forge-cache'), ...(solc === undefined ? [] : ['--use', solc, '--offline']),
  ], { cwd: CONTRACTS, stdio: 'pipe' });
  const read = (name: string): Artifact => JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), 'utf8')) as Artifact;
  return { router: read('GhostPayRouter'), sweepRelayer: read('GhostPaySweepRelayer'), announcer: read('ERC5564Announcer'), token: read('MockERC20') };
}

/** Router, sweep relayer, announcer and test USDC on `chain`, with the USDC pool listed. */
export async function deployCheckout(chain: Chain, contracts: Contracts) {
  await chain.fund(DEPLOYER.address, parseEther('10'));
  const wallet = createWalletClient({ account: DEPLOYER, chain: sepolia, transport: http(chain.url) });
  const codeAt = async (address: Address): Promise<Hex> => {
    const code = await chain.client.getCode({ address });
    if (code === undefined) throw new Error(`No code at ${address}`);
    return code;
  };
  /** Fixed nonce and fees: the same signed transaction, so the same hash and address, on every chain. */
  const deploy = async (artifact: Artifact, nonce: number, args: readonly unknown[] = []) => {
    const hash = await wallet.deployContract({
      abi: artifact.abi, bytecode: artifact.bytecode.object, args, nonce, gas: 5_000_000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1'),
    });
    const receipt = await chain.client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error('Checkout contract deployment failed');
    return { hash, address: getAddress(receipt.contractAddress), block: receipt.blockNumber };
  };
  const announcer = getAddress(CANONICAL_ANNOUNCER);
  await chain.test.setCode({ address: announcer, bytecode: contracts.announcer.deployedBytecode.object });
  const router = await deploy(contracts.router, 0, [announcer, FEE_RECIPIENT]);
  const sweepRelayer = await deploy(contracts.sweepRelayer, 1);
  const token = await deploy(contracts.token, 2, ['USD Coin', 'USDC', 6]);
  await chain.test.setCode({ address: USDC, bytecode: await codeAt(token.address) });
  await chain.registerUsdcPool();
  return { announcer, router, sweepRelayer, codeAt };
}

/** The manifest of one such deployment, read back on chain and signed with the public Playwright test key. */
async function signedManifest(chain: Chain, contracts: Contracts): Promise<{ readonly text: string; readonly publicKey: string }> {
  const { announcer, router, sweepRelayer, codeAt } = await deployCheckout(chain, contracts);
  const { timestamp } = await chain.client.getBlock({ blockNumber: router.block });
  const manifest = loadDeployment(JSON.stringify({
    chainId: SEPOLIA, announcer, router: router.address, sweepRelayer: sweepRelayer.address, feeRecipient: FEE_RECIPIENT, feeBps: 25,
    deployTx: { router: router.hash, sweepRelayer: sweepRelayer.hash }, solcVersion: contracts.router.metadata.compiler.version,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: WEB, encoding: 'utf8' }).trim(),
    bytecodeHashes: { router: keccak256(await codeAt(router.address)), sweepRelayer: keccak256(await codeAt(sweepRelayer.address)) },
    date: new Date(Number(timestamp) * 1000).toISOString(),
  }), SEPOLIA);
  const rpc = { chainId: SEPOLIA, request: (method: string, params: unknown[]) => chain.client.request({ method, params } as never) };
  await verifyManifestOnChain(manifest, rpc as unknown as RpcClient);
  // Public, deterministic test material (the same key as ../e2e/prepare-manifest.mjs). Never release trust.
  const key = new Uint8Array(32).fill(7);
  const signature = secp256k1.sign(hexToBytes(manifestDigest(manifest).slice(2)), key, { prehash: false, lowS: true });
  return {
    text: JSON.stringify({ ...(JSON.parse(canonicalManifestJson(manifest)) as object), signature: `0x${bytesToHex(signature)}` }),
    publicKey: bytesToHex(secp256k1.getPublicKey(key, true)),
  };
}

export interface ScanningBuild {
  readonly contracts: Contracts;
  readonly dist: string;
  remove(): void;
}

export async function buildScanningApp(): Promise<ScanningBuild> {
  if (!existsSync(join(DIST, 'pp-artifacts'))) throw new Error('Run npm run build:privacy-pools -w @ghostpay/web first.');
  const work = mkdtempSync(join(tmpdir(), 'ghostpay-ppv1-scan-'));
  const remove = (): void => { rmSync(work, { recursive: true, force: true }); };
  try {
    const contracts = compile(work);
    const chain = await startChain();
    let manifest: Awaited<ReturnType<typeof signedManifest>>;
    try {
      manifest = await signedManifest(chain, contracts);
    } finally {
      chain.stop();
    }
    const deployments = join(work, 'deployments');
    mkdirSync(deployments);
    writeFileSync(join(deployments, `${String(SEPOLIA)}.json`), manifest.text);

    const dist = join(work, 'dist');
    const env: NodeJS.ProcessEnv = {
      ...process.env, NODE_ENV: 'production', VITE_GHOSTPAY_PRIVACY_POOLS_V1: '1',
      GHOSTPAY_DEPLOYMENTS_DIR: deployments, GHOSTPAY_RELEASE_PUBKEYS: manifest.publicKey,
    };
    // A release build refuses the public test key, and the lean profile has no pools.
    delete env['GP_COMMIT'];
    delete env['GHOSTPAY_LOCAL_BUILD_PROFILE'];
    const vite = join(dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin/vite.js');
    execFileSync(process.execPath, [vite, 'build', '--outDir', dist, '--emptyOutDir'], { cwd: WEB, env, stdio: 'pipe' });
    // The circuit files and the worker's hosting header, as scripts/build-privacy-pools.mjs adds them.
    cpSync(join(DIST, 'pp-artifacts'), join(dist, 'pp-artifacts'), { recursive: true });
    const url = new URL('../../../scripts/privacy-pools/hosting-headers.mjs', import.meta.url).href;
    const { allowWorkerWasm } = (await import(url)) as { allowWorkerWasm: (headers: string) => string };
    const headers = join(dist, '_headers');
    writeFileSync(headers, allowWorkerWasm(readFileSync(headers, 'utf8')));
    return { contracts, dist, remove };
  } catch (e) {
    remove();
    throw e;
  }
}

export interface Payment {
  readonly stealth: Address;
  /** What reached the one-time address after the router's fee. */
  readonly net: bigint;
  readonly transaction: Hex;
}

/** A third party pays the TEST-ONLY vector seller through the router, which announces the payment itself. */
export async function payThroughRouter(
  chain: Chain, checkout: Awaited<ReturnType<typeof deployCheckout>>, contracts: Contracts, asset: 'native' | 'usdc', gross: bigint,
): Promise<Payment> {
  const meta = (JSON.parse(KEYSTORE_V1) as { meta: { metaAddress: string } }).meta.metaAddress;
  const derived = deriveStealthPayment(meta);
  const stealth = getAddress(derived.stealthAddress);
  const ephemeral: Hex = `0x${bytesToHex(derived.ephemeralPublicKey)}`;
  const net = gross - (gross * 25n) / 10_000n;
  const deadline = (await chain.client.getBlock()).timestamp + 3600n;
  const payer = privateKeyToAccount(generatePrivateKey());
  await chain.fund(payer.address, parseEther('10'));
  const router = checkout.router.address;
  const token = (functionName: 'mint' | 'approve', args: readonly unknown[]) =>
    chain.send(payer, { to: USDC, data: encodeFunctionData({ abi: contracts.token.abi, functionName, args }) });

  if (asset === 'usdc') {
    await token('mint', [payer.address, gross]);
    await token('approve', [router, gross]);
  }
  const metadata = bytesToHex(asset === 'native' ? buildNativeMetadata(derived.viewTag, net) : buildErc20Metadata(derived.viewTag, USDC, net));
  const data = asset === 'native'
    ? encodeFunctionData({ abi: contracts.router.abi, functionName: 'payNative', args: [stealth, net, deadline, ephemeral, `0x${metadata}`] })
    : encodeFunctionData({ abi: contracts.router.abi, functionName: 'payERC20WithBuffer', args: [USDC, stealth, gross, net, deadline, GAS_BUFFER, ephemeral, `0x${metadata}`] });
  const receipt = await chain.send(payer, { to: router, data, value: asset === 'native' ? gross : GAS_BUFFER });
  return { stealth, net, transaction: receipt.transactionHash };
}
