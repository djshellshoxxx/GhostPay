import { SETTLEMENT_STATES, assertChainAllowed, type DigestPort, type SettlementState } from '@ghostpay/settlement-provider';
import {
  DIGEST_RE, boundedArray, decodeEnvelope, defaultSubtle, encodeEnvelope, exactRecord, isBlock, isTime, parseJson, sha256Text,
} from './codec.js';
import { recoveryFail } from './errors.js';
import { RAILGUN_DEPLOYMENT_BLOCKS } from './requirements.js';

export const INVENTORY_FORMAT_TAG = 'ghostpay.railgun-recovery-inventory';
export const INVENTORY_VERSION = 1;
export const MAX_INVENTORY_BYTES = 1 << 20;
export const MAX_INVENTORY_CHAINS = 8;
export const MAX_INVENTORY_INTENTS = 512;
export const MAX_NULLIFIERS_PER_INTENT = 64;
const FINGERPRINT_TAG = 'ghostpay.railgun-wallet-fingerprint/v1';
/** bech32m data alphabet; RAILGUN addresses are `0zk` + `1` + 123 data characters = 127 (engine ADDRESS_LENGTH_LIMIT). */
const ZK_ADDRESS_RE = /^0zk1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{123}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/;
const ON_CHAIN_STATES: readonly SettlementState[] = ['submitted', 'included', 'confirmed'];
const MAY_BE_ON_CHAIN: readonly SettlementState[] = ['submitted', 'included'];
const NOT_SENT: readonly SettlementState[] = ['draft', 'quoted', 'authorized', 'proving', 'proved', 'expired', 'abandoned'];

export interface NullifierRef {
  /** UTXO tree number the note was spent from (`nullifiers(treeNumber, nullifier)` on the RAILGUN contract). */
  readonly treeNumber: number;
  /** 0x + 64 lowercase hex. */
  readonly nullifier: string;
}

export interface InventoryChain {
  /** Allowlisted testnet only (settlement-provider `assertChainAllowed`). */
  readonly chainId: number;
  /** Block the wallet was created at (scan start optimisation). `null` = unknown: scan from the deployment block. */
  readonly creationBlock: number | null;
  /** Highest block of the last FULL scan, recorded together with {@link lastFullScanAt}. */
  readonly lastFullScanBlock: number | null;
  /** Unix seconds of that scan. */
  readonly lastFullScanAt: number | null;
  /** Highest block with known wallet activity (shield, transfer, unshield inclusion). */
  readonly lastActivityBlock: number | null;
}

export interface InventoryIntent {
  /** `sha256:<hex>` intent digest from settlement-provider `intentDigest`. Reveals nothing by itself (random id). */
  readonly intentDigest: string;
  readonly chainId: number;
  /** Mirror of the journal state when the inventory was written. */
  readonly state: SettlementState;
  readonly everSubmitted: boolean;
  /** Known after signing (self-submission). `null` for relayed submissions until the broadcaster answers. */
  readonly txHash: string | null;
  /** From the SDK's populated transaction (`nullifiers`), when known. Empty for shields. */
  readonly nullifiers: readonly NullifierRef[];
  readonly includedBlock: number | null;
}

/**
 * `complete`: the intent list mirrors the whole journal at write time. `lost`: rebuilt without a journal (seed-only
 * recovery); in-flight intents are unknowable, so the inventory is never complete.
 */
export type JournalCoverage = 'complete' | 'lost';

/**
 * Typed RAILGUN recovery inventory, version 1. Contains no secret material: no seed words, BIP39 passphrase, keys,
 * engine encryption key, 0zk address, amounts, tokens or recipients. Callers store the encoded bytes through an
 * EXISTING encrypted port (external-pools `Vault.putCache`, or an intent-journal payload the caller encrypts).
 */
export interface RailgunRecoveryInventory {
  readonly backupVersion: typeof INVENTORY_VERSION;
  /** {@link railgunWalletFingerprint} of the chain-agnostic 0zk address. Never a digest of the seed phrase. */
  readonly walletFingerprint: string;
  /** RAILGUN derivation index passed to `createRailgunWallet` (non-secret; default 0). */
  readonly derivationIndex: number;
  /** Whether a BIP39 passphrase is part of the backup (the passphrase itself is never stored). */
  readonly usesMnemonicPassword: boolean;
  /** Incremented on every write; a restore refuses an older sequence than one it already used. */
  readonly sequence: number;
  readonly journalCoverage: JournalCoverage;
  /** Sorted by chainId, unique. */
  readonly chains: readonly InventoryChain[];
  /** Sorted by intentDigest, unique. */
  readonly intents: readonly InventoryIntent[];
}

