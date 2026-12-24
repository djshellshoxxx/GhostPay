import { fail } from './errors.js';
import { isRecord, readOwnProp, requireOwnProp, snapshotArray } from './guards.js';

/** Input script types BIP-352 allows for shared-secret derivation. */
export type InputType = 'p2tr' | 'p2wpkh' | 'p2sh-p2wpkh' | 'p2pkh';

/** All input types, in BIP-352 order. */
export const ALL_INPUT_TYPES: readonly InputType[] = Object.freeze([
  'p2tr',
  'p2wpkh',
  'p2sh-p2wpkh',
  'p2pkh',
]);

/** Verification state of a chain's parameters. */
export type ChainStatus = 'verified-feasible' | 'research-only';

/** Pluggable per-chain parameters of the BIP-352 engine. */
export interface ChainParams {
  /** Stable id, used as adapter `chainId`, for example `btc-mainnet`, `ltc-testnet`. */
  readonly id: string;
  readonly name: string;
  /** Bech32m human-readable part of the silent payment address (lowercase). */
  readonly spHrp: string;
  /** BIP-44 / SLIP-44 coin type (used for the BIP-352 key paths). */
  readonly coinType: number;
  /** Input types whose keys feed the shared secret on this chain. */
  readonly eligibleInputTypes: readonly InputType[];
  /** True when the chain has SegWit (BIP-141) on its live network. */
  readonly segwit: boolean;
  readonly status: ChainStatus;
  /** Mainnet (real value) or a test network. */
  readonly network: 'mainnet' | 'testnet';
  /**
   * True when `spHrp` is NOT a standardised, registered HRP. Experimental mainnet params are
   * refused for any funds-handling operation (sender outputs, payment requests).
   */
  readonly experimental: boolean;
  /** Human-readable provenance and caveats. */
  readonly notes: string;
}

const HRP_RE = /^[a-z0-9]{1,20}$/;
const VALID_INPUT_TYPES: ReadonlySet<string> = new Set<string>(['p2tr', 'p2wpkh', 'p2sh-p2wpkh', 'p2pkh']);
const SEGWIT_ONLY_TYPES: ReadonlySet<string> = new Set<string>(['p2tr', 'p2wpkh', 'p2sh-p2wpkh']);
const RESERVED_EXPERIMENTAL_HRPS: ReadonlySet<string> = new Set<string>([
  'ltcsp',
  'tltcsp',
  'dogesp',
  'bchsp',
]);
const RESERVED_EXPERIMENTAL_IDS: ReadonlySet<string> = new Set<string>([
  'ltc-mainnet',
  'ltc-testnet',
  'doge-mainnet',
  'bch-mainnet',
]);
const FROZEN_PARAMS = new WeakSet<ChainParams>();

function isReservedExperimental(id: string, spHrp: string): boolean {
  return RESERVED_EXPERIMENTAL_HRPS.has(spHrp) || RESERVED_EXPERIMENTAL_IDS.has(id);
}

function snapshotChainParamsCore(p: unknown, allowReservedExperimentalFalse: boolean): ChainParams {
  if (!isRecord(p)) return fail('INVALID_PARAMS');
  if (FROZEN_PARAMS.has(p as unknown as ChainParams)) return p as unknown as ChainParams;

  const id = requireOwnProp(p, 'id', 'INVALID_PARAMS');
  const name = requireOwnProp(p, 'name', 'INVALID_PARAMS');
  const spHrp = requireOwnProp(p, 'spHrp', 'INVALID_PARAMS');
  const coinType = requireOwnProp(p, 'coinType', 'INVALID_PARAMS');
  const rawTypes = requireOwnProp(p, 'eligibleInputTypes', 'INVALID_PARAMS');
  const segwit = requireOwnProp(p, 'segwit', 'INVALID_PARAMS');
  const status = requireOwnProp(p, 'status', 'INVALID_PARAMS');
  const network = requireOwnProp(p, 'network', 'INVALID_PARAMS');
  const experimental = requireOwnProp(p, 'experimental', 'INVALID_PARAMS');
  const notes = requireOwnProp(p, 'notes', 'INVALID_PARAMS');

  if (typeof id !== 'string' || id.trim().length === 0) return fail('INVALID_PARAMS');
  if (typeof name !== 'string' || name.trim().length === 0) return fail('INVALID_PARAMS');
  if (typeof spHrp !== 'string' || spHrp.length < 1 || spHrp.length > 20 || !HRP_RE.test(spHrp)) {
    return fail('INVALID_PARAMS');
  }
  if (typeof coinType !== 'number' || !Number.isInteger(coinType) || coinType < 0 || coinType > 0x7fffffff) {
    return fail('INVALID_PARAMS');
  }
  if (typeof segwit !== 'boolean') return fail('INVALID_PARAMS');
  if (network !== 'mainnet' && network !== 'testnet') return fail('INVALID_PARAMS');
  if (status !== 'verified-feasible' && status !== 'research-only') return fail('INVALID_PARAMS');
  if (typeof experimental !== 'boolean') return fail('INVALID_PARAMS');
  if (typeof notes !== 'string') return fail('INVALID_PARAMS');

  const types = snapshotArray<InputType>(
    rawTypes,
    (t) => {
      if (typeof t !== 'string' || !VALID_INPUT_TYPES.has(t)) return fail('INVALID_PARAMS');
      if (!segwit && SEGWIT_ONLY_TYPES.has(t)) return fail('INVALID_PARAMS');
      return t as InputType;
    },
    ALL_INPUT_TYPES.length,
    'INVALID_PARAMS',
  );
  if (types.length === 0) return fail('INVALID_PARAMS');
  const seen = new Set<InputType>();
  for (const t of types) {
    if (seen.has(t)) return fail('INVALID_PARAMS');
    seen.add(t);
  }
  if (experimental && (status === 'verified-feasible' || !/experimental/i.test(notes))) {
    return fail('INVALID_PARAMS');
  }
  if (!allowReservedExperimentalFalse && !experimental && isReservedExperimental(id, spHrp)) {
    return fail('INVALID_PARAMS');
  }

  const frozen: ChainParams = Object.freeze({
    id,
    name,
    spHrp,
    coinType,
    eligibleInputTypes: Object.freeze(types),
    segwit,
    status,
    network,
    experimental,
    notes,
  });
  if (!(!experimental && isReservedExperimental(id, spHrp))) {
    FROZEN_PARAMS.add(frozen);
  }
  return frozen;
}

