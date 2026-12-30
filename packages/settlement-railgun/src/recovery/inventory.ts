import {
  ON_CHAIN_PENDING_STATES, PRE_SUBMISSION_STATES, SETTLEMENT_STATES, assertChainAllowed, lifecycleInvariantViolation, type DigestPort, type SettlementState,
} from '@ghostpay/settlement-provider';
import {
  DIGEST_RE, boundedArray, decodeEnvelope, defaultSubtle, encodeEnvelope, exactRecord, isBlock, isTime, parseJson, sha256Text, shapeRecord,
} from './codec.js';
import { recoveryFail } from './errors.js';
import { RAILGUN_DEPLOYMENT_BLOCKS } from './requirements.js';

export const INVENTORY_FORMAT_TAG = 'ghostpay.railgun-recovery-inventory';
export const INVENTORY_VERSION = 1;
export const MAX_INVENTORY_BYTES = 1 << 20;
export const MAX_INVENTORY_CHAINS = 8;
export const MAX_INVENTORY_INTENTS = 512;
export const MAX_NULLIFIERS_PER_INTENT = 64;
/** Transactions recorded per intent (a deposit records approve + shield; a spend one transact). */
export const MAX_TX_DIGESTS_PER_INTENT = 4;
const FINGERPRINT_TAG = 'ghostpay.railgun-wallet-fingerprint/v1';
/** bech32m data alphabet; RAILGUN addresses are `0zk` + `1` + 123 data characters = 127 (engine ADDRESS_LENGTH_LIMIT). */
const ZK_ADDRESS_RE = /^0zk1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{123}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/;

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
  /**
   * R1 (W1c D2, RG-REC-04): lowest block with known wallet activity on this chain (shield, transfer, unshield, received
   * note), at or below `lastActivityBlock`. The creation block is used as scan start only when it is at or below this
   * block (and every included intent); `null` or omitted = unknown, so the scan starts at the deployment block.
   */
  readonly firstActivityBlock?: number | null;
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
  /**
   * R1 (W6-03, W1c D3): keccak256 of each transaction's calldata the provider produced for this intent (the journal
   * payload's `txKeccak`), 0x + 64 lowercase hex, at most {@link MAX_TX_DIGESTS_PER_INTENT}. A receipt is attributed
   * to the intent only if its transaction's calldata hashes to one of these. Omitted or empty: never attributed.
   */
  readonly txKeccak?: readonly string[];
  /**
   * R1 (RG-REC-06): deposits only, the shield note public key (journal payload `npk`), 0x + 64 lowercase hex. A
   * deposit is confirmed only by a proxy `Shield` event carrying a commitment with this npk. `null` for spends.
   */
  readonly npk?: string | null;
  /**
   * AB2-R3-02: `true` when the user gave this spend up knowing that a final transaction spent its notes and that it may be
   * this payment (provider `acknowledgePossiblyPaid`). Kept only while the intent is `abandoned`. A restore then does not ask
   * again. Omitted otherwise.
   */
  readonly possiblyPaid?: true;
  /**
   * C2V2-01: `true` when an accepted journal loss made this intent `abandoned` although no inventory had seen it submitted. It
   * is watched all the same, because it may have been submitted after the last export. If that journal is readable again
   * and says that it never was, the journal is right. Kept only while the intent is `abandoned`. Omitted otherwise.
   */
  readonly neverSeenSubmitted?: true;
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
  /**
   * R1 (RG-REC-01): number of records in the live intent journal (released ones included) when this inventory was
   * written. Journal records are never deleted, so a live journal holding fewer is lost or replaced. `null` or
   * omitted = not recorded (no count check).
   */
  readonly journalRecordCount?: number | null;
  /**
   * R2 (REG-2): the user accepted that the journal behind a `lost` coverage is gone. Written only by a restore run with
   * `journalLossAcknowledged`. Coverage stays `lost`; the spend gate passes it only under
   * `SpendSafeguardPolicy.allowAcceptedJournalLoss`. `null` or omitted = not accepted.
   */
  readonly journalLossAcceptance?: JournalLossAcceptance | null;
}

