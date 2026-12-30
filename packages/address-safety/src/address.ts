import { getAddress, type Address } from 'viem';
import { AddressSafetyError, reject, type Reason } from './errors.js';

const HEX40 = /^0x[0-9a-fA-F]{40}$/;

/**
 * Largest number of addresses any list argument may hold (`known`, `saved`, `ownStealth`, `feeRecipients`,
 * `recentCounterparties`). Real address books are far smaller; the bound keeps a caller-controlled array-like
 * from holding the thread in a long scan.
 */
export const MAX_ADDRESS_LIST = 10_000;

/** Destination classification, see {@link classifyDestination}. */
export type DestinationClass = 'saved' | 'own_stealth' | 'fee_recipient' | 'lookalike_of_saved' | 'new';

/** Result of {@link lookalikeScore}. */
export interface LookalikeScore {
  /** Number of equal leading nibbles (after `0x`). */
  readonly prefix: number;
  /** Number of equal trailing nibbles. */
  readonly suffix: number;
  /** Number of differing nibbles. */
  readonly hamming: number;
}

/** Options for {@link findLookalikes}. */
export interface LookalikeOptions {
  /** Leading nibbles that must match (default 4). */
  readonly prefix?: number;
  /** Trailing nibbles that must match (default 4). */
  readonly suffix?: number;
}

/** Context for {@link classifyDestination}. */
export interface DestinationContext {
  readonly saved: readonly Address[];
  readonly ownStealth: readonly Address[];
  readonly feeRecipients: readonly Address[];
  /** Checked for lookalike poisoning; exact matches without another class return `'new'`. */
  readonly recentCounterparties?: readonly Address[];
}

/**
 * Strictly parses an EVM address: `0x` + 40 hex. All-lowercase is accepted, mixed case must be a
 * valid EIP-55 checksum, all-uppercase letters are rejected unless the input is exactly the EIP-55 form.
 * @param s Candidate text (no trimming is performed).
 * @returns The EIP-55 checksummed address, or a {@link Reason}.
 * @security Rejects whitespace, `0X`, short/long input and wrong checksums; the returned value is
 * the canonical form and should be the only form stored or compared by callers.
 */
export function parseStrictAddress(s: string): Address | Reason {
  if (typeof s !== 'string') return reject('not_a_string');
  if (s.length !== 42) return reject('bad_length');
  if (!HEX40.test(s)) return reject('bad_format');
  const body = s.slice(2);
  const lower = body.toLowerCase();
  if (body === lower) return getAddress(s);
  const checksummed = getAddress(s);
  if (checksummed === s) return checksummed;
  return reject(body === body.toUpperCase() ? 'all_uppercase' : 'bad_checksum');
}

const isUnknownArray: (v: unknown) => v is readonly unknown[] = Array.isArray;

function nibbles(a: unknown): string {
  if (typeof a !== 'string' || a.length !== 42 || !HEX40.test(a)) {
    throw new AddressSafetyError('invalid address argument');
  }
  return a.slice(2).toLowerCase();
}

function scoreNibbles(x: string, y: string): LookalikeScore {
  let prefix = 0;
  while (prefix < x.length && x[prefix] === y[prefix]) prefix++;
  let suffix = 0;
  while (suffix < x.length && x[x.length - 1 - suffix] === y[y.length - 1 - suffix]) suffix++;
  let hamming = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) hamming++;
  return { prefix, suffix, hamming };
}

/**
 * Compares two addresses nibble by nibble, case-insensitively.
 * @param a First address.
 * @param b Second address.
 * @returns Matching prefix/suffix lengths and number of differing nibbles.
 * @throws {AddressSafetyError} If either argument is not a well-formed address.
 * @security Pure and constant-size; use it to detect address-poisoning lookalikes.
 */
export function lookalikeScore(a: Address, b: Address): LookalikeScore {
  return scoreNibbles(nibbles(a), nibbles(b));
}

/** Reads `list.length` exactly once and refuses lengths outside `0..MAX_ADDRESS_LIST`. */
function listLength(list: readonly unknown[], name: string): number {
  let len: unknown;
  try {
    len = list.length;
  } catch {
    throw new AddressSafetyError(`${name} must be a readable array`);
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ADDRESS_LIST) {
    throw new AddressSafetyError(`${name} must hold at most ${MAX_ADDRESS_LIST} addresses`);
  }
  return len;
}

function checkN(n: number, name: string): void {
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new AddressSafetyError(`${name} must be an integer in 1..20`);
  }
}

/**
 * Finds known addresses that share the first and last N nibbles with `candidate` but differ.
 * @param candidate Address to check.
 * @param known Trusted addresses (saved, own, fee recipients).
 * @param opts Nibble counts, default 4 and 4.
 * @returns Lookalikes in input order; an identical address (any case) is never a lookalike.
 * @throws {AddressSafetyError} On malformed addresses or counts outside 1..20.
 * @security A non-empty result must be a hard stop in the sweep UI (address poisoning).
 */
