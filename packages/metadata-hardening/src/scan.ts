import {
  assertTestnetChain,
  MetadataHardeningError,
  parseEndpoint,
  randomInt,
  requireInput,
  type RandomSource,
} from './guard.js';
import {
  copyDataArray,
  fail,
  findNonPlainMember,
  hostIdentity,
  isRecord,
  requireArray,
  requireFunction,
  requireRecord,
} from './validate.js';

/** Subset of an `eth_getLogs` filter relevant to privacy checks. */
export interface LogFilterLike {
  readonly address?: string | readonly string[];
  readonly topics?: readonly (string | readonly string[] | null)[];
  /** Range members are allowed and not inspected; any other member is refused. */
  readonly fromBlock?: string | number | bigint;
  readonly toBlock?: string | number | bigint;
  readonly blockHash?: string;
}

const MAX_USER_ADDRESSES = 100_000;
const MAX_TOPIC_SLOTS = 8;
const MAX_TOPIC_OR_LIST = 1024;
const MAX_FILTER_ADDRESSES = 1024;
/** The `eth_getLogs` filter object members (Ethereum JSON-RPC spec). */
const FILTER_KEYS_LIST = ['address', 'topics', 'fromBlock', 'toBlock', 'blockHash'] as const;
const FILTER_KEYS: ReadonlySet<string> = new Set(FILTER_KEYS_LIST);
/** Block tag or hex quantity, as `eth_getLogs` accepts. */
const BLOCK_TAG = /^(?:latest|earliest|pending|safe|finalized|0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63}))$/;
/** `0x` or `0X`: a node may accept either; an unrecognised form must never be skipped. */
const ADDRESS_HEX = /^0[xX][0-9a-fA-F]{40}$/;
const TOPIC_HEX = /^0[xX][0-9a-fA-F]{0,64}$/;

/**
 * Shortest run of an owned address, in hex digits (16 of its 20 bytes), that a topic may not carry: a copy of the
 * address truncated by up to four bytes still singles it out. Shorter fragments, and fragments split over several
 * topic values, are not recognised (documented limit).
 */
const MIN_ADDRESS_RUN = 32;
const ADDRESS_DIGITS = 40;
/**
 * Every window of {@link MIN_ADDRESS_RUN} digits of a 40-digit address holds its digits 8 to 31, so a topic carries such
 * a window only where it holds those 24 digits: the index is keyed by them.
 */
const CORE_FROM = ADDRESS_DIGITS - MIN_ADDRESS_RUN;
const CORE_TO = MIN_ADDRESS_RUN;
const CORE_LENGTH = CORE_TO - CORE_FROM;
const NON_ZERO_DIGIT = /[1-9a-f]/;

/**
 * The caller's own addresses as lowercase 40-hex strings (no `0x`), and an index of them by middle digits. A core holds
 * the address itself, or, for the unlikely case of several addresses with the same middle, the set of their windows
 * (so a hostile list cannot make a lookup cost more than nine set probes).
 */
interface OwnedAddresses {
  readonly full: ReadonlySet<string>;
  /** Built on first use, so a call that only checks `address` or other methods does not pay for it. */
  cores(): ReadonlyMap<string, string | ReadonlySet<string>>;
}

/** The windows of {@link MIN_ADDRESS_RUN} digits of an address that hold a non-zero digit. */
function addressWindows(address: string): string[] {
  const out: string[] = [];
  for (let from = 0; from + MIN_ADDRESS_RUN <= ADDRESS_DIGITS; from++) {
    const run = address.slice(from, from + MIN_ADDRESS_RUN);
    if (NON_ZERO_DIGIT.test(run)) out.push(run);
  }
  return out;
}

/** The caller's own addresses. Invalid entries are a caller bug. */
function ownedAddresses(list: unknown): OwnedAddresses {
  requireArray(list, 'addresses', MAX_USER_ADDRESSES);
  const full = new Set<string>();
  for (const a of list) {
    requireInput(typeof a === 'string' && ADDRESS_HEX.test(a), 'address must be 20-byte hex');
    full.add(a.slice(2).toLowerCase());
  }
  let cores: Map<string, string | Set<string>> | undefined;
  return {
    full,
    cores() {
      if (cores !== undefined) return cores;
      cores = new Map();
      for (const a of full) {
        const key = a.slice(CORE_FROM, CORE_TO);
        const held = cores.get(key);
        if (held === undefined) cores.set(key, a);
        else if (typeof held === 'string') cores.set(key, new Set([...addressWindows(held), ...addressWindows(a)]));
        else for (const run of addressWindows(a)) held.add(run);
      }
      return cores;
    },
  };
}