/** R2 (REG-2): record of an accepted journal loss. `journalRecordCount` then counts the records of the new journal. */
export interface JournalLossAcceptance {
  /** Unix seconds. */
  readonly acceptedAt: number;
  /**
   * Inventory intents that only the lost journal held, sorted: final ones, and ones abandoned after submission that
   * stay watched. An intent that may be on chain can never be listed.
   */
  readonly intents: readonly string[];
}

/** Input of {@link buildInventory}: the R1 and R2 fields are optional and default to `null` / `[]` (their conservative values). */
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

const nb = (x: unknown): x is number | null => x === null || isBlock(x);

function chainRecord(v: unknown): InventoryChain {
  const c = shapeRecord(v, ['chainId', 'creationBlock', 'lastFullScanBlock', 'lastFullScanAt', 'lastActivityBlock'], ['firstActivityBlock'], 'INVENTORY_MALFORMED', 'chain record');
  const chainId = assertChainAllowed(c['chainId']);
  const first = c['firstActivityBlock'] ?? null;
  if (!nb(c['creationBlock']) || !nb(c['lastFullScanBlock']) || !nb(c['lastActivityBlock']) || !nb(first) || !(c['lastFullScanAt'] === null || isTime(c['lastFullScanAt']))) {
    return bad('chain record has an invalid block or time');
  }
  if ((c['lastFullScanBlock'] === null) !== (c['lastFullScanAt'] === null)) bad('last full scan block and time must be recorded together');
  if (first !== null && (c['lastActivityBlock'] === null || first > c['lastActivityBlock'])) bad('first activity block must be at or below the last activity block');
  return Object.freeze({
    chainId, creationBlock: c['creationBlock'], firstActivityBlock: first, lastFullScanBlock: c['lastFullScanBlock'], lastFullScanAt: c['lastFullScanAt'], lastActivityBlock: c['lastActivityBlock'],
  });
}

function nullifierRef(v: unknown): NullifierRef {
  const n = exactRecord(v, ['treeNumber', 'nullifier'], 'INVENTORY_MALFORMED', 'nullifier');
  if (!isBlock(n['treeNumber']) || n['treeNumber'] > 65_535 || typeof n['nullifier'] !== 'string' || !HASH_RE.test(n['nullifier'])) return bad('nullifier is invalid');
  return Object.freeze({ treeNumber: n['treeNumber'], nullifier: n['nullifier'] });
}