export type InventoryInput = Omit<RailgunRecoveryInventory, 'backupVersion'>;
declare const VERIFIED: unique symbol;
/** An inventory returned by {@link decodeInventory} in this process (integrity and version checked). */
export type VerifiedRailgunInventory = RailgunRecoveryInventory & { readonly [VERIFIED]: true };
const verifiedSet = new WeakSet<object>();

/** @returns Whether `v` is the exact object {@link decodeInventory} returned (look-alikes and copies are not). */
export function isVerifiedInventory(v: unknown): v is VerifiedRailgunInventory {
  return typeof v === 'object' && v !== null && verifiedSet.has(v);
}

function bad(message: string): never {
  return recoveryFail('INVENTORY_MALFORMED', message);
}
const cmp = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param railgunAddress Chain-agnostic `0zk1…` address exactly as the upstream SDK returns it (`RailgunWalletInfo.railgunAddress`).
 * @returns `sha256:` hex of UTF-8 `"ghostpay.railgun-wallet-fingerprint/v1\n" + address`.
 * @throws RailgunRecoveryError INVENTORY_MALFORMED (not a 127-character lowercase 0zk string), DIGEST_UNAVAILABLE.
 * @security The address is public receive data, but a fingerprint still links a backup to it for anyone who knows the
 *   address; it lives only inside the encrypted inventory. Format check only: the bech32m checksum is the SDK's job.
 */
export async function railgunWalletFingerprint(railgunAddress: string, subtle: DigestPort | null = defaultSubtle()): Promise<string> {
  if (typeof railgunAddress !== 'string' || !ZK_ADDRESS_RE.test(railgunAddress)) return bad('not a chain-agnostic lowercase 0zk address');
  return sha256Text(`${FINGERPRINT_TAG}\n${railgunAddress}`, subtle);
}

function chainRecord(v: unknown): InventoryChain {
  const c = exactRecord(v, ['chainId', 'creationBlock', 'lastFullScanBlock', 'lastFullScanAt', 'lastActivityBlock'], 'INVENTORY_MALFORMED', 'chain record');
  const chainId = assertChainAllowed(c['chainId']);
  const nb = (x: unknown): x is number | null => x === null || isBlock(x);
  if (!nb(c['creationBlock']) || !nb(c['lastFullScanBlock']) || !nb(c['lastActivityBlock']) || !(c['lastFullScanAt'] === null || isTime(c['lastFullScanAt']))) {
    return bad('chain record has an invalid block or time');
  }
  if ((c['lastFullScanBlock'] === null) !== (c['lastFullScanAt'] === null)) bad('last full scan block and time must be recorded together');
  return Object.freeze({
    chainId, creationBlock: c['creationBlock'], lastFullScanBlock: c['lastFullScanBlock'], lastFullScanAt: c['lastFullScanAt'], lastActivityBlock: c['lastActivityBlock'],
  });
}

function nullifierRef(v: unknown): NullifierRef {
  const n = exactRecord(v, ['treeNumber', 'nullifier'], 'INVENTORY_MALFORMED', 'nullifier');
  if (!isBlock(n['treeNumber']) || n['treeNumber'] > 65_535 || typeof n['nullifier'] !== 'string' || !HASH_RE.test(n['nullifier'])) return bad('nullifier is invalid');
  return Object.freeze({ treeNumber: n['treeNumber'], nullifier: n['nullifier'] });
}

