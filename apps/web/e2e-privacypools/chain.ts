/**
 * A local anvil chain that answers as Ethereum Sepolia: the upstream V1 contracts, built from the pinned commit, sit at
 * the manifest's own addresses, and their code hashes must equal the manifest's. So the unchanged app verifies them
 * exactly as it would the public deployment, and its proofs meet the real verifiers. Nothing public is contacted.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { TESTNET_MANIFEST, findEntry, type ManifestEntry } from '@ghostpay/external-pools';
import { EIP1967_IMPLEMENTATION_SLOT, NATIVE_ASSET, leanImtRoot } from '@ghostpay/external-pools-privacypools';
import {
  createPublicClient, createTestClient, createWalletClient, encodeDeployData, encodeFunctionData, http, keccak256, pad, parseEther,
  type Abi, type Address, type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

export const SEPOLIA = 11155111;
export const USDC: Address = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';

export const manifestEntry = (): ManifestEntry => {
  const entry = findEntry(TESTNET_MANIFEST, 'privacy-pools', SEPOLIA);
  if (entry === undefined) throw new Error('No Sepolia Privacy Pools entry in the manifest.');
  return entry;
};

interface Library { readonly address: Address; readonly codehash: Hex }
/** The libraries the pools link to; the manifest does not list them, the deployment pins do. */
async function pinnedLibraries(): Promise<Readonly<Record<string, Library>>> {
  const url = new URL('../../../scripts/privacy-pools/sepolia-pins.mjs', import.meta.url).href;
  const { PINS } = (await import(url)) as { PINS: { libraries: Record<string, Library> } };
  return PINS.libraries;
}

interface Artifact {
  readonly abi: Abi;
  readonly bytecode: { readonly object: Hex; readonly linkReferences: Record<string, Record<string, readonly { start: number; length: number }[]>> };
}

function artifact(out: string, name: string): Artifact {
  return JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), 'utf8')) as Artifact;
}

function link(a: Artifact, libraries: Readonly<Record<string, Library>>): Hex {
  let code: string = a.bytecode.object;
  for (const byFile of Object.values(a.bytecode.linkReferences)) {
    for (const [name, spots] of Object.entries(byFile)) {
      const address = libraries[name]?.address.slice(2).toLowerCase();
      if (address === undefined) throw new Error(`No pinned address for library ${name}`);
      for (const { start, length } of spots) code = code.slice(0, 2 + start * 2) + address + code.slice(2 + (start + length) * 2);
    }
  }
  return code as Hex;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      s.close(() => { if (address === null || typeof address === 'string') reject(new Error('no port')); else resolve(address.port); });
    });
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || !existsSync(value)) throw new Error(`Set ${name} to an existing path (see the qualification workflow).`);
  return value;
}