function intentRecord(v: unknown, chainIds: ReadonlySet<number>): InventoryIntent {
  const i = shapeRecord(v, ['intentDigest', 'chainId', 'state', 'everSubmitted', 'txHash', 'nullifiers', 'includedBlock'], ['txKeccak', 'npk', 'possiblyPaid', 'neverSeenSubmitted'], 'INVENTORY_MALFORMED', 'intent');
  if (typeof i['intentDigest'] !== 'string' || !DIGEST_RE.test(i['intentDigest'])) bad('intent digest is invalid');
  if (typeof i['chainId'] !== 'number' || !chainIds.has(i['chainId'])) bad('intent names a chain the inventory does not list');
  const state = i['state'] as SettlementState;
  if (!SETTLEMENT_STATES.includes(state) || typeof i['everSubmitted'] !== 'boolean') bad('intent state is invalid');
  // settlement-provider R1 invariants: an intent abandoned after submission keeps everSubmitted (watched, W6-04).
  if (lifecycleInvariantViolation({ state, everSubmitted: i['everSubmitted'] }) !== null) bad('intent state contradicts everSubmitted');
  if (!(i['txHash'] === null || (typeof i['txHash'] === 'string' && HASH_RE.test(i['txHash'])))) bad('intent tx hash is invalid');
  if (!(i['includedBlock'] === null || isBlock(i['includedBlock']))) bad('intent included block is invalid');
  if (i['includedBlock'] !== null && i['everSubmitted'] !== true) bad('an intent never submitted cannot have an included block');
  const nullifiers = boundedArray(i['nullifiers'], MAX_NULLIFIERS_PER_INTENT, 'INVENTORY_MALFORMED', 'nullifiers').map(nullifierRef)
    .sort((a, b) => cmp(a.treeNumber, b.treeNumber) || cmp(a.nullifier, b.nullifier));
  for (let k = 1; k < nullifiers.length; k++) {
    if (nullifiers[k]!.treeNumber === nullifiers[k - 1]!.treeNumber && nullifiers[k]!.nullifier === nullifiers[k - 1]!.nullifier) bad('duplicate nullifier');
  }
  const txKeccak = boundedArray(i['txKeccak'] ?? [], MAX_TX_DIGESTS_PER_INTENT, 'INVENTORY_MALFORMED', 'tx digests').map((x) => {
    if (typeof x !== 'string' || !HASH_RE.test(x)) bad('intent tx digest is invalid');
    return x;
  }).sort(cmp);
  for (let k = 1; k < txKeccak.length; k++) if (txKeccak[k] === txKeccak[k - 1]) bad('duplicate tx digest');
  const npk = i['npk'] ?? null;
  if (!(npk === null || (typeof npk === 'string' && HASH_RE.test(npk)))) bad('intent note public key is invalid');
  if (npk !== null && nullifiers.length > 0) bad('a deposit (npk) has no nullifiers');
  if (!(i['possiblyPaid'] === undefined || (i['possiblyPaid'] === true && nullifiers.length > 0))) bad('only a spend can be marked as possibly paid');
  if (!(i['neverSeenSubmitted'] === undefined || i['neverSeenSubmitted'] === true)) bad('an intent mark must be true or omitted');
  const marks = state === 'abandoned' && i['everSubmitted']; // both marks end with that state
  return Object.freeze({
    intentDigest: i['intentDigest'], chainId: i['chainId'], state, everSubmitted: i['everSubmitted'],
    txHash: i['txHash'], nullifiers: Object.freeze(nullifiers), includedBlock: i['includedBlock'], txKeccak: Object.freeze(txKeccak), npk,
    ...(marks && i['possiblyPaid'] === true ? { possiblyPaid: true as const } : {}), ...(marks && i['neverSeenSubmitted'] === true ? { neverSeenSubmitted: true as const } : {}),
  });
}

function lossAcceptance(v: unknown, coverage: unknown, intents: readonly InventoryIntent[]): JournalLossAcceptance | null {
  if (v === undefined || v === null) return null;
  const a = exactRecord(v, ['acceptedAt', 'intents'], 'INVENTORY_MALFORMED', 'journal loss acceptance');
  const acceptedAt = a['acceptedAt'];
  if (coverage !== 'lost' || !isTime(acceptedAt)) return bad('journal loss acceptance is invalid');
  const settled = new Set(intents.filter((i) => ['watched', 'final'].includes(intentClass(i))).map((i) => i.intentDigest));
  const digests = (boundedArray(a['intents'], MAX_INVENTORY_INTENTS, 'INVENTORY_MALFORMED', 'accepted intents') as string[]).sort(cmp);
  if (digests.some((x, k) => !settled.has(x) || x === digests[k - 1])) return bad('journal loss acceptance names an intent that is open, unknown or repeated');
  return Object.freeze({ acceptedAt, intents: Object.freeze(digests) });
}

const BODY_KEYS = ['walletFingerprint', 'derivationIndex', 'usesMnemonicPassword', 'sequence', 'journalCoverage', 'chains', 'intents'] as const;
const MAX_JOURNAL_RECORDS = 0x7fffffff;

/**
 * Validates, normalises (sorts) and freezes an inventory. The result is NOT verified: only {@link decodeInventory}
 * produces a {@link VerifiedRailgunInventory}.
 * @throws RailgunRecoveryError INVENTORY_MALFORMED; SettlementError MAINNET_REFUSED / CHAIN_NOT_ALLOWED for chains.
 */