function intentRecord(v: unknown, chainIds: ReadonlySet<number>): InventoryIntent {
  const i = exactRecord(v, ['intentDigest', 'chainId', 'state', 'everSubmitted', 'txHash', 'nullifiers', 'includedBlock'], 'INVENTORY_MALFORMED', 'intent');
  if (typeof i['intentDigest'] !== 'string' || !DIGEST_RE.test(i['intentDigest'])) bad('intent digest is invalid');
  if (typeof i['chainId'] !== 'number' || !chainIds.has(i['chainId'])) bad('intent names a chain the inventory does not list');
  const state = i['state'] as SettlementState;
  if (!SETTLEMENT_STATES.includes(state) || typeof i['everSubmitted'] !== 'boolean') bad('intent state is invalid');
  if (ON_CHAIN_STATES.includes(state) && i['everSubmitted'] !== true) bad('intent state requires everSubmitted');
  if (NOT_SENT.includes(state) && i['everSubmitted'] !== false) bad('intent state contradicts everSubmitted');
  if (!(i['txHash'] === null || (typeof i['txHash'] === 'string' && HASH_RE.test(i['txHash'])))) bad('intent tx hash is invalid');
  if (!(i['includedBlock'] === null || isBlock(i['includedBlock']))) bad('intent included block is invalid');
  if (i['includedBlock'] !== null && i['everSubmitted'] !== true) bad('an intent never submitted cannot have an included block');
  const nullifiers = boundedArray(i['nullifiers'], MAX_NULLIFIERS_PER_INTENT, 'INVENTORY_MALFORMED', 'nullifiers').map(nullifierRef)
    .sort((a, b) => cmp(a.treeNumber, b.treeNumber) || cmp(a.nullifier, b.nullifier));
  for (let k = 1; k < nullifiers.length; k++) {
    if (nullifiers[k]!.treeNumber === nullifiers[k - 1]!.treeNumber && nullifiers[k]!.nullifier === nullifiers[k - 1]!.nullifier) bad('duplicate nullifier');
  }
  return Object.freeze({
    intentDigest: i['intentDigest'], chainId: i['chainId'], state, everSubmitted: i['everSubmitted'],
    txHash: i['txHash'], nullifiers: Object.freeze(nullifiers), includedBlock: i['includedBlock'],
  });
}

const BODY_KEYS = ['walletFingerprint', 'derivationIndex', 'usesMnemonicPassword', 'sequence', 'journalCoverage', 'chains', 'intents'] as const;

/**
 * Validates, normalises (sorts) and freezes an inventory. The result is NOT verified: only {@link decodeInventory}
 * produces a {@link VerifiedRailgunInventory}.
 * @throws RailgunRecoveryError INVENTORY_MALFORMED; SettlementError MAINNET_REFUSED / CHAIN_NOT_ALLOWED for chains.
 */
export function buildInventory(input: InventoryInput): RailgunRecoveryInventory {
  const o = exactRecord(input, BODY_KEYS, 'INVENTORY_MALFORMED', 'inventory');
  if (typeof o['walletFingerprint'] !== 'string' || !DIGEST_RE.test(o['walletFingerprint'])) bad('wallet fingerprint is invalid');
  if (!isBlock(o['derivationIndex']) || o['derivationIndex'] > 0x7fffffff) bad('derivation index is invalid');
  if (typeof o['usesMnemonicPassword'] !== 'boolean') bad('usesMnemonicPassword must be boolean');
  if (!isTime(o['sequence'])) bad('sequence must be a positive safe integer');
  if (o['journalCoverage'] !== 'complete' && o['journalCoverage'] !== 'lost') bad('journal coverage is invalid');
  const chainsIn = boundedArray(o['chains'], MAX_INVENTORY_CHAINS, 'INVENTORY_MALFORMED', 'chains');
  if (chainsIn.length === 0) bad('inventory must list at least one chain');
  const chains = chainsIn.map(chainRecord).sort((a, b) => cmp(a.chainId, b.chainId));
  for (let k = 1; k < chains.length; k++) if (chains[k]!.chainId === chains[k - 1]!.chainId) bad('duplicate chain record');
  const ids = new Set(chains.map((c) => c.chainId));
  const intents = boundedArray(o['intents'], MAX_INVENTORY_INTENTS, 'INVENTORY_MALFORMED', 'intents').map((v) => intentRecord(v, ids))
    .sort((a, b) => cmp(a.intentDigest, b.intentDigest));
  for (let k = 1; k < intents.length; k++) if (intents[k]!.intentDigest === intents[k - 1]!.intentDigest) bad('duplicate intent');
  return Object.freeze({
    backupVersion: INVENTORY_VERSION, walletFingerprint: o['walletFingerprint'], derivationIndex: o['derivationIndex'],
    usesMnemonicPassword: o['usesMnemonicPassword'], sequence: o['sequence'], journalCoverage: o['journalCoverage'],
    chains: Object.freeze(chains), intents: Object.freeze(intents),
  });
}