export function findLookalikes(
  candidate: Address,
  known: readonly Address[],
  opts: LookalikeOptions = {},
): Address[] {
  if (!isUnknownArray(known)) throw new AddressSafetyError('known addresses must be an array');
  if (opts === null || typeof opts !== 'object') throw new AddressSafetyError('options must be an object');
  let rawPrefix: number | undefined;
  let rawSuffix: number | undefined;
  try {
    rawPrefix = Object.hasOwn(opts, 'prefix') ? opts.prefix : undefined;
    rawSuffix = Object.hasOwn(opts, 'suffix') ? opts.suffix : undefined;
  } catch {
    throw new AddressSafetyError('options must be a readable object');
  }
  const p = rawPrefix ?? 4;
  const s = rawSuffix ?? 4;
  checkN(p, 'prefix');
  checkN(s, 'suffix');
  const cand = nibbles(candidate);
  const len = listLength(known, 'known addresses');
  const matches: Address[] = [];
  for (let i = 0; i < len; i++) {
    let k: unknown;
    try {
      k = Object.hasOwn(known, i) ? known[i] : undefined;
    } catch {
      throw new AddressSafetyError('known addresses contains unreadable entry');
    }
    const sc = scoreNibbles(cand, nibbles(k));
    if (sc.hamming > 0 && sc.prefix >= p && sc.suffix >= s) {
      matches.push(k as Address);
    }
  }
  return matches;
}

function readAddressNibbles(list: unknown, name: string): string[] {
  if (!isUnknownArray(list)) throw new AddressSafetyError(`${name} must be an array`);
  const len = listLength(list, name);
  try {
    const out: string[] = [];
    for (let i = 0; i < len; i++) out.push(nibbles(Object.hasOwn(list, i) ? list[i] : undefined));
    return out;
  } catch (err) {
    if (err instanceof AddressSafetyError) throw err;
    throw new AddressSafetyError(`${name} contains unreadable entry`);
  }
}

/**
 * Classifies a sweep destination against what the user already knows.
 * @param dest Destination address.
 * @param ctx Known address sets.
 * @returns `saved`, `own_stealth`, `fee_recipient`, `lookalike_of_saved` or `new`.
 * @throws {AddressSafetyError} If `dest`, `ctx`, or any address in `ctx` is malformed.
 * @security Exact matches (`saved`, `own_stealth`, `fee_recipient`) win over lookalike checks;
 * lookalikes of `saved`, `ownStealth`, `feeRecipients`, or `recentCounterparties` return
 * `lookalike_of_saved` and must be refused; `new` must carry the D1 linkability warning.
 */
export function classifyDestination(dest: Address, ctx: DestinationContext): DestinationClass {
  if (ctx === null || typeof ctx !== 'object') throw new AddressSafetyError('context must be an object');
  let savedRaw: unknown;
  let ownRaw: unknown;
  let feeRaw: unknown;
  let recentRaw: unknown;
  try {
    savedRaw = Object.hasOwn(ctx, 'saved') ? ctx.saved : undefined;
    ownRaw = Object.hasOwn(ctx, 'ownStealth') ? ctx.ownStealth : undefined;
    feeRaw = Object.hasOwn(ctx, 'feeRecipients') ? ctx.feeRecipients : undefined;
    recentRaw = Object.hasOwn(ctx, 'recentCounterparties') ? ctx.recentCounterparties : undefined;
  } catch {
    throw new AddressSafetyError('context must be a readable object');
  }
  const savedNibbles = readAddressNibbles(savedRaw, 'saved');
  const ownNibbles = readAddressNibbles(ownRaw, 'ownStealth');
  const feeNibbles = readAddressNibbles(feeRaw, 'feeRecipients');
  const recentNibbles =
    recentRaw === undefined ? [] : readAddressNibbles(recentRaw, 'recentCounterparties');

  const target = nibbles(dest);

  if (savedNibbles.includes(target)) return 'saved';
  if (ownNibbles.includes(target)) return 'own_stealth';
  if (feeNibbles.includes(target)) return 'fee_recipient';

  for (const kn of [...savedNibbles, ...ownNibbles, ...feeNibbles, ...recentNibbles]) {
    const sc = scoreNibbles(target, kn);
    if (sc.hamming > 0 && sc.prefix >= 4 && sc.suffix >= 4) return 'lookalike_of_saved';
  }
  return 'new';
}

/**
 * Formats an address in fixed groups of four nibbles, never truncated.
 * @param a Address.
 * @returns EIP-55 checksummed text such as `0xAbCd 1234 ...` (ten groups).
 * @throws {AddressSafetyError} If `a` is malformed.
 * @security Confirmation views must show this full form, never `0x1234...abcd`.
 */
export function fingerprint(a: Address): string {
  const body = getAddress(`0x${nibbles(a)}`).slice(2);
  const groups: string[] = [];
  for (let i = 0; i < 40; i += 4) groups.push(body.slice(i, i + 4));
  return `0x${groups.join(' ')}`;
}