export function buildInventory(input: InventoryInput): RailgunRecoveryInventory {
  const o = shapeRecord(input, BODY_KEYS, ['journalRecordCount', 'journalLossAcceptance'], 'INVENTORY_MALFORMED', 'inventory');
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
  const journalLossAcceptance = lossAcceptance(o['journalLossAcceptance'], o['journalCoverage'], intents);
  const journalRecordCount = o['journalRecordCount'] ?? null;
  const fromJournal = intents.length - (journalLossAcceptance?.intents.length ?? 0);
  if (!(journalRecordCount === null || (isBlock(journalRecordCount) && journalRecordCount <= MAX_JOURNAL_RECORDS && journalRecordCount >= fromJournal))) {
    bad('journal record count is invalid');
  }
  return Object.freeze({
    backupVersion: INVENTORY_VERSION, walletFingerprint: o['walletFingerprint'], derivationIndex: o['derivationIndex'],
    usesMnemonicPassword: o['usesMnemonicPassword'], sequence: o['sequence'], journalCoverage: o['journalCoverage'], journalRecordCount, journalLossAcceptance,
    chains: Object.freeze(chains), intents: Object.freeze(intents),
  });
}

/**
 * Canonical body: fixed key order, sorted arrays, integers and restricted-alphabet strings only (no escaping occurs).
 * The R1 fields (`journalRecordCount`, `firstActivityBlock`, `txKeccak`, `npk`), `journalLossAcceptance` (R2), `possiblyPaid` and `neverSeenSubmitted` (R3) are
 * written only when they hold a non-default value, so an inventory written before them keeps its exact bytes and decodes with the conservative defaults.
 */
function canonicalBody(inv: RailgunRecoveryInventory): string {
  const opt = <K extends string>(k: K, v: unknown, isDefault: boolean): Partial<Record<K, unknown>> => (isDefault ? {} : ({ [k]: v } as Record<K, unknown>));
  return JSON.stringify({
    walletFingerprint: inv.walletFingerprint, derivationIndex: inv.derivationIndex, usesMnemonicPassword: inv.usesMnemonicPassword,
    sequence: inv.sequence, journalCoverage: inv.journalCoverage, ...opt('journalRecordCount', inv.journalRecordCount, (inv.journalRecordCount ?? null) === null),
    ...opt('journalLossAcceptance', inv.journalLossAcceptance, (inv.journalLossAcceptance ?? null) === null),
    chains: inv.chains.map((c) => ({
      chainId: c.chainId, creationBlock: c.creationBlock, ...opt('firstActivityBlock', c.firstActivityBlock, (c.firstActivityBlock ?? null) === null),
      lastFullScanBlock: c.lastFullScanBlock, lastFullScanAt: c.lastFullScanAt, lastActivityBlock: c.lastActivityBlock,
    })),
    intents: inv.intents.map((i) => ({
      intentDigest: i.intentDigest, chainId: i.chainId, state: i.state, everSubmitted: i.everSubmitted, txHash: i.txHash,
      nullifiers: i.nullifiers.map((n) => ({ treeNumber: n.treeNumber, nullifier: n.nullifier })), includedBlock: i.includedBlock,
      ...opt('txKeccak', i.txKeccak, (i.txKeccak ?? []).length === 0), ...opt('npk', i.npk, (i.npk ?? null) === null),
      ...opt('possiblyPaid', true, i.possiblyPaid !== true), ...opt('neverSeenSubmitted', true, i.neverSeenSubmitted !== true),
    })),
  });
}

/** `sha256:` hex that identifies the exact content of an inventory from {@link buildInventory} (R2, RV-C2-03; not part of the public entry). */
export async function inventoryDigest(inv: RailgunRecoveryInventory, subtle: DigestPort | null): Promise<string> {
  return sha256Text(canonicalBody(inv), subtle);
}

