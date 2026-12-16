import { LOCAL_CHAIN_ID, MIN_PUBLIC_TESTNET_CONFIRMATIONS, assertChainAllowed, digestFields, type DigestPort } from '@ghostpay/settlement-provider';
import { keccak256 } from 'viem';
import { OFFICIAL_V2_ARTIFACTS, officialArtifactPins, type ArtifactPin } from './artifacts.js';
import { EIP1967_IMPLEMENTATION_SLOT, RAILGUN_PAUSED_SLOT, readFeeBps, readTokenDecimals, rpc } from './chain.js';
import { rgFail } from './errors.js';
import type { ChainReader } from './port.js';
import { address, hexToBigInt, isObj, list, type Hex } from './util.js';

/** `synthetic`: caller-injected local anvil deployment (31337 only). The others need owner activation to be used. */
export type DeploymentStatus = 'synthetic' | 'testnet-candidate' | 'owner-approved';
const STATUSES: readonly DeploymentStatus[] = ['synthetic', 'testnet-candidate', 'owner-approved'];

/** Everything the adapter pins about one RAILGUN V2 deployment. Mismatch on chain => refuse. */
export interface RailgunDeployment {
  /** `^[a-z0-9][a-z0-9-]{0,62}$`. */
  readonly id: string;
  readonly chainId: number;
  readonly proxy: Hex;
  /** keccak256 of the proxy runtime code. */
  readonly proxyCodeHash: Hex;
  /** EIP-1967 implementation behind the proxy. Omit only for a contract that is not a proxy (slot must read zero). */
  readonly implementation?: Hex;
  readonly implementationCodeHash?: Hex;
  /** Largest acceptable on-chain `shieldFee()` / `unshieldFee()` in bps (upstream cap is 5000). */
  readonly shieldFeeBpsMax: number;
  readonly unshieldFeeBpsMax: number;
  /** Supported circuit shapes (`NNxMM`) and their pinned artifacts. Shapes not listed are refused. */
  readonly artifacts: Readonly<Record<string, ArtifactPin>>;
  /** Private Proof of Innocence required for spends (Sepolia: true from `poiLaunchBlock`; 31337: false, explicitly). */
  readonly poiRequired: boolean;
  readonly poiLaunchBlock?: number;
  /**
   * R1 (W1c D1, W6-05): the Private POI list keys the engine must enforce (engine `POI.getActiveListKeys()`). Non-empty
   * exactly when `poiRequired`; spends are refused when the port reports another or a missing list.
   */
  readonly poiListKeys: readonly string[];
  /**
   * R1 (W6-10): finality depth used by `reconcile` (confirmed, reverted, abandonable) and passed to recovery restore.
   * Input optional: defaults to 1 on 31337 and `MIN_PUBLIC_TESTNET_CONFIRMATIONS` (12) elsewhere; 1..10000, at least 12
   * off the local chain.
   */
  readonly minConfirmations: number;
  readonly status: DeploymentStatus;
  /** Sources: evidence file, block, tool versions. */
  readonly provenance: readonly string[];
}

const HASH = /^0x[0-9a-f]{64}$/;
const SHAPE = /^(0[1-9]|1[0-3])x(0[1-9]|1[0-3])$/;
const bad = (what: string): never => rgFail('DEPLOYMENT_INVALID', what);
const hash = (v: unknown, what: string): Hex => (typeof v === 'string' && HASH.test(v) ? (v as Hex) : bad(`${what} must be a lowercase 32-byte hash`));
const LIST_KEY = /^[0-9a-f]{64}$/;
const bps = (v: unknown, what: string): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 5000 ? v : bad(`${what} must be 0..5000`));

function pins(raw: unknown, official: boolean): Readonly<Record<string, ArtifactPin>> {
  if (!isObj(raw)) return bad('artifacts must be an object');
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > Object.keys(OFFICIAL_V2_ARTIFACTS).length) bad('artifacts must list 1..54 shapes');
  const ref = officialArtifactPins();
  return Object.freeze(Object.fromEntries(entries.map(([shape, p]) => {
    if (!SHAPE.test(shape) || !Object.hasOwn(OFFICIAL_V2_ARTIFACTS, shape)) bad('artifact shape is not an official RAILGUN V2 shape');
    if (!isObj(p) || typeof p['vkeyDigest'] !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(p['vkeyDigest'])) return bad('artifact vkeyDigest');
    const pin: ArtifactPin = Object.freeze({
      vkeyDigest: p['vkeyDigest'], zkeySha256: hash(`0x${String(p['zkeySha256'])}`, 'zkeySha256').slice(2), wasmSha256: hash(`0x${String(p['wasmSha256'])}`, 'wasmSha256').slice(2),
    });
    const o = ref[shape] as ArtifactPin;
    if (official && (pin.vkeyDigest !== o.vkeyDigest || pin.zkeySha256 !== o.zkeySha256 || pin.wasmSha256 !== o.wasmSha256)) bad('testnet deployments must pin the official artifacts');
    return [shape, pin];
  })));
}