/** Topic value as 64 lowercase hex digits (short values left-padded, as an RPC would). */
function topicKey(v: string): string {
  return v.slice(2).toLowerCase().padStart(64, '0');
}

interface ParsedFilter {
  readonly addresses: readonly string[];
  readonly addressGiven: boolean;
  /** One entry per topic slot: `null` for a wildcard, otherwise the or-list. */
  readonly topics: readonly (readonly string[] | null)[];
  readonly topicsGiven: boolean;
  readonly fromBlock: string | number | bigint | undefined;
  readonly toBlock: string | number | bigint | undefined;
  readonly blockHash: string | undefined;
}

/** Copies a filter array by index; getter elements (which could answer differently later) are refused. */
function copyList(list: readonly unknown[]): unknown[] {
  const out = copyDataArray(list);
  if (out === undefined) fail('filter arrays must hold plain values');
  return out;
}

/**
 * Validates the filter shape and returns a detached copy of what was checked (each member and
 * element read exactly once); `INVALID_INPUT` for anything an `eth_getLogs` filter could not be.
 */
function readFilter(filter: unknown): ParsedFilter {
  requireRecord(filter, 'filter');
  // Only eth_getLogs members held as plain data: an unknown or inherited member (viem `args`/`event`,
  // a typo) may carry a user address this check cannot see, and a getter could return a different
  // value after the check. Both are refused, never skipped.
  if (findNonPlainMember(filter, FILTER_KEYS) !== undefined) fail('filter has a member eth_getLogs does not define');
  const { address, topics, fromBlock, toBlock, blockHash } = filter;
  let addresses: readonly string[] = [];
  let addressGiven = false;
  if (address !== undefined) {
    addressGiven = true;
    const raw = typeof address === 'string' ? [address] : address;
    requireArray(raw, 'filter address', MAX_FILTER_ADDRESSES, 'INVALID_INPUT');
    const list = copyList(raw);
    requireInput(list.every((a) => typeof a === 'string' && ADDRESS_HEX.test(a)), 'filter address must be 20-byte hex');
    addresses = list as string[];
  }
  let slots: (readonly string[] | null)[] | undefined;
  if (topics !== undefined) {
    requireArray(topics, 'filter topics', MAX_TOPIC_SLOTS, 'INVALID_INPUT');
    slots = [];
    for (const t of copyList(topics)) {
      if (t === undefined || t === null) {
        slots.push(null);
        continue;
      }
      const raw = typeof t === 'string' ? [t] : t;
      requireArray(raw, 'topic', MAX_TOPIC_OR_LIST, 'INVALID_INPUT');
      const vals = copyList(raw);
      requireInput(vals.every((v) => typeof v === 'string' && TOPIC_HEX.test(v)), 'topic must be hex of at most 32 bytes');
      slots.push(vals as string[]);
    }
  }
  for (const b of [fromBlock, toBlock]) {
    requireInput(b === undefined || (typeof b === 'string' && BLOCK_TAG.test(b)) || (typeof b === 'bigint' && b >= 0n) || (typeof b === 'number' && Number.isSafeInteger(b) && b >= 0), 'block must be a tag, hex quantity or non-negative integer');
  }
  requireInput(blockHash === undefined || (typeof blockHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(blockHash)), 'blockHash must be 32-byte hex');
  return {
    addresses,
    addressGiven,
    topics: slots ?? [],
    topicsGiven: slots !== undefined,
    fromBlock: fromBlock as string | number | bigint | undefined,
    toBlock: toBlock as string | number | bigint | undefined,
    blockHash,
  };
}

/**
 * True when any address of the parsed filter is one of `mine`, or any topic carries one at any
 * hex-digit offset (ABI-encoded, packed or hashed-preimage layouts put an address at different
 * places in a 32-byte word; a shifted or unaligned encoding puts it at an odd digit), or a run of at least
 * {@link MIN_ADDRESS_RUN} digits of one (a truncated copy).
 */