/**
 * Encodes to the v1 envelope (`<tag>/v1`, SHA-256 digest line, canonical JSON body). The digest detects corruption and
 * accidental edits; it is not authentication (anyone can recompute it). Authenticity and confidentiality come from the
 * encrypted vault or journal that stores these bytes.
 */
export async function encodeInventory(inventory: RailgunRecoveryInventory, subtle: DigestPort | null = defaultSubtle()): Promise<Uint8Array> {
  const { backupVersion, ...rest } = (typeof inventory === 'object' && inventory !== null ? inventory : {}) as Partial<RailgunRecoveryInventory>;
  if (backupVersion !== INVENTORY_VERSION) bad('inventory backupVersion must be 1');
  const out = await encodeEnvelope(INVENTORY_FORMAT_TAG, INVENTORY_VERSION, canonicalBody(buildInventory(rest as InventoryInput)), subtle);
  // R1 (RG-INFO-01): never write an export that decodeInventory would refuse. Prune terminal intents to fit.
  if (out.length > MAX_INVENTORY_BYTES) bad('inventory is too large');
  return out;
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

export type CompletenessFlag = {
  readonly chainId: number;
  readonly flag: 'creation-block-missing' | 'creation-block-after-activity' | 'first-activity-unknown' | 'scan-start-unknown';
};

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
  /** Journal intents in submitted/included/watched-abandoned (or an unknown or inconsistent state) missing from the inventory. */
  readonly missingIntents: readonly string[];
  /** Inventory intents that may be on chain but have no tx hash, no nullifiers and no note public key. */
  readonly unreconcilable: readonly string[];
  readonly flags: readonly CompletenessFlag[];
  readonly scanPlan: readonly ScanPlanEntry[];
  /**
   * R1 (RG-REC-01): inventory intents that are not final (before submission, may be on chain, or watched) but that
   * the journal view does not list: the journal was lost or replaced, or the inventory is stale. Never complete.
   */
  readonly unknownToJournal: readonly string[];
  /** R1 (RG-REC-01): the inventory recorded a journal record count and the live count is missing or lower. */
  readonly journalBehind: boolean;
  /** R1 (W6-04): intents abandoned after submission (inventory or journal). Not blocking; keep reconciling them. */
  readonly watched: readonly string[];
}

/**
 * Minimal journal view: `SettlementGuard.open()` records map to this (`record.intentDigest`, `record.state`,
 * `record.everSubmitted`). Pass `everSubmitted` when known (R1): an `abandoned` view without it counts as watched.
 */
export interface JournalView {
  readonly intentDigest: string;
  readonly state: SettlementState;
  readonly everSubmitted?: boolean;
}

/** Intent classes used by completeness, the spend gate and restore. */
export type IntentClass = 'before-submission' | 'may-be-on-chain' | 'watched' | 'final';

/**
 * Class of a journal view or inventory intent: an unknown state or an inconsistent (state, everSubmitted) pair may be
 * on chain (fail closed); `abandoned` after submission, or with unknown `everSubmitted`, is watched.
 */
export function intentClass(v: { readonly state: unknown; readonly everSubmitted?: unknown }): IntentClass {
  const state = v.state as SettlementState;
  if (!SETTLEMENT_STATES.includes(state)) return 'may-be-on-chain';
  if (v.everSubmitted !== undefined && lifecycleInvariantViolation({ state, everSubmitted: v.everSubmitted }) !== null) return 'may-be-on-chain';
  if (ON_CHAIN_PENDING_STATES.includes(state)) return 'may-be-on-chain';
  if (state === 'abandoned') return v.everSubmitted === false ? 'final' : 'watched';
  if (PRE_SUBMISSION_STATES.includes(state)) return 'before-submission';
  return 'final';
}

/** Highest known activity block for a chain: chain record and included blocks of its intents. */
export function effectiveLastActivity(inv: RailgunRecoveryInventory, chainId: number): number | null {
  let max = inv.chains.find((c) => c.chainId === chainId)?.lastActivityBlock ?? null;
  for (const i of inv.intents) if (i.chainId === chainId && i.includedBlock !== null && (max === null || i.includedBlock > max)) max = i.includedBlock;
  return max;
}