/** Canonical body: fixed key order, sorted arrays, integers and restricted-alphabet strings only (no escaping occurs). */
function canonicalBody(inv: RailgunRecoveryInventory): string {
  return JSON.stringify({
    walletFingerprint: inv.walletFingerprint, derivationIndex: inv.derivationIndex, usesMnemonicPassword: inv.usesMnemonicPassword,
    sequence: inv.sequence, journalCoverage: inv.journalCoverage,
    chains: inv.chains.map((c) => ({ chainId: c.chainId, creationBlock: c.creationBlock, lastFullScanBlock: c.lastFullScanBlock, lastFullScanAt: c.lastFullScanAt, lastActivityBlock: c.lastActivityBlock })),
    intents: inv.intents.map((i) => ({
      intentDigest: i.intentDigest, chainId: i.chainId, state: i.state, everSubmitted: i.everSubmitted, txHash: i.txHash,
      nullifiers: i.nullifiers.map((n) => ({ treeNumber: n.treeNumber, nullifier: n.nullifier })), includedBlock: i.includedBlock,
    })),
  });
}

/**
 * Encodes to the v1 envelope (`<tag>/v1`, SHA-256 digest line, canonical JSON body). The digest detects corruption and
 * accidental edits; it is not authentication (anyone can recompute it). Authenticity and confidentiality come from the
 * encrypted vault or journal that stores these bytes.
 */
export async function encodeInventory(inventory: RailgunRecoveryInventory, subtle: DigestPort | null = defaultSubtle()): Promise<Uint8Array> {
  const { backupVersion, ...rest } = (typeof inventory === 'object' && inventory !== null ? inventory : {}) as Partial<RailgunRecoveryInventory>;
  if (backupVersion !== INVENTORY_VERSION) bad('inventory backupVersion must be 1');
  return encodeEnvelope(INVENTORY_FORMAT_TAG, INVENTORY_VERSION, canonicalBody(buildInventory(rest as InventoryInput)), subtle);
}

/**
 * Strict decoder: header and version first (unknown version refused without parsing), then the integrity digest, then
 * the body, which must re-encode to exactly the same bytes (no duplicate keys, whitespace, reordering or extras).
 * @throws RailgunRecoveryError INVENTORY_VERSION_UNSUPPORTED, INVENTORY_INTEGRITY, INVENTORY_MALFORMED, DIGEST_UNAVAILABLE;
 *   SettlementError MAINNET_REFUSED / CHAIN_NOT_ALLOWED.
 */
export async function decodeInventory(raw: Uint8Array, subtle: DigestPort | null = defaultSubtle()): Promise<VerifiedRailgunInventory> {
  if (raw instanceof Uint8Array && raw.length > MAX_INVENTORY_BYTES) bad('inventory is too large');
  const body = await decodeEnvelope(raw, INVENTORY_FORMAT_TAG, INVENTORY_VERSION, subtle, {
    malformed: 'INVENTORY_MALFORMED', integrity: 'INVENTORY_INTEGRITY', version: 'INVENTORY_VERSION_UNSUPPORTED',
  });
  const inv = buildInventory(parseJson(body, 'INVENTORY_MALFORMED') as InventoryInput);
  if (canonicalBody(inv) !== body) bad('inventory body is not in canonical form');
  verifiedSet.add(inv);
  return inv as VerifiedRailgunInventory;
}

export type CompletenessFlag = { readonly chainId: number; readonly flag: 'creation-block-missing' | 'creation-block-after-activity' | 'scan-start-unknown' };

export interface ScanPlanEntry {
  readonly chainId: number;
  readonly startBlock: number;
  readonly source: 'creation-block' | 'deployment-block';
  /** Highest known activity (chain record or included intents); a full scan must reach at least this block. */
  readonly lastActivityBlock: number | null;
}

export interface CompletenessReport {
  readonly complete: boolean;
  readonly journalLost: boolean;
  /** Journal intents in submitted/included (or an unknown state) missing from the inventory. */
  readonly missingIntents: readonly string[];
  /** Inventory intents that may be on chain but have neither tx hash nor nullifiers. */
  readonly unreconcilable: readonly string[];
  readonly flags: readonly CompletenessFlag[];
  readonly scanPlan: readonly ScanPlanEntry[];
}

/** Minimal journal view: `SettlementGuard.open()` records map to this (`record.intentDigest`, `record.state`). */
export interface JournalView {
  readonly intentDigest: string;
  readonly state: SettlementState;
}

/** Highest known activity block for a chain: chain record and included blocks of its intents. */
export function effectiveLastActivity(inv: RailgunRecoveryInventory, chainId: number): number | null {
  let max = inv.chains.find((c) => c.chainId === chainId)?.lastActivityBlock ?? null;
  for (const i of inv.intents) if (i.chainId === chainId && i.includedBlock !== null && (max === null || i.includedBlock > max)) max = i.includedBlock;
  return max;
}