function namesOwned(f: ParsedFilter, mine: OwnedAddresses): boolean {
  if (f.addresses.some((a) => mine.full.has(a.slice(2).toLowerCase()))) return true;
  return f.topics.some((slot) => slot !== null && slot.some((v) => carriesOwnedRun(topicKey(v), mine)));
}

/**
 * True when the 64-digit `word` holds a complete owned address (25 set lookups), or a window of one that is at least
 * {@link MIN_ADDRESS_RUN} digits long and not all zeros (an address with a long zero run would otherwise refuse the zero
 * topic). The second part finds each place where the word holds the middle 24 digits of an owned address (41 map
 * lookups) and extends the match over the 8 digits on either side: such a run is the same digits at the same
 * offsets, so each match is checked at one place and nothing is skipped.
 */
function carriesOwnedRun(word: string, mine: OwnedAddresses): boolean {
  for (let off = 0; off + ADDRESS_DIGITS <= 64; off++) if (mine.full.has(word.slice(off, off + ADDRESS_DIGITS))) return true;
  const cores = mine.cores();
  for (let at = 0; at + CORE_LENGTH <= 64; at++) {
    const held = cores.get(word.slice(at, at + CORE_LENGTH));
    if (held === undefined) continue;
    if (typeof held !== 'string') {
      for (let before = 0; before <= CORE_FROM; before++) {
        const from = at - before;
        if (from >= 0 && from + MIN_ADDRESS_RUN <= 64 && held.has(word.slice(from, from + MIN_ADDRESS_RUN))) return true;
      }
      continue;
    }
    let before = 0;
    while (before < CORE_FROM && at - before > 0 && word.charCodeAt(at - before - 1) === held.charCodeAt(CORE_FROM - before - 1)) before++;
    let after = 0;
    while (after < ADDRESS_DIGITS - CORE_TO && at + CORE_LENGTH + after < 64 && word.charCodeAt(at + CORE_LENGTH + after) === held.charCodeAt(CORE_TO + after)) after++;
    if (CORE_LENGTH + before + after >= MIN_ADDRESS_RUN && NON_ZERO_DIGIT.test(held.slice(CORE_FROM - before, CORE_TO + after))) return true;
  }
  return false;
}

/**
 * MH-SCAN-1 R1: no part of the `getLogs` filter may reference a user address.
 *
 * @remarks Spec R1 names `topic2`/`topic3`; this checks every place an address can appear (the contract `address`, and
 * every topic slot, in or-lists, any case, `0x`/`0X`): the complete address at any hex-digit offset of a topic, and any
 * run of at least 32 hex digits (16 of the 20 bytes) of it, so a truncated copy is refused too. A run of zeros alone is
 * not a reason to refuse. This is a superset of the spec's two slots and of the full-address encodings: the announcer
 * is never a user address, and a random topic shares a 32-digit run with an address with probability about 2^-119, so
 * there is no false positive in practice. NOT covered: a fragment shorter than 32 digits, or one split over several
 * topic values or slots (README "Not covered"). A value that is not hex of the right size is rejected
 * (`INVALID_INPUT`), never skipped.
 *
 * @param filter The `getLogs` filter about to be sent.
 * @param userAddresses Addresses the user owns (stealth or otherwise); 20-byte hex.
 * @param strict When true any topic2/topic3 constraint is rejected.
 * @throws {MetadataHardeningError} `POLICY_REJECTED`; `INVALID_INPUT` for a malformed filter or
 * address list. Messages never contain an address.
 */
export function assertNoUserAddressFilter(
  filter: LogFilterLike,
  userAddresses: readonly string[],
  strict = false,
): void {
  const mine = ownedAddresses(userAddresses);
  checkParsed(readFilter(filter), mine, strict);
}

function checkParsed(parsed: ParsedFilter, mine: OwnedAddresses, strict: boolean): void {
  if (strict !== true && strict !== false) fail('strict must be a boolean');
  if (strict && parsed.topics.some((slot, i) => i >= 2 && i <= 3 && slot !== null)) {
    throw new MetadataHardeningError('POLICY_REJECTED', 'topic2/topic3 filters are not allowed');
  }
  if (namesOwned(parsed, mine)) {
    throw new MetadataHardeningError('POLICY_REJECTED', 'log filter would reveal a user address');
  }
}