/** R1 (W1c D2): lowest known activity block for a chain: the chain record's `firstActivityBlock` and included blocks of its intents. */
export function effectiveFirstActivity(inv: RailgunRecoveryInventory, chainId: number): number | null {
  let min = inv.chains.find((c) => c.chainId === chainId)?.firstActivityBlock ?? null;
  for (const i of inv.intents) if (i.chainId === chainId && i.includedBlock !== null && (min === null || i.includedBlock < min)) min = i.includedBlock;
  return min;
}

/** Validated copy of a deployment block table, `RAILGUN_DEPLOYMENT_BLOCKS` when omitted (shared inside this module; not part of the public entry). */
export function deploymentTable(v: unknown): Readonly<Record<number, number>> {
  if (v === undefined || v === null) return RAILGUN_DEPLOYMENT_BLOCKS;
  if (typeof v !== 'object') return recoveryFail('INVENTORY_MALFORMED', 'deployment block table must be an object');
  const entries = Object.entries(v) as [string, unknown][];
  for (const [k, b] of entries) if (!/^[1-9][0-9]{0,15}$/.test(k) || !isBlock(b)) recoveryFail('INVENTORY_MALFORMED', 'deployment block table is invalid');
  return Object.freeze(Object.fromEntries(entries) as Record<number, number>);
}

/** Largest journal view accepted (bounds work on hostile input). */
export const MAX_JOURNAL_VIEW = 1 << 16;

/** @returns A validated copy of a journal view list. @throws RailgunRecoveryError INVENTORY_MALFORMED. */
export function checkJournalView(v: unknown): readonly JournalView[] {
  return boundedArray(v, MAX_JOURNAL_VIEW, 'INVENTORY_MALFORMED', 'journal view').map((j) => {
    if (typeof j !== 'object' || j === null) return bad('journal view entry is malformed');
    const { intentDigest, state, everSubmitted } = j as Partial<JournalView>;
    if (typeof intentDigest !== 'string' || !DIGEST_RE.test(intentDigest) || !(everSubmitted === undefined || typeof everSubmitted === 'boolean')) return bad('journal view entry is malformed');
    return Object.freeze({ intentDigest, state: state as SettlementState, ...(everSubmitted === undefined ? {} : { everSubmitted }) });
  });
}

/**
 * Completeness of a (decoded or built) inventory against the live journal view.
 *
 * - Scan start (R1, W1c D2): the creation block only when it is at or below the first known activity and a
 *   `firstActivityBlock` is recorded; otherwise the RAILGUN deployment block, flagged (`creation-block-missing`,
 *   `creation-block-after-activity`, `first-activity-unknown`), not blocking.
 * - No usable creation block and no known deployment block: incomplete (`scan-start-unknown`).
 * - Journal intent that may be on chain or is watched, absent from the inventory: incomplete (`missingIntents`).
 * - Inventory intent that is not final, absent from the journal (R1, RG-REC-01): incomplete (`unknownToJournal`).
 * - Inventory intent that may be on chain without tx hash, nullifiers or npk: incomplete (cannot reconcile).
 * - Journal lost, or (R1) fewer live journal records than the inventory recorded: incomplete.
 * @param opts.journal Every unreleased record (`SettlementGuard.open()`), or every record (`IntentJournalPort.list()`).
 * @param opts.journalRecordCount Live journal record count (`IntentJournalPort.list().length`); required when the
 *   inventory recorded one.
 * @param opts.allowAcceptedJournalLoss R2 (REG-2): true treats a journal loss the user accepted as not lost, and does not
 *   expect the accepted intents in the journal. Every other condition still applies. Default false.
 * @throws RailgunRecoveryError INVENTORY_MALFORMED for malformed arguments.
 */
