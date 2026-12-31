// The on-chain checks run against one RPC node, all at the same block. Reads only: nothing is signed or sent.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  encodePacked,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  toHex,
} from 'viem';

import { contractsToMatch, matchBytecode } from './bytecode-match.mjs';
import { checkVkey } from './vkey.mjs';

export const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const SNARK_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const ABI = parseAbi([
  'function scopeToPool(uint256) view returns (address)',
  'function assetConfig(address) view returns (address,uint256,uint256,uint256)',
  'function latestRoot() view returns (uint256)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function ENTRYPOINT() view returns (address)',
  'function ASSET() view returns (address)',
  'function SCOPE() view returns (uint256)',
  'function WITHDRAWAL_VERIFIER() view returns (address)',
  'function RAGEQUIT_VERIFIER() view returns (address)',
  'function dead() view returns (bool)',
]);

const same = (a, b) => a !== undefined && String(a).toLowerCase() === String(b).toLowerCase();

/** `report(name, ok, observed)` records one result. `vkeys` and `forgeOut` add the optional offline comparisons. */
export async function checkNode({ client, pins, blockNumber, report, vkeys, forgeOut }) {
  const at = { blockNumber };
  const code = async (address) => (await client.getCode({ address: getAddress(address), ...at })) ?? '0x';
  const slot = async (key) =>
    (await client.getStorageAt({ address: getAddress(pins.entrypoint.address), slot: key, ...at })) ??
    pad('0x00');
  // A wrong or replaced contract reverts or returns nothing, which is a mismatch. A transport failure means
  // nothing was verified, so it is thrown to abort the run.
  const read = async (address, functionName, args) => {
    try {
      return await client.readContract({ address: getAddress(address), abi: ABI, functionName, args, ...at });
    } catch (error) {
      if (
        error.walk?.(
          (cause) =>
            cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError,
        )
      )
        return undefined;
      throw error;
    }
  };
  const expectCode = async (name, pin) => {
    const deployed = await code(pin.address);
    const hash = keccak256(deployed);
    report(name, hash === pin.codehash, deployed === '0x' ? 'no code' : hash);
  };

  const chainId = await client.getChainId();
  report('chain id', chainId === pins.chainId, chainId);

  const entrypoint = pins.entrypoint.address;
  await expectCode('entrypoint codehash', pins.entrypoint);
  await expectCode('implementation codehash', pins.implementation);
  // The proxy code hash does not change on upgrade, so the slot is what names the running code.
  const implementation = `0x${(await slot(IMPL_SLOT)).slice(-40)}`;
  report('EIP-1967 implementation slot', same(implementation, pins.implementation.address), implementation);
  const admin = await slot(ADMIN_SLOT);
  report('EIP-1967 admin slot empty (UUPS)', BigInt(admin) === 0n, admin);
  for (const [name, pin] of Object.entries(pins.verifiers))
    await expectCode(`${name} verifier codehash`, pin);
  for (const [name, pin] of Object.entries(pins.libraries)) await expectCode(`${name} codehash`, pin);
  for (const [name, pin] of Object.entries(pins.tokens)) await expectCode(`${name} token codehash`, pin);

  const latestRoot = await read(entrypoint, 'latestRoot');
  report('latestRoot non-zero', latestRoot !== undefined && latestRoot !== 0n, String(latestRoot));
  for (const role of ['OWNER_ROLE', 'ASP_POSTMAN']) {
    const held = await read(entrypoint, 'hasRole', [keccak256(toHex(role)), getAddress(pins.owner)]);
    report(`pinned account holds ${role}`, held === true, pins.owner);
  }

  for (const [symbol, pool] of Object.entries(pins.pools)) {
    await expectCode(`${symbol} pool codehash`, pool);
    const expectRead = async (name, functionName, expected) => {
      const value = await read(pool.address, functionName);
      report(`${symbol} ${name}`, same(value, expected), String(value));
    };
    await expectRead('ENTRYPOINT', 'ENTRYPOINT', entrypoint);
    await expectRead('ASSET', 'ASSET', pool.asset);
    await expectRead('SCOPE', 'SCOPE', pool.scope);
    await expectRead('WITHDRAWAL_VERIFIER', 'WITHDRAWAL_VERIFIER', pins.verifiers.withdraw.address);
    await expectRead('RAGEQUIT_VERIFIER', 'RAGEQUIT_VERIFIER', pins.verifiers.commitment.address);
    await expectRead('not wound down', 'dead', false);

    const recomputed =
      BigInt(
        keccak256(
          encodePacked(
            ['address', 'uint256', 'address'],
            [getAddress(pool.address), BigInt(pins.chainId), getAddress(pool.asset)],
          ),
        ),
      ) % SNARK_FIELD;
    report(`${symbol} scope recomputed`, String(recomputed) === pool.scope, String(recomputed));
    const registered = await read(entrypoint, 'scopeToPool', [BigInt(pool.scope)]);
    report(`${symbol} scopeToPool`, same(registered, pool.address), String(registered));
    const config = await read(entrypoint, 'assetConfig', [getAddress(pool.asset)]);
    const observed = config && {
      pool: config[0],
      minimumDepositAmount: String(config[1]),
      vettingFeeBPS: String(config[2]),
      maxRelayFeeBPS: String(config[3]),
    };
    report(
      `${symbol} asset config`,
      observed !== undefined &&
        same(observed.pool, pool.address) &&
        Object.entries(pool.config).every(([key, value]) => observed[key] === value),
      observed,
    );
  }

  if (vkeys) {
    for (const [name, pin] of Object.entries(pins.verifiers)) {
      const result = checkVkey(vkeys[name], await code(pin.address), pin.nPublic);
      report(`${name} vkey constants in verifier`, result.ok, result.detail);
    }
  }
  if (forgeOut) {
    const libraries = Object.fromEntries(
      Object.entries(pins.libraries).map(([name, library]) => [name, library.address]),
    );
    for (const { label, artifact, address, isLibrary } of contractsToMatch(pins)) {
      const built = JSON.parse(
        readFileSync(join(forgeOut, `${artifact}.sol`, `${artifact}.json`), 'utf8'),
      ).deployedBytecode;
      const result = matchBytecode({
        artifact: built,
        code: await code(address),
        libraries,
        selfAddress: isLibrary ? address : undefined,
      });
      report(`bytecode ${label}`, result.ok, result.detail ?? 'identical');
    }
  }
}