/** Detached, frozen `eth_getLogs` filter returned by {@link pickLogFilter}. */
export interface CheckedLogFilter {
  readonly address?: readonly string[];
  readonly topics?: readonly (readonly string[] | null)[];
  readonly fromBlock?: string | number | bigint;
  readonly toBlock?: string | number | bigint;
  readonly blockHash?: string;
}

/**
 * MH-SCAN-1 R1: {@link assertNoUserAddressFilter}, then a frozen copy of exactly the values that
 * were checked. Send this copy, never the caller's object: each member and element was read once,
 * so a getter or `Proxy` cannot swap in a user address after the check.
 *
 * @throws {MetadataHardeningError} as {@link assertNoUserAddressFilter}.
 */
export function pickLogFilter(filter: LogFilterLike, userAddresses: readonly string[], strict = false): CheckedLogFilter {
  const mine = ownedAddresses(userAddresses);
  const parsed = readFilter(filter);
  checkParsed(parsed, mine, strict);
  const out: { -readonly [K in keyof CheckedLogFilter]: CheckedLogFilter[K] } = {};
  if (parsed.addressGiven) out.address = Object.freeze([...parsed.addresses]);
  if (parsed.topicsGiven) out.topics = Object.freeze(parsed.topics.map((t) => (t === null ? null : Object.freeze([...t]))));
  if (parsed.fromBlock !== undefined) out.fromBlock = parsed.fromBlock;
  if (parsed.toBlock !== undefined) out.toBlock = parsed.toBlock;
  if (parsed.blockHash !== undefined) out.blockHash = parsed.blockHash;
  return Object.freeze(out);
}

/** Largest request budget accepted: bounds the plan's memory and the scan's cost. */
const MAX_REQUESTS = 10_000;

/** Options for {@link alignedScanRange}. */
export interface AlignedScanOptions {
  readonly chainId: number;
  /** Block the scan logically needs to start from. */
  readonly wantedFrom: number;
  /** Chain head (inclusive end). */
  readonly head: number;
  /** Alignment grid, default 10 000. */
  readonly grid?: number;
  /** Extra random lookback of 0..N whole grids, default 1. */
  readonly maxExtraGrids?: number;
  /** `getLogsMaxRange`, default 1000. */
  readonly windowSize?: number;
  /**
   * Request budget, default 50 (`logs.ts` `maxRequests`). `windowSize * maxRequests` must be at
   * least `(maxExtraGrids + 1) * grid` (defaults: 50 000 >= 20 000), so a plan always reaches
   * `wantedFrom` even with the deepest lookback.
   */
  readonly maxRequests?: number;
}

/** Planned aligned scan. */
export interface AlignedScan {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly windows: readonly { readonly from: number; readonly to: number }[];
  /**
   * True when the budget cut the range short: the tail was NOT scanned. Resume with
   * `wantedFrom: toBlock + 1`; `toBlock >= wantedFrom` always, so each resume moves forward.
   */
  readonly truncated: boolean;
  /** Results below this block are already known: discard locally (dedupe). */
  readonly discardBefore: number;
}

/**
 * MH-SCAN-2: aligns `fromBlock` down to a grid (plus random whole-grid lookback), so the RPC does
 * not learn the exact last-scanned block.
 *
 * @remarks Always scans forward from the aligned start in `windowSize` windows, at most
 * `maxRequests`. `truncated` is set honestly. Does NOT hide that this IP scans GhostPay
 * announcements. Cost: extra requests.
 * @throws {MetadataHardeningError} `UNSUPPORTED_CHAIN`; `INVALID_INPUT` for an option out of range,
 * including a budget (`windowSize * maxRequests`) below `(maxExtraGrids + 1) * grid`: such a plan
 * could end before `wantedFrom`, and resuming at `toBlock + 1` would never advance.
 */