export function checkInventoryCompleteness(
  inventory: RailgunRecoveryInventory,
  opts: { readonly journal: readonly JournalView[]; readonly deploymentBlocks?: Readonly<Record<number, number>>; readonly journalRecordCount?: number; readonly allowAcceptedJournalLoss?: boolean },
): CompletenessReport {
  const shape = inventory as { chains?: unknown; intents?: unknown } | null;
  if (typeof shape !== 'object' || shape === null || !Array.isArray(shape.chains) || !Array.isArray(shape.intents)) bad('inventory is missing');
  const journal = checkJournalView((opts as { journal?: unknown } | null)?.journal);
  const deployments = deploymentTable(opts.deploymentBlocks);
  const liveCount = opts.journalRecordCount;
  if (!(liveCount === undefined || (isBlock(liveCount) && liveCount <= MAX_JOURNAL_RECORDS))) bad('journal record count is invalid');
  const known = new Set(inventory.intents.map((i) => i.intentDigest));
  const inJournal = new Set(journal.map((j) => j.intentDigest));
  const watched = new Set<string>();
  const missingIntents: string[] = [];
  for (const j of journal) {
    const k = intentClass(j);
    if (k === 'watched') watched.add(j.intentDigest);
    if ((k === 'may-be-on-chain' || k === 'watched') && !known.has(j.intentDigest)) missingIntents.push(j.intentDigest);
  }
  const acceptance = opts.allowAcceptedJournalLoss === true ? inventory.journalLossAcceptance ?? null : null;
  const unknownToJournal: string[] = [];
  for (const i of inventory.intents) {
    const k = intentClass(i);
    if (k === 'watched') watched.add(i.intentDigest);
    if (k !== 'final' && !inJournal.has(i.intentDigest) && acceptance?.intents.includes(i.intentDigest) !== true) unknownToJournal.push(i.intentDigest);
  }
  const unreconcilable = inventory.intents
    .filter((i) => intentClass(i) === 'may-be-on-chain' && i.txHash === null && i.nullifiers.length === 0 && (i.npk ?? null) === null).map((i) => i.intentDigest);
  const flags: CompletenessFlag[] = [];
  const scanPlan: ScanPlanEntry[] = [];
  for (const c of inventory.chains) {
    const activity = effectiveLastActivity(inventory, c.chainId);
    const first = effectiveFirstActivity(inventory, c.chainId);
    const recordedFirst = c.firstActivityBlock ?? null;
    const deployment = Object.hasOwn(deployments, c.chainId) ? deployments[c.chainId] : undefined;
    if (c.creationBlock !== null && recordedFirst !== null && first !== null && c.creationBlock <= first) {
      scanPlan.push(Object.freeze({ chainId: c.chainId, startBlock: c.creationBlock, source: 'creation-block', lastActivityBlock: activity }));
      continue;
    }
    if (deployment === undefined) {
      flags.push(Object.freeze({ chainId: c.chainId, flag: 'scan-start-unknown' }));
      continue;
    }
    const flag = c.creationBlock === null ? 'creation-block-missing' : first !== null && c.creationBlock > first ? 'creation-block-after-activity' : 'first-activity-unknown';
    flags.push(Object.freeze({ chainId: c.chainId, flag }));
    scanPlan.push(Object.freeze({ chainId: c.chainId, startBlock: deployment, source: 'deployment-block', lastActivityBlock: activity }));
  }
  const journalLost = inventory.journalCoverage !== 'complete' && acceptance === null;
  const recorded = inventory.journalRecordCount ?? null;
  const journalBehind = recorded !== null && (liveCount === undefined || liveCount < recorded);
  return Object.freeze({
    complete: !journalLost && !journalBehind && missingIntents.length === 0 && unknownToJournal.length === 0 && unreconcilable.length === 0 &&
      scanPlan.length === inventory.chains.length,
    journalLost, missingIntents: Object.freeze(missingIntents), unreconcilable: Object.freeze(unreconcilable), flags: Object.freeze(flags), scanPlan: Object.freeze(scanPlan),
    unknownToJournal: Object.freeze(unknownToJournal), journalBehind, watched: Object.freeze([...watched].sort()),
  });
}
