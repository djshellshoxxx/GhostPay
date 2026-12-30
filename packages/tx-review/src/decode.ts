import {
  PERMIT_TYPES,
  SWEEP_DOMAIN_NAME,
  SWEEP_DOMAIN_VERSION,
  SWEEP_TYPES,
  decodePaymentCalldata,
  erc20Abi,
  ghostPayRouterAbi,
} from '@ghostpay/chain-adapters';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
} from 'viem';
import type {
  Address,
  DecodeFailureCode,
  Hex,
  Intent,
  RouterPaymentMethod,
  TxInput,
  TypedDataInput,
  UnknownIntent,
} from './types.js';

const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO = '0x0000000000000000000000000000000000000000';

const unknown = (reason: DecodeFailureCode): UnknownIntent => ({ kind: 'unknown', reason });

type Family = 'router' | 'erc20';
const FAMILY_ABI: Record<Family, Abi> = { router: ghostPayRouterAbi, erc20: erc20Abi };

/** Fixed table: selector -> (ABI family, function name). Only these entry points are ever decoded. */
const SELECTORS: ReadonlyMap<string, { family: Family; name: string }> = (() => {
  const m = new Map<string, { family: Family; name: string }>();
  const add = (family: Family, name: string): void => {
    const item = FAMILY_ABI[family].find((i): i is AbiFunction => i.type === 'function' && i.name === name);
    if (item === undefined) throw new Error(`ABI lacks ${name}`);
    m.set(toFunctionSelector(item), { family, name });
  };
  for (const n of ['payERC20', 'payERC20WithPermit', 'payNative', 'payERC20WithBuffer']) add('router', n);
  for (const n of ['transfer', 'approve']) add('erc20', n);
  return m;
})();

const ROUTER_METHODS: Readonly<Record<string, RouterPaymentMethod>> = {
  payERC20: 'payERC20',
  payERC20WithPermit: 'payERC20WithPermit',
  payNative: 'payNative',
};

function isUint(v: unknown): v is bigint {
  return typeof v === 'bigint' && v >= 0n && v <= MAX_UINT256;
}

function strictAddress(v: unknown): Address | undefined {
  if (typeof v !== 'string' || !isAddress(v, { strict: true }) || v.toLowerCase() === ZERO) return undefined;
  return getAddress(v);
}

type Strict = { readonly name: string; readonly args: readonly unknown[] } | DecodeFailureCode;

/** Decodes with `abi` and requires the canonical re-encoding to equal `data` (trailing bytes, dirty padding). */
function decodeStrict(abi: Abi, data: Hex): Strict {
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi, data }) as typeof decoded;
  } catch {
    return 'MALFORMED_CALLDATA';
  }
  const args = decoded.args ?? [];
  let canonical: string;
  try {
    canonical = encodeFunctionData({ abi, functionName: decoded.functionName, args }).toLowerCase();
  } catch {
    // viem decodes small uintN words without a range check (a uint8 `v` of 256 decodes); a value it cannot encode back
    // is non-canonical, never a thrown error (decodeTx never throws; same handling as chain-adapters/router.ts).
    return 'NON_CANONICAL_CALLDATA';
  }
  const lower = data.toLowerCase();
  if (lower === canonical) return { name: decoded.functionName, args };
  return lower.length > canonical.length && lower.startsWith(canonical) ? 'TRAILING_BYTES' : 'NON_CANONICAL_CALLDATA';
}