export function alignedScanRange(opts: AlignedScanOptions, rng?: RandomSource): AlignedScan {
  requireRecord(opts, 'options');
  assertTestnetChain(opts.chainId);
  const grid = opts.grid ?? 10_000;
  const extra = opts.maxExtraGrids ?? 1;
  const windowSize = opts.windowSize ?? 1000;
  const maxRequests = opts.maxRequests ?? 50;
  requireInput(Number.isSafeInteger(grid) && grid >= 1, 'grid out of range');
  requireInput(Number.isSafeInteger(extra) && extra >= 0 && extra <= 100, 'lookback out of range');
  requireInput(Number.isSafeInteger(windowSize) && windowSize >= 1, 'window out of range');
  requireInput(Number.isSafeInteger(maxRequests) && maxRequests >= 1 && maxRequests <= MAX_REQUESTS, 'budget out of range');
  // The deepest lookback is `wantedFrom % grid` plus `extra` whole grids: at most `(extra + 1) * grid - 1`
  // blocks. A budget that covers it makes `toBlock >= wantedFrom` for every plan (exact: bigint).
  requireInput(BigInt(windowSize) * BigInt(maxRequests) >= BigInt(extra + 1) * BigInt(grid), 'request budget cannot cover the lookback');
  // Read once: a getter could otherwise pass these checks and then return something else.
  const wantedFrom = opts.wantedFrom;
  const head = opts.head;
  requireInput(Number.isSafeInteger(wantedFrom) && wantedFrom >= 0, 'wantedFrom out of range');
  requireInput(Number.isSafeInteger(head) && head >= wantedFrom, 'head must be >= wantedFrom');
  const back = extra === 0 ? 0 : randomInt(extra + 1, rng);
  // `%` is exact on safe integers; `Math.floor(a / b) * b` can round up past `a` near 2^53.
  const fromBlock = Math.max(0, wantedFrom - (wantedFrom % grid) - back * grid);
  const windows: { from: number; to: number }[] = [];
  let cursor = fromBlock;
  while (cursor <= head && windows.length < maxRequests) {
    const to = cursor + Math.min(windowSize - 1, head - cursor);
    windows.push({ from: cursor, to });
    cursor = to + 1;
  }
  const last = windows[windows.length - 1] as { from: number; to: number };
  return {
    fromBlock,
    toBlock: last.to,
    windows,
    truncated: last.to < head,
    discardBefore: wantedFrom,
  };
}

/**
 * Keys {@link dedupeLogs} has already returned. A `Map` also records each key's block, so
 * {@link pruneSeen} can roll it back with the store; a `Set` can only be cleared.
 */
export type SeenLogs = Set<string> | Map<string, bigint>;

/**
 * MH-SCAN-2 R2: drops logs older than `discardBefore` and logs already seen, keeping first sight.
 *
 * @param seen Keys already returned. It is part of the announcement store: whenever stored
 * announcements are dropped (a `chain-adapters` `reorg.rolledBackTo`, a cursor reset, a rescan),
 * drop their keys too, with {@link pruneSeen} for a `Map` or `seen.clear()` for a `Set`. A stale
 * key silently drops the re-fetched log: a payment the store no longer holds.
 * @param keyOf Unique key per log, bound to its block. Default: the log's `id`, which
 * `chain-adapters` sets to `${blockHash}:${logIndex}` (`ScannedAnnouncement.id`); a log without a
 * non-empty string `id` is then `INVALID_INPUT`. Never key on the transaction hash: it is optional
 * (absent hashes collide) and a re-included transaction keeps it in another block.
 * @throws {MetadataHardeningError} `INVALID_INPUT`, `LIMIT_EXCEEDED`; `seen` is untouched on error.
 */