/**
 * Validates and freezes a deployment record.
 * @throws SettlementError MAINNET_REFUSED / CHAIN_NOT_ALLOWED; RailgunSettlementError DEPLOYMENT_INVALID.
 */
export function validateDeployment(raw: unknown): RailgunDeployment {
  if (!isObj(raw)) return bad('deployment must be an object');
  const chainId = assertChainAllowed(raw['chainId']);
  const status = raw['status'] as DeploymentStatus;
  if (!STATUSES.includes(status)) bad('unknown deployment status');
  if ((status === 'synthetic') !== (chainId === LOCAL_CHAIN_ID)) bad('synthetic deployments exist only on the local chain, and only there');
  if (typeof raw['poiRequired'] !== 'boolean') bad('poiRequired must be stated explicitly');
  if (chainId === LOCAL_CHAIN_ID ? raw['poiRequired'] !== false : raw['poiRequired'] !== true) bad('poiRequired must be false on 31337 and true on public testnets');
  if (typeof raw['id'] !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(raw['id'])) bad('deployment id');
  const proxy = address(raw['proxy'], 'DEPLOYMENT_INVALID', 'proxy');
  if (BigInt(proxy) === 0n) bad('proxy must not be the zero address');
  const hasImpl = raw['implementation'] !== undefined;
  if (hasImpl !== (raw['implementationCodeHash'] !== undefined)) bad('implementation and implementationCodeHash go together');
  if (chainId !== LOCAL_CHAIN_ID && !hasImpl) bad('public testnet deployments must pin the implementation');
  const launch = raw['poiLaunchBlock'];
  if (launch !== undefined && (!Number.isSafeInteger(launch) || (launch as number) < 0)) bad('poiLaunchBlock');
  const rawKeys = raw['poiListKeys'];
  const poiListKeys = rawKeys === undefined ? [] : list(rawKeys, 16, 'DEPLOYMENT_INVALID', 'poiListKeys');
  if (poiListKeys.some((k) => typeof k !== 'string' || !LIST_KEY.test(k)) || new Set(poiListKeys).size !== poiListKeys.length) bad('poiListKeys must be unique 64 lowercase hex keys');
  if ((poiListKeys.length > 0) !== (raw['poiRequired'] === true)) bad('poiListKeys must be pinned exactly when POI is required');
  const rawConf = raw['minConfirmations'];
  const minConfirmations = rawConf === undefined ? (chainId === LOCAL_CHAIN_ID ? 1 : MIN_PUBLIC_TESTNET_CONFIRMATIONS) : rawConf;
  if (typeof minConfirmations !== 'number' || !Number.isSafeInteger(minConfirmations) || minConfirmations < 1 || minConfirmations > 10_000 ||
    (chainId !== LOCAL_CHAIN_ID && minConfirmations < MIN_PUBLIC_TESTNET_CONFIRMATIONS)) {
    bad('minConfirmations must be 1..10000, and at least 12 off the local chain');
  }
  const provenance = list(raw['provenance'], 32, 'DEPLOYMENT_INVALID', 'provenance');
  if (provenance.length === 0 || provenance.some((p) => typeof p !== 'string' || p.trim() === '' || p.length > 300)) bad('provenance must be non-empty strings');
  return Object.freeze({
    id: raw['id'] as string, chainId, proxy, proxyCodeHash: hash(raw['proxyCodeHash'], 'proxyCodeHash'),
    ...(hasImpl ? { implementation: address(raw['implementation'], 'DEPLOYMENT_INVALID', 'implementation'), implementationCodeHash: hash(raw['implementationCodeHash'], 'implementationCodeHash') } : {}),
    shieldFeeBpsMax: bps(raw['shieldFeeBpsMax'], 'shieldFeeBpsMax'), unshieldFeeBpsMax: bps(raw['unshieldFeeBpsMax'], 'unshieldFeeBpsMax'),
    artifacts: pins(raw['artifacts'], chainId !== LOCAL_CHAIN_ID), poiRequired: raw['poiRequired'] as boolean,
    ...(launch === undefined ? {} : { poiLaunchBlock: launch as number }), poiListKeys: Object.freeze(poiListKeys as string[]), minConfirmations: minConfirmations as number,
    status, provenance: Object.freeze(provenance as string[]),
  });
}