/**
 * Decodes the exact bytes of a transaction about to be signed into a closed {@link Intent}.
 *
 * @remarks Only GhostPay router payments (`payERC20`, `payERC20WithPermit`, `payNative`), ERC-20
 * `approve` and `transfer`, and empty-calldata native transfers decode; everything else is
 * `{ kind: 'unknown' }` with the reason (`setApprovalForAll`, `increaseAllowance`, Permit2 and every
 * other selector are `UNKNOWN_SELECTOR`; a transaction carrying an EIP-7702 `authorizationList` is
 * `UNSUPPORTED_TX_FEATURE`). `payERC20WithBuffer` is rejected outright (haiku L-04).
 * Calldata must re-encode byte for byte, so truncated data, trailing bytes and dirty padding fail.
 * A non-zero `value` on a call that does not take ETH fails. Native vs ERC-20 is decided from the
 * calldata shape only, never from announcement metadata (S3-09a); allowlisting happens in `review`.
 * Router payments are additionally validated by `decodePaymentCalldata` of chain-adapters.
 *
 * @security Decoding is not authorization: the result must be passed through `review` against
 * what the user was shown. Never sign when the result is `unknown`.
 * @param tx Unsigned transaction. `from`, `maxFeePerGas`, `maxPriorityFeePerGas` and `gasLimit`
 * are required only for direct sweeps.
 * @returns The intent or an {@link UnknownIntent}. Never throws.
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function decodeTx(tx: TxInput): Intent | UnknownIntent {
  let chainId: unknown;
  let value: unknown;
  let authorizationList: unknown;
  let rawTo: unknown;
  let rawData: unknown;
  try {
    if (typeof tx !== 'object' || tx === null || Array.isArray(tx)) return unknown('INVALID_TX_FIELD');
    chainId = tx.chainId;
    value = tx.value;
    authorizationList = tx.authorizationList;
    rawTo = tx.to;
    rawData = tx.data;
  } catch {
    return unknown('INVALID_TX_FIELD');
  }
  if (!Number.isSafeInteger(chainId) || (chainId as number) < 1 || !isUint(value)) return unknown('INVALID_TX_FIELD');
  const safeChainId = chainId as number;
  if (authorizationList !== undefined) return unknown('UNSUPPORTED_TX_FEATURE');
  const to = strictAddress(rawTo);
  if (to === undefined) return unknown('INVALID_TX_FIELD');
  if (typeof rawData !== 'string' || rawData.length > 131_074 || !/^0x(?:[0-9a-fA-F]{2})*$/.test(rawData)) return unknown('MALFORMED_CALLDATA');
  const data = rawData.toLowerCase() as Hex;
  if (data === '0x') return nativeSweep(tx, safeChainId, to, value);
  if (data.length < 10) return unknown('MALFORMED_CALLDATA');
  const entry = SELECTORS.get(data.slice(0, 10));
  if (entry === undefined) return unknown('UNKNOWN_SELECTOR');
  if (entry.name === 'payERC20WithBuffer') return unknown('BUFFER_PAYMENT_UNSUPPORTED');
  const strict = decodeStrict(FAMILY_ABI[entry.family], data);
  if (typeof strict === 'string') return unknown(strict);
  if (entry.family === 'router') return routerPayment(safeChainId, value, to, data, strict.name);
  if (value !== 0n) return unknown('VALUE_UNEXPECTED');
  const [a0, a1] = strict.args as [string, bigint];
  const first = strictAddress(a0);
  if (first === undefined) return unknown('INVALID_TX_FIELD');
  if (strict.name === 'approve') return { kind: 'erc20_approve', chainId: safeChainId, token: to, spender: first, amount: a1 };
  if (a1 === 0n) return unknown('INVALID_TX_FIELD');
  return directSweep(tx, safeChainId, to, first, a1);
}

function routerPayment(chainId: number, value: bigint, to: Address, data: Hex, name: string): Intent | UnknownIntent {
  const method = ROUTER_METHODS[name] as RouterPaymentMethod;
  if (method !== 'payNative' && value !== 0n) return unknown('VALUE_UNEXPECTED');
  try {
    const p = decodePaymentCalldata({ to, data, value }, chainId);
    return {
      kind: 'router_payment',
      method,
      chainId,
      router: p.router,
      token: p.token,
      stealth: p.stealth,
      gross: p.gross,
      minNet: p.minNet,
      fee: p.fee,
      deadline: p.deadline,
      metadata: p.metadata,
      ephemeralKey: p.ephemeralPublicKey,
    };
  } catch {
    return unknown('INVALID_PAYMENT');
  }
}

function nativeSweep(tx: TxInput, chainId: number, to: Address, value: bigint): Intent | UnknownIntent {
  if (value === 0n) return unknown('INVALID_TX_FIELD');
  return directSweep(tx, chainId, 'native', to, value);
}

function directSweep(tx: TxInput, chainId: number, token: Address | 'native', dest: Address, amount: bigint): Intent | UnknownIntent {
  let rawFrom: unknown;
  let maxFeePerGas: unknown;
  let maxPriorityFeePerGas: unknown;
  let gasLimit: unknown;
  try {
    rawFrom = tx.from;
    maxFeePerGas = tx.maxFeePerGas;
    maxPriorityFeePerGas = tx.maxPriorityFeePerGas;
    gasLimit = tx.gasLimit;
  } catch {
    return unknown('INVALID_TX_FIELD');
  }
  if (rawFrom === undefined || maxFeePerGas === undefined || maxPriorityFeePerGas === undefined || gasLimit === undefined) {
    return unknown('MISSING_TX_FIELD');
  }
  const from = strictAddress(rawFrom);
  if (
    from === undefined ||
    !isUint(amount) ||
    amount === 0n ||
    !isUint(maxFeePerGas) ||
    !isUint(maxPriorityFeePerGas) ||
    maxPriorityFeePerGas > maxFeePerGas ||
    !isUint(gasLimit) ||
    gasLimit === 0n
  ) {
    return unknown('INVALID_TX_FIELD');
  }
  return { kind: 'direct_sweep', chainId, from, token, to: dest, amount, maxFeePerGas, maxPriorityFeePerGas, gasLimit };
}

function exactKeys(obj: unknown, keys: readonly string[]): obj is Record<string, unknown> {
  if (!isPlainObject(obj)) return false;
  if (Reflect.ownKeys(obj).length !== keys.length) return false;
  return keys.every((x) => Object.getOwnPropertyDescriptor(obj, x)?.enumerable === true);
}

function sameTypes(actual: unknown, expected: Readonly<Record<string, readonly { name: string; type: string }[]>>): boolean {
  if (!isPlainObject(actual) || 'EIP712Domain' in actual) return false;
  const ek = Object.keys(expected);
  if (Reflect.ownKeys(actual).length !== ek.length) return false;
  return ek.every((k) => {
    if (Object.getOwnPropertyDescriptor(actual, k)?.enumerable !== true) return false;
    const a = actual[k];
    if (!Array.isArray(a)) return false;
    const e = expected[k] as readonly { name: string; type: string }[];
    if (a.length !== e.length) return false;
    for (let i = 0; i < e.length; i++) {
      if (!Object.hasOwn(a, i)) return false;
      const field: unknown = a[i];
      if (!exactKeys(field, ['name', 'type'])) return false;
      const exp = e[i] as { name: string; type: string };
      if (field['name'] !== exp.name || field['type'] !== exp.type) return false;
    }
    return true;
  });
}

/**
 * Decodes EIP-712 typed data into a closed {@link Intent}.
 *
 * @remarks Accepts exactly the GhostPaySweepRelayer `Sweep` order and the EIP-2612 `Permit`.
 * `types` must equal the fixed definitions (no extra types, fields or reordering), the domain must
 * have exactly name/version/chainId/verifyingContract (the sweep domain name/version are checked),
 * message keys must be exactly the struct fields, addresses valid and non-zero, numbers `bigint`
 * within uint256. Anything else is `unknown`.
 *
 * @security Signing typed data can move funds without a transaction. The decoded `verifyingContract`
 * and `spender` are what the signature binds; compare them with `review`, never with UI text.
 * @param td Payload as it would be handed to the signer.
 * @returns The intent or an {@link UnknownIntent}. Never throws.
 */