function deploymentTable(v: unknown): Readonly<Record<number, number>> {
  if (typeof v !== 'object' || v === null) return recoveryFail('INVENTORY_MALFORMED', 'deployment block table must be an object');
  for (const [k, b] of Object.entries(v)) if (!/^[1-9][0-9]{0,15}$/.test(k) || !isBlock(b)) recoveryFail('INVENTORY_MALFORMED', 'deployment block table is invalid');
  return v as Readonly<Record<number, number>>;
}

/**
 * Completeness of a (decoded or built) inventory against the live journal view.
 *
 * - Missing creation block: scan from the RAILGUN deployment block, flagged, not blocking.
 * - Creation block after known activity: it would skip notes, so it is ignored (deployment block), flagged.
 * - No creation block and no known deployment block: incomplete (`scan-start-unknown`).
 * - Journal intent in submitted/included/unknown state absent from the inventory: incomplete.
 * - Inventory intent in submitted/included without tx hash or nullifiers: incomplete (cannot reconcile).
 * - Journal lost: incomplete.
 * @throws RailgunRecoveryError INVENTORY_MALFORMED for malformed arguments.
 */
export function checkInventoryCompleteness(
  inventory: RailgunRecoveryInventory,
  opts: { readonly journal: readonly JournalView[]; readonly deploymentBlocks?: Readonly<Record<number, number>> },
): CompletenessReport {
  const shape = inventory as { chains?: unknown; intents?: unknown } | null;
  if (typeof shape !== 'object' || shape === null || !Array.isArray(shape.chains) || !Array.isArray(shape.intents)) bad('inventory is missing');
  const journal = boundedArray((opts as { journal?: unknown } | null)?.journal, 4096, 'INVENTORY_MALFORMED', 'journal view');
  const deployments = deploymentTable(opts.deploymentBlocks ?? RAILGUN_DEPLOYMENT_BLOCKS);
  const known = new Set(inventory.intents.map((i) => i.intentDigest));
  const missingIntents: string[] = [];
  for (const j of journal) {
    const r = j as Partial<JournalView> | null;
    if (typeof r !== 'object' || r === null || typeof r.intentDigest !== 'string' || !DIGEST_RE.test(r.intentDigest)) bad('journal view entry is malformed');
    const mayBeOnChain = !SETTLEMENT_STATES.includes(r.state as SettlementState) || MAY_BE_ON_CHAIN.includes(r.state as SettlementState);
    if (mayBeOnChain && !known.has(r.intentDigest)) missingIntents.push(r.intentDigest);
  }
  const unreconcilable = inventory.intents.filter((i) => MAY_BE_ON_CHAIN.includes(i.state) && i.txHash === null && i.nullifiers.length === 0).map((i) => i.intentDigest);
  const flags: CompletenessFlag[] = [];
  const scanPlan: ScanPlanEntry[] = [];
  for (const c of inventory.chains) {
    const activity = effectiveLastActivity(inventory, c.chainId);
    const deployment = Object.hasOwn(deployments, c.chainId) ? deployments[c.chainId] : undefined;
    if (c.creationBlock !== null && (activity === null || c.creationBlock <= activity)) {
      scanPlan.push(Object.freeze({ chainId: c.chainId, startBlock: c.creationBlock, source: 'creation-block', lastActivityBlock: activity }));
      continue;
    }
    if (deployment === undefined) {
      flags.push(Object.freeze({ chainId: c.chainId, flag: 'scan-start-unknown' }));
      continue;
    }
    flags.push(Object.freeze({ chainId: c.chainId, flag: c.creationBlock === null ? 'creation-block-missing' : 'creation-block-after-activity' }));
    scanPlan.push(Object.freeze({ chainId: c.chainId, startBlock: deployment, source: 'deployment-block', lastActivityBlock: activity }));
  }
  const journalLost = inventory.journalCoverage !== 'complete';
  return Object.freeze({
    complete: !journalLost && missingIntents.length === 0 && unreconcilable.length === 0 && scanPlan.length === inventory.chains.length,
    journalLost, missingIntents: Object.freeze(missingIntents), unreconcilable: Object.freeze(unreconcilable), flags: Object.freeze(flags), scanPlan: Object.freeze(scanPlan),
  });
}