export function dedupeLogs<T extends { readonly blockNumber: number | bigint; readonly id: string }>(
  logs: readonly T[],
  discardBefore: number,
  seen: SeenLogs,
): T[];
export function dedupeLogs<T extends { readonly blockNumber: number | bigint }>(
  logs: readonly T[],
  discardBefore: number,
  seen: SeenLogs,
  keyOf: (l: T) => string,
): T[];
export function dedupeLogs<T extends { readonly blockNumber: number | bigint }>(
  logs: readonly T[],
  discardBefore: number,
  seen: SeenLogs,
  keyOf?: (l: T) => string,
): T[] {
  requireArray(logs, 'logs', MAX_LOGS);
  requireInput(Number.isSafeInteger(discardBefore) && discardBefore >= 0, 'discardBefore out of range');
  const kind = seenBrand(seen);
  if (kind === undefined) fail('seen must be a Set or a Map');
  if (keyOf !== undefined) requireFunction(keyOf, 'keyOf');
  // Validate and key every log first so a bad entry leaves `seen` untouched.
  const keyed: { log: T; key: string; block: bigint }[] = [];
  for (const l of logs) {
    requireInput(isRecord(l), 'log needs a block number');
    const bn: unknown = l.blockNumber; // read once: the value checked is the value compared
    requireInput(isBlockNumber(bn), 'log needs a block number');
    keyed.push({ log: l, key: keyOf === undefined ? idKey(l) : callerKey(keyOf, l), block: BigInt(bn) });
  }
  const out: T[] = [];
  for (const { log, key, block } of keyed) {
    if (block < BigInt(discardBefore)) continue;
    // The intrinsic methods, as pruneSeen: an own or subclass `has`/`add`/`set` on the caller's Set or Map is not called.
    if (kind === 'map' ? Reflect.apply(MAP_HAS, seen, [key]) : Reflect.apply(SET_HAS, seen, [key])) continue;
    if (kind === 'map') Reflect.apply(MAP_SET, seen, [key, block]);
    else Reflect.apply(SET_ADD, seen, [key]);
    out.push(log);
  }
  return out;
}

/** The default dedupe key: the log's own `id` (`chain-adapters`: `${blockHash}:${logIndex}`). */
function idKey(l: Record<string, unknown>): string {
  const id = l['id'];
  requireInput(typeof id === 'string' && id.length > 0, 'log needs a string id');
  return id;
}

/** Runs the caller's key function; a throw or a non-string becomes a typed error without its text. */
function callerKey<T>(keyOf: (l: T) => string, l: T): string {
  let key: unknown;
  try {
    key = keyOf(l);
  } catch {
    throw new MetadataHardeningError('INVALID_INPUT', 'log key function failed');
  }
  requireInput(typeof key === 'string', 'log key must be a string');
  return key;
}

/**
 * MH-SCAN-2 R2: forgets the keys of logs at or above `fromBlock`, so the next {@link dedupeLogs}
 * returns them again. Call it with the block from which stored announcements were dropped
 * (`chain-adapters` `reorg.rolledBackTo`), in the same step.
 *
 * @param seen A `Map` that {@link dedupeLogs} filled (a `Set` has no blocks: clear it instead).
 * @returns How many keys were removed.
 * @throws {MetadataHardeningError} `INVALID_INPUT` for a non-`Map`, a negative or non-integer
 * `fromBlock`, or an entry whose block is not a non-negative bigint; nothing is removed then.
 */
export function pruneSeen(seen: Map<string, bigint>, fromBlock: number | bigint): number {
  if (seenBrand(seen) !== 'map') fail('seen must be a Map');
  requireInput(isBlockNumber(fromBlock), 'fromBlock out of range');
  const from = BigInt(fromBlock);
  const drop: string[] = [];
  // The intrinsic `entries` and the intrinsic iterator `next` (not `seen[Symbol.iterator]`, `for...of` or destructuring,
  // which read the shared, patchable iterator prototypes): an own iterator on the Map or a later patch of an iterator
  // prototype cannot change what is read. Each entry is a fresh two-element array, read by index.
  const entries = Reflect.apply(MAP_ENTRIES, seen, []) as object;
  for (;;) {
    const step = Reflect.apply(MAP_ITERATOR_NEXT, entries, []) as { readonly done?: boolean; readonly value: readonly [string, unknown] };
    if (step.done === true) break;
    const block = step.value[1];
    requireInput(typeof block === 'bigint' && block >= 0n, 'seen holds a bad block number');
    if (block >= from) drop.push(step.value[0]);
  }
  for (let i = 0; i < drop.length; i++) Reflect.apply(MAP_DELETE, seen, [drop[i]]);
  return drop.length;
}

const MAX_LOGS = 1_000_000;