/**
 * Validates and freezes a {@link ChainParams} (copy).
 *
 * @remarks Rules: non-empty id/name; HRP is 1-20 chars of `[a-z0-9]`; coin type is an integer in
 * [0, 2^31-1]; input types are unique members of {@link ALL_INPUT_TYPES}, non-empty; a chain
 * without SegWit cannot list `p2tr`, `p2wpkh` or `p2sh-p2wpkh`; an experimental chain must say so
 * in `notes`; `verified-feasible` is refused for experimental params; reserved experimental HRPs
 * and IDs cannot be marked `experimental: false`.
 *
 * @param p Candidate parameters.
 * @returns A frozen copy.
 * @throws {BtcFamilyError} `INVALID_PARAMS`.
 * @security Public configuration only.
 */
export function defineChainParams(p: ChainParams): ChainParams {
  return snapshotChainParamsCore(p, false);
}

/**
 * Throws `EXPERIMENTAL_CHAIN` when the params are experimental (or spoof a reserved
 * experimental HRP/ID) AND for mainnet. Fails closed with `INVALID_PARAMS` on malformed
 * or prototype-inherited params.
 *
 * @security Guard against moving real funds with a made-up address format.
 */
export function assertFundsAllowed(params: ChainParams): void {
  const snap = snapshotChainParamsCore(params, true);
  if (snap.network === 'mainnet' && (snap.experimental || isReservedExperimental(snap.id, snap.spHrp))) {
    fail('EXPERIMENTAL_CHAIN');
  }
  if (!snap.experimental && isReservedExperimental(snap.id, snap.spHrp)) {
    fail('INVALID_PARAMS');
  }
}

const NOTE_EXPERIMENTAL =
  'experimental, not standardised: no registered silent payment HRP exists for this chain.';

/** Bitcoin mainnet. HRP `sp` from BIP-352; `bc` segwit HRP confirmed in bitcoin/bitcoin chainparams. */
export const BITCOIN_MAINNET: ChainParams = defineChainParams({
  id: 'btc-mainnet',
  name: 'Bitcoin',
  spHrp: 'sp',
  coinType: 0,
  eligibleInputTypes: ['p2tr', 'p2wpkh', 'p2sh-p2wpkh', 'p2pkh'],
  segwit: true,
  status: 'verified-feasible',
  network: 'mainnet',
  experimental: false,
  notes:
    'BIP-352 reference chain. HRP and input rules from BIP-352; validated against the official test vectors.',
});

/** Bitcoin testnet3/testnet4/signet/regtest (all share HRP `tsp`; segwit HRPs differ: tb, bcrt). */
export const BITCOIN_TESTNET: ChainParams = defineChainParams({
  id: 'btc-testnet',
  name: 'Bitcoin testnet / signet / testnet4 / regtest',
  spHrp: 'tsp',
  coinType: 1,
  eligibleInputTypes: ['p2tr', 'p2wpkh', 'p2sh-p2wpkh', 'p2pkh'],
  segwit: true,
  status: 'verified-feasible',
  network: 'testnet',
  experimental: false,
  notes:
    'BIP-352 HRP `tsp` covers every Bitcoin test network; coin type 1 per SLIP-44 "Testnet (all coins)".',
});