/**
 * `sha256:` digest of everything pinned about a deployment (R1, W6-07): settlement-provider `digestFields` with tag
 * `ghostpay.railgun-deployment/v1`. An owner approval record must name this digest (`deploymentDigest`), so an approval
 * for one deployment cannot activate another, or the same one with other pins, POI lists or finality depth.
 * @throws SettlementError RUNTIME_UNSUPPORTED (no WebCrypto); RailgunSettlementError DEPLOYMENT_INVALID.
 */
export async function railgunDeploymentDigest(raw: RailgunDeployment, subtle?: DigestPort | null): Promise<string> {
  const d = validateDeployment(raw);
  const arts = Object.keys(d.artifacts).sort().map((k) => {
    const a = d.artifacts[k] as ArtifactPin;
    return `${k}:${a.vkeyDigest}:${a.zkeySha256}:${a.wasmSha256}`;
  });
  const fields = [
    d.id, String(d.chainId), d.proxy, d.proxyCodeHash, d.implementation ?? '', d.implementationCodeHash ?? '', String(d.shieldFeeBpsMax),
    String(d.unshieldFeeBpsMax), String(d.poiRequired), d.poiLaunchBlock === undefined ? '' : String(d.poiLaunchBlock), d.poiListKeys.join(','),
    String(d.minConfirmations), d.status, ...arts,
  ];
  return subtle === undefined ? digestFields('ghostpay.railgun-deployment/v1', fields) : digestFields('ghostpay.railgun-deployment/v1', fields, subtle);
}

/**
 * Ethereum Sepolia RAILGUN V2 as read by the W1 harness (read-only, block 12349130, 2026-12-16,
 * `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`). Status `testnet-candidate`: it is NOT
 * enabled and cannot be used without an owner approval record (settlement-provider activation). The implementation
 * bytecode matches upstream Railgun-Privacy/contract @4beb117f (solc 0.8.17, 200 runs) modulo library links and
 * metadata (`tools/railgun-qualification/evidence/provenance-sepolia.json`, block 12348244); it does NOT equal the
 * harness pin @36bcf5ed. The pin records what runs, not that it equals audited source.
 */
export const SEPOLIA_CANDIDATE: RailgunDeployment = validateDeployment({
  id: 'railgun-v2-sepolia-candidate',
  chainId: 11155111,
  proxy: '0xecfcf3b4ec647c4ca6d49108b311b7a7c9543fea',
  proxyCodeHash: '0xe9bcdc3bea3cda0b9e8e9337899c43175a19aac915d12bde6fa519df72cb95a9',
  implementation: '0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3',
  implementationCodeHash: '0xd9ed4f83c7592b5a366858ae7a4f6c764543373bf7465ab457b80edc3d74b016',
  shieldFeeBpsMax: 25,
  unshieldFeeBpsMax: 25,
  artifacts: officialArtifactPins(),
  poiRequired: true,
  poiLaunchBlock: 5944700,
  poiListKeys: ['efc6ddb59c098a13fb2b618fdae94c1c3a807abc8fb1837c93620c9143ee9e88'],
  minConfirmations: 12,
  status: 'testnet-candidate',
  provenance: [
    'tools/railgun-qualification/sepolia/evidence/sepolia-verification.json (pinnedBlock 12349130, read-only)',
    'tools/railgun-qualification/evidence/provenance-sepolia.json (implementation = upstream @4beb117f modulo links+metadata)',
    '@railgun-community/shared-models@8.2.3 NETWORK_CONFIG.Ethereum_Sepolia (proxy, poi.launchBlock 5944700)',
    'official artifacts: IPFS QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU, 54/54 vkeys equal on-chain keys',
    '@railgun-community/shared-models@8.2.3 dist/models/proof-of-innocence.js L37-44 POI_REQUIRED_LISTS (Chainalysis OFAC Sanctions API list key)',
  ],
});

/** Built-in deployments. None is enabled: each needs an owner approval record, and 31337 must be injected. */
export const BUILTIN_DEPLOYMENTS: readonly RailgunDeployment[] = Object.freeze([SEPOLIA_CANDIDATE]);

export interface DeploymentCheck {
  readonly chainId: number;
  /** Head block when the check finished (R1, W6-CRYPTO-04). */
  readonly blockNumber: bigint;
  /**
   * R2 (docs item 2): head block read just before the fee reads. The fees are the state of some block between
   * `feeFromBlock` and `blockNumber`; they are as of `blockNumber` only when both are equal.
   */
  readonly feeFromBlock: bigint;
  readonly shieldFeeBps: number;
  readonly unshieldFeeBps: number;
}

