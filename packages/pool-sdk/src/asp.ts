import { getAddress, zeroAddress, type Address } from 'viem';
import { assertPoolChain } from './chain.js';
import { fail } from './errors.js';
import { assertField } from './field.js';
import { PoolTree } from './tree.js';

/** `set.json` published by an association-set publisher (spec 6.2). */
export interface AspSet {
  readonly version: 1;
  readonly pool: Address;
  readonly chainId: number;
  /** Deposit labels as decimal strings. */
  readonly labels: readonly string[];
  readonly policy: string;
  readonly generatedAtBlock: number;
}

/** Builds the ASP tree over unique raw labels (leaves are labels, not hashed). */
export function buildAspTree(labels: readonly bigint[]): PoolTree {
  const t = new PoolTree();
  const seen = new Set<bigint>();
  for (const l of labels) {
    if (seen.has(l)) fail('INVALID_INPUT', 'duplicate ASP label');
    seen.add(l);
    t.insert(l);
  }
  return t;
}

/**
 * Parses a downloaded `set.json` and recomputes its root (SP-ASP-3).
 *
 * @param json Untrusted JSON text.
 * @param expectedRoot The root the publisher registered on-chain.
 * @returns Labels as bigints and the tree.
 * @throws PoolSdkError `ASP_SET_MISMATCH` if malformed or the recomputed root differs.
 * @security The set content is untrusted until the root matches the on-chain registration.
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function verifyAspSet(json: string, expectedRoot: bigint): { set: AspSet; labels: bigint[]; tree: PoolTree } {
  let raw: unknown;
  try {
    raw = JSON.parse(json, (k, v: unknown) => {
      if (FORBIDDEN_KEYS.has(k)) throw new Error('forbidden key');
      return v;
    });
  } catch {
    return fail('ASP_SET_MISMATCH', 'set is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    return fail('ASP_SET_MISMATCH', 'set is not an object');
  }
  const o = raw as Record<string, unknown>;
  if (
    o['version'] !== 1 ||
    typeof o['chainId'] !== 'number' ||
    typeof o['pool'] !== 'string' ||
    typeof o['policy'] !== 'string' ||
    typeof o['generatedAtBlock'] !== 'number' ||
    !Number.isSafeInteger(o['generatedAtBlock']) ||
    Object.is(o['generatedAtBlock'], -0) ||
    o['generatedAtBlock'] < 0 ||
    !Array.isArray(o['labels'])
  ) {
    return fail('ASP_SET_MISMATCH', 'set has wrong shape');
  }
  assertPoolChain(o['chainId']);
  let pool: Address;
  try {
    pool = getAddress(o['pool']);
  } catch {
    return fail('ASP_SET_MISMATCH', 'set has invalid pool address');
  }
  if (pool === zeroAddress) {
    return fail('ASP_SET_MISMATCH', 'set has zero pool address');
  }
  const rawLabels = o['labels'] as unknown[];
  const labels: bigint[] = [];
  const seen = new Set<bigint>();
  for (let i = 0; i < rawLabels.length; i += 1) {
    if (!Object.hasOwn(rawLabels, i)) return fail('ASP_SET_MISMATCH', 'labels contains sparse entry');
    const l = rawLabels[i];
    if (typeof l !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(l)) return fail('ASP_SET_MISMATCH', 'label is not a decimal string');
    const b = BigInt(l);
    if (b === 0n) return fail('ASP_SET_MISMATCH', 'label must be non-zero');
    try {
      assertField(b, 'label');
    } catch {
      return fail('ASP_SET_MISMATCH', 'label out of field');
    }
    if (seen.has(b)) return fail('ASP_SET_MISMATCH', 'duplicate label in set');
    seen.add(b);
    labels.push(b);
  }
  const tree = buildAspTree(labels);
  if (tree.root() !== expectedRoot) return fail('ASP_SET_MISMATCH', 'recomputed root differs from the registered root');
  const set: AspSet = {
    version: 1,
    pool,
    chainId: o['chainId'],
    labels: labels.map(String),
    policy: o['policy'],
    generatedAtBlock: o['generatedAtBlock'],
  };
  return { set, labels, tree };
}