/**
 * Litecoin mainnet. Experimental HRP. Consensus facts verified in litecoin-project/litecoin
 * chainparams.cpp: SegWit active, bech32 HRP `ltc`, coin type 2 (SLIP-44). Taproot has a BIP9
 * deployment in that file but its mainnet ACTIVATION was not verified, so `p2tr` is not listed
 * and silent payment OUTPUTS (P2TR) may not be spendable on mainnet.
 */
export const LITECOIN_MAINNET: ChainParams = defineChainParams({
  id: 'ltc-mainnet',
  name: 'Litecoin',
  spHrp: 'ltcsp',
  coinType: 2,
  eligibleInputTypes: ['p2wpkh', 'p2sh-p2wpkh', 'p2pkh'],
  segwit: true,
  status: 'research-only',
  network: 'mainnet',
  experimental: true,
  notes: `${NOTE_EXPERIMENTAL} Taproot mainnet activation not verified; p2tr inputs excluded.`,
});

/** Litecoin testnet (segwit HRP `tltc`, taproot always-active only on regtest; see mainnet note). */
export const LITECOIN_TESTNET: ChainParams = defineChainParams({
  id: 'ltc-testnet',
  name: 'Litecoin testnet',
  spHrp: 'tltcsp',
  coinType: 1,
  eligibleInputTypes: ['p2wpkh', 'p2sh-p2wpkh', 'p2pkh'],
  segwit: true,
  status: 'research-only',
  network: 'testnet',
  experimental: true,
  notes: `${NOTE_EXPERIMENTAL} Taproot testnet activation not verified; p2tr inputs excluded.`,
});

/**
 * Dogecoin mainnet. dogecoin/dogecoin chainparams.cpp defines the SegWit deployment with
 * `nTimeout = 0` ("Disabled") and has no bech32 HRP and no Taproot: only P2PKH inputs are
 * usable and P2TR outputs cannot exist, so silent payments are not deployable.
 */
export const DOGECOIN_MAINNET: ChainParams = defineChainParams({
  id: 'doge-mainnet',
  name: 'Dogecoin',
  spHrp: 'dogesp',
  coinType: 3,
  eligibleInputTypes: ['p2pkh'],
  segwit: false,
  status: 'research-only',
  network: 'mainnet',
  experimental: true,
  notes: `${NOTE_EXPERIMENTAL} No SegWit/Taproot on Dogecoin: P2TR outputs cannot be created.`,
});

/**
 * Bitcoin Cash mainnet. bitcoin-cash-node uses CashAddr (`bitcoincash`) and has no SegWit and no
 * Taproot: only P2PKH inputs are usable and P2TR outputs cannot exist.
 */
export const BITCOIN_CASH_MAINNET: ChainParams = defineChainParams({
  id: 'bch-mainnet',
  name: 'Bitcoin Cash',
  spHrp: 'bchsp',
  coinType: 145,
  eligibleInputTypes: ['p2pkh'],
  segwit: false,
  status: 'research-only',
  network: 'mainnet',
  experimental: true,
  notes: `${NOTE_EXPERIMENTAL} No SegWit/Taproot on Bitcoin Cash: P2TR outputs cannot be created.`,
});

/** All built-in chain parameters. */
export const BUILTIN_CHAINS: readonly ChainParams[] = Object.freeze([
  BITCOIN_MAINNET,
  BITCOIN_TESTNET,
  LITECOIN_MAINNET,
  LITECOIN_TESTNET,
  DOGECOIN_MAINNET,
  BITCOIN_CASH_MAINNET,
]);

function findByField(
  key: 'spHrp' | 'id',
  value: string,
  chains: readonly ChainParams[],
): ChainParams | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    if (!Array.isArray(chains)) return undefined;
    const rawLen = readOwnProp(chains, 'length');
    if (!rawLen.present || typeof rawLen.value !== 'number' || !Number.isSafeInteger(rawLen.value)) {
      return undefined;
    }
    const len = rawLen.value;
    for (const prop of Object.keys(chains)) {
      const idx = Number(prop);
      if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== prop) continue;
      const entry = readOwnProp(chains, prop);
      if (!entry.present || !isRecord(entry.value)) continue;
      const field = readOwnProp(entry.value, key);
      if (field.present && field.value === value) return entry.value as unknown as ChainParams;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Finds a built-in (or supplied) chain by its silent payment HRP. */
export function findChainByHrp(
  hrp: string,
  chains: readonly ChainParams[] = BUILTIN_CHAINS,
): ChainParams | undefined {
  return findByField('spHrp', hrp, chains);
}

/** Finds a built-in (or supplied) chain by id. */
export function findChainById(
  id: string,
  chains: readonly ChainParams[] = BUILTIN_CHAINS,
): ChainParams | undefined {
  return findByField('id', id, chains);
}