/**
 * Reads the chain and refuses unless it runs exactly the pinned deployment: chain id, proxy code hash, EIP-1967
 * implementation address and code hash, not paused, fees within the pinned maxima. Called before every operation.
 * With `token`, also reads its ERC-20 `decimals()` and refuses a mismatch with the asset policy (R1, W1c INFO).
 * @throws SettlementError MAINNET_REFUSED / CHAIN_NOT_ALLOWED; RailgunSettlementError CHAIN_MISMATCH,
 *   CODE_HASH_MISMATCH, IMPLEMENTATION_CHANGED, CONTRACT_PAUSED, FEE_ABOVE_PIN, TOKEN_DECIMALS_MISMATCH, RPC_UNAVAILABLE.
 */
export async function verifyDeployment(reader: ChainReader, d: RailgunDeployment, token?: { readonly address: Hex; readonly decimals: number }): Promise<DeploymentCheck> {
  const chainId = await rpc(() => reader.getChainId());
  if (chainId !== d.chainId) {
    assertChainAllowed(chainId);
    rgFail('CHAIN_MISMATCH', 'the RPC serves a different chain than the pinned deployment');
  }
  const code = await rpc(() => reader.getCode(d.proxy));
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(code) || keccak256(code) !== d.proxyCodeHash) rgFail('CODE_HASH_MISMATCH', 'proxy code differs from the pinned code hash');
  const slot = hexToBigInt(await rpc(() => reader.getStorageAt(d.proxy, EIP1967_IMPLEMENTATION_SLOT)), 32, 'RPC_UNAVAILABLE', 'implementation slot');
  if (slot >> 160n !== 0n) rgFail('IMPLEMENTATION_CHANGED', 'implementation slot is not an address');
  if (d.implementation === undefined) {
    if (slot !== 0n) rgFail('IMPLEMENTATION_CHANGED', 'contract has an implementation but none is pinned');
  } else {
    if (slot !== BigInt(d.implementation)) rgFail('IMPLEMENTATION_CHANGED', 'proxy implementation differs from the pinned implementation');
    const implCode = await rpc(() => reader.getCode(d.implementation as Hex));
    if (typeof implCode !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(implCode) || keccak256(implCode) !== d.implementationCodeHash) {
      rgFail('CODE_HASH_MISMATCH', 'implementation code differs from the pinned code hash');
    }
    const paused = hexToBigInt(await rpc(() => reader.getStorageAt(d.proxy, RAILGUN_PAUSED_SLOT)), 32, 'RPC_UNAVAILABLE', 'paused slot');
    if (paused !== 0n) rgFail('CONTRACT_PAUSED', 'the RAILGUN proxy is paused');
  }
  const feeFromBlock = await rpc(() => reader.getBlockNumber());
  if (typeof feeFromBlock !== 'bigint' || feeFromBlock < 0n) rgFail('RPC_UNAVAILABLE', 'block number malformed');
  const shield = await readFeeBps(reader, d.proxy, 'shieldFee');
  const unshield = await readFeeBps(reader, d.proxy, 'unshieldFee');
  if (shield > BigInt(d.shieldFeeBpsMax) || unshield > BigInt(d.unshieldFeeBpsMax)) rgFail('FEE_ABOVE_PIN', 'on-chain fee is above the pinned maximum');
  if (token !== undefined && (await readTokenDecimals(reader, token.address)) !== token.decimals) rgFail('TOKEN_DECIMALS_MISMATCH', 'token decimals on chain differ from the asset policy');
  const blockNumber = await rpc(() => reader.getBlockNumber());
  if (typeof blockNumber !== 'bigint' || blockNumber < 0n) rgFail('RPC_UNAVAILABLE', 'block number malformed');
  return Object.freeze({ chainId, blockNumber, feeFromBlock, shieldFeeBps: Number(shield), unshieldFeeBps: Number(unshield) });
}

/** The pinned deployment for `chainId` among `candidates` (exactly one). @throws DEPLOYMENT_NOT_PINNED. */
export function deploymentFor(candidates: readonly RailgunDeployment[], chainId: number): RailgunDeployment {
  const hits = candidates.filter((d) => d.chainId === chainId);
  if (hits.length !== 1) return rgFail('DEPLOYMENT_NOT_PINNED', `no single pinned RAILGUN deployment for chain ${String(chainId)}`);
  return hits[0] as RailgunDeployment;
}