export function decodeTypedData(td: TypedDataInput): Intent | UnknownIntent {
  try {
    if (typeof td !== 'object' || td === null || Array.isArray(td)) return unknown('INVALID_TYPED_DATA');
    const primaryType = td.primaryType;
    const isSweep = primaryType === 'Sweep';
    if (!isSweep && primaryType !== 'Permit') return unknown('UNKNOWN_TYPED_DATA');
    const types = td.types;
    if (!sameTypes(types, isSweep ? SWEEP_TYPES : PERMIT_TYPES)) return unknown('INVALID_TYPED_DATA');
    const d = td.domain;
    const m = td.message;
    if (!exactKeys(d, ['name', 'version', 'chainId', 'verifyingContract']) || 'salt' in d) {
      return unknown('INVALID_TYPED_DATA');
    }
    const chainId = d['chainId'];
    const verifyingContract = strictAddress(d['verifyingContract']);
    if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1 || verifyingContract === undefined) {
      return unknown('INVALID_TYPED_DATA');
    }
    const name = d['name'];
    const version = d['version'];
    const nameOk = typeof name === 'string' && name !== '';
    const versionOk = typeof version === 'string' && version !== '';
    if (isSweep) {
      if (name !== SWEEP_DOMAIN_NAME || version !== SWEEP_DOMAIN_VERSION) return unknown('INVALID_TYPED_DATA');
      if (!exactKeys(m, ['token', 'owner', 'destination', 'feeTo', 'amount', 'fee', 'deadline', 'nonce'])) {
        return unknown('INVALID_TYPED_DATA');
      }
      const token = strictAddress(m['token']);
      const owner = strictAddress(m['owner']);
      const destination = strictAddress(m['destination']);
      const feeTo = strictAddress(m['feeTo']);
      const amount = m['amount'];
      const fee = m['fee'];
      const deadline = m['deadline'];
      const nonce = m['nonce'];
      if (token === undefined || owner === undefined || destination === undefined || feeTo === undefined) {
        return unknown('INVALID_TYPED_DATA');
      }
      if (!isUint(amount) || !isUint(fee) || !isUint(deadline) || !isUint(nonce)) return unknown('INVALID_TYPED_DATA');
      if (
        amount === 0n ||
        fee >= amount ||
        owner === destination ||
        feeTo === owner ||
        feeTo === destination ||
        token === verifyingContract ||
        owner === verifyingContract ||
        destination === verifyingContract ||
        feeTo === verifyingContract
      ) {
        return unknown('INVALID_TYPED_DATA');
      }
      return { kind: 'relayed_sweep_sig', chainId, verifyingContract, owner, token, destination, amount, fee, feeTo, deadline, nonce };
    }
    if (!nameOk || !versionOk) return unknown('INVALID_TYPED_DATA');
    if (!exactKeys(m, ['owner', 'spender', 'value', 'nonce', 'deadline'])) return unknown('INVALID_TYPED_DATA');
    const owner = strictAddress(m['owner']);
    const spender = strictAddress(m['spender']);
    const value = m['value'];
    const nonce = m['nonce'];
    const deadline = m['deadline'];
    if (owner === undefined || spender === undefined || !isUint(value) || !isUint(nonce) || !isUint(deadline)) {
      return unknown('INVALID_TYPED_DATA');
    }
    return { kind: 'permit_sig', chainId, token: verifyingContract, owner, spender, value, nonce, deadline };
  } catch {
    return unknown('INVALID_TYPED_DATA');
  }
}