export async function startChain() {
  const out = required('PP_CONTRACTS_OUT');
  const port = await freePort();
  const proc: ChildProcess = spawn(required('ANVIL_BIN'), ['--port', String(port), '--host', '127.0.0.1', '--chain-id', String(SEPOLIA), '--silent'], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${String(port)}`;
  const client = createPublicClient({ chain: sepolia, transport: http(url), pollingInterval: 50 });
  const test = createTestClient({ chain: sepolia, mode: 'anvil', transport: http(url) });
  const stop = (): void => { proc.kill(); };
  try {
    for (let i = 0; ; i++) {
      try {
        await client.getChainId();
        break;
      } catch (e) {
        if (i >= 100) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const entry = manifestEntry();
    const libraries = await pinnedLibraries();
    const at = (name: string): Address => {
      const address = entry.contracts[name];
      if (address === undefined) throw new Error(`Manifest has no ${name}`);
      return address;
    };

    /** Runs the creation code at the target address, so immutables (addresses, pool scope) come out as deployed there. */
    const place = async (address: Address, name: string, pinned: string | undefined, args: readonly unknown[] = []): Promise<void> => {
      const a = artifact(out, name);
      await test.setCode({ address, bytecode: encodeDeployData({ abi: a.abi, bytecode: link(a, libraries), args }) });
      const { data } = await client.call({ to: address });
      if (data === undefined || keccak256(data) !== pinned) throw new Error(`${name} at ${address} does not match its pinned code hash`);
      await test.setCode({ address, bytecode: data });
    };
    const hashes = entry.codeHashes;
    for (const [name, library] of Object.entries(libraries)) await place(library.address, name, library.codehash);
    await place(at('withdrawalVerifier'), 'WithdrawalVerifier', hashes['withdrawalVerifier']);
    await place(at('ragequitVerifier'), 'CommitmentVerifier', hashes['ragequitVerifier']);
    await place(at('entrypointImpl'), 'Entrypoint', hashes['entrypointImpl']);
    await place(at('entrypoint'), 'ERC1967Proxy', hashes['entrypoint'], [at('entrypointImpl'), '0x']);
    const poolArgs = [at('entrypoint'), at('withdrawalVerifier'), at('ragequitVerifier')];
    await place(at('pool:native'), 'PrivacyPoolSimple', hashes['pool:native'], poolArgs);
    const usdcPool = `pool:${USDC.toLowerCase()}`;
    await place(at(usdcPool), 'PrivacyPoolComplex', hashes[usdcPool], [...poolArgs, USDC]);

    const implementationSlot = (implementation: Address) =>
      test.setStorageAt({ address: at('entrypoint'), index: EIP1967_IMPLEMENTATION_SLOT, value: pad(implementation) });
    await implementationSlot(at('entrypointImpl'));

    const account = async (): Promise<PrivateKeyAccount> => {
      const a = privateKeyToAccount(generatePrivateKey());
      await test.setBalance({ address: a.address, value: parseEther('100') });
      return a;
    };
    const admin = await account();
    const relayer = await account();
    const wallet = (a: PrivateKeyAccount) => createWalletClient({ account: a, chain: sepolia, transport: http(url) });
    const send = async (from: PrivateKeyAccount, tx: { to: Address; data: Hex; value?: bigint }) => {
      const hash = await wallet(from).sendTransaction({ to: tx.to, data: tx.data, value: tx.value ?? 0n });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error('Qualification chain transaction reverted');
      return receipt;
    };
    const entrypointCall = (functionName: 'initialize' | 'registerPool' | 'updateRoot', args: readonly unknown[]) =>
      send(admin, { to: at('entrypoint'), data: encodeFunctionData({ abi: artifact(out, 'Entrypoint').abi, functionName, args }) });
    await entrypointCall('initialize', [admin.address, admin.address]);
    // The public deployment's ETH terms: 0.001 ETH minimum, 1% vetting fee, 1% relay fee cap.
    await entrypointCall('registerPool', [NATIVE_ASSET, at('pool:native'), parseEther('0.001'), 100n, 100n]);

    const approved: bigint[] = [];
    return {
      url, client, test, entry, relayer, send, stop,
      mine: (blocks: number) => test.mine({ blocks }),
      /** Lists the USDC pool on the public deployment's terms. A token's code must already be at the USDC address. */
      registerUsdcPool: () => entrypointCall('registerPool', [USDC, at(usdcPool), 10_000_000n, 100n, 3000n]),
      fund: (address: Address, value: bigint) => test.setBalance({ address, value }),
      /** The approval list's leaves; `Entrypoint.latestRoot` is kept equal to their root. */
      approved: (): readonly bigint[] => approved,
      async approve(label: bigint): Promise<void> {
        approved.push(label);
        await entrypointCall('updateRoot', [leanImtRoot(approved), 'Qm'.padEnd(46, 'x')]);
      },
      /** What an upgrade looks like to the app: the proxy code is unchanged, the implementation slot is not. */
      upgradeEntrypoint: () => implementationSlot(at('withdrawalVerifier')),
    };
  } catch (e) {
    stop();
    throw e;
  }
}

export type Chain = Awaited<ReturnType<typeof startChain>>;