/*
 * The intrinsic `Set`/`Map` methods and the Map iterator's `next`, captured at module load and applied with
 * `Reflect.apply`: they read the internal slot, so a `Set`/`Map` from another realm works, and an own or subclass override
 * of `has`/`add`/`set`/`delete`/`entries`, or a later patch of the `Set`/`Map` prototype or of %MapIteratorPrototype%.next,
 * is never called. Not guarded: `Array`, `Object` and the other built-ins that the code around these calls uses, so a
 * patch of those is outside this claim. `seen` belongs to the caller, so this only keeps what is checked and what is
 * stored the same thing.
 */
/* eslint-disable @typescript-eslint/unbound-method -- each one is applied to the checked Set or Map with Reflect.apply */
const SET_HAS = Set.prototype.has;
const SET_ADD = Set.prototype.add;
const MAP_HAS = Map.prototype.has;
const MAP_SET = Map.prototype.set;
const MAP_DELETE = Map.prototype.delete;
const MAP_ENTRIES = Map.prototype.entries;
const MAP_ITERATOR_NEXT = (Object.getPrototypeOf(new Map<string, bigint>().entries()) as { next: () => unknown }).next;
/* eslint-enable @typescript-eslint/unbound-method */

/**
 * Brand of a `seen` argument through the intrinsic `Set`/`Map` methods: a forged `Symbol.toStringTag` or a `Proxy` of a
 * `Set`/`Map` is neither (a Proxy fails the brand check), and a `Set`/`Map` from another realm is.
 */
function seenBrand(v: unknown): 'set' | 'map' | undefined {
  try {
    Reflect.apply(SET_HAS, v, ['']);
    return 'set';
  } catch {
    /* not a Set */
  }
  try {
    Reflect.apply(MAP_HAS, v, ['']);
    return 'map';
  } catch {
    return undefined;
  }
}

/** A block number as `number` (safe integer) or `bigint` (what `chain-adapters` logs carry), never negative. */
function isBlockNumber(v: unknown): v is number | bigint {
  return typeof v === 'bigint' ? v >= 0n : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** RPC role: `scan` = bulk range reads; `query` = anything tied to a specific address, plus broadcast. */
export type RpcRole = 'scan' | 'query';

const SCAN_METHODS: ReadonlySet<string> = new Set(['eth_getLogs', 'eth_blockNumber', 'eth_chainId']);

/**
 * MH-NET-1 R2: which endpoint a request must use. Unknown methods fail closed to `query`;
 * `eth_getLogs` goes to `scan` only when the filter names none of the user's addresses.
 */
export function roleForRequest(
  method: string,
  filter: LogFilterLike | undefined,
  userAddresses: readonly string[],
): RpcRole {
  const mine = ownedAddresses(userAddresses);
  if (typeof method !== 'string' || !SCAN_METHODS.has(method)) return 'query';
  if (method !== 'eth_getLogs' || filter === undefined) return 'scan';
  let parsed: ParsedFilter;
  try {
    parsed = readFilter(filter);
  } catch {
    return 'query'; // a filter we cannot read is never sent down the bulk-scan path
  }
  return namesOwned(parsed, mine) ? 'query' : 'scan';
}

/** Validated two-role RPC config. */
export interface RpcRoles {
  readonly scan: string;
  readonly query: string;
  /**
   * False when both roles reach one host: no separation achieved. Hosts are compared by name, not
   * by URL: case, one trailing dot, scheme, port and path are ignored, and all loopback names
   * (`localhost`, 127.0.0.0/8, `[::1]`, ...) are one host.
   */
  readonly separated: boolean;
}

/**
 * MH-NET-1 R1: validates `{scan, query}` for a chain. Does NOT hide the IP from either provider;
 * a provider that sees both IPs can still join them. Errors never contain the URLs.
 *
 * @remarks `separated` is judged on the hostname alone, without DNS: two names of one provider (a
 * sub-domain, a CNAME, a name and its IP literal) still count as separated.
 */
export function validateRpcRoles(chainId: number, cfg: { scan: string; query: string }): RpcRoles {
  assertTestnetChain(chainId);
  requireRecord(cfg, 'rpc config');
  const scan = parseEndpoint(cfg.scan);
  const query = parseEndpoint(cfg.query);
  return { scan, query, separated: hostIdentity(scan) !== hostIdentity(query) };
}
