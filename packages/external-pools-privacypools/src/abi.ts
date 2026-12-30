import { fail, type ExternalPoolErrorCode } from '@ghostpay/external-pools';
import {
  decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, parseAbi,
  type Abi, type Address, type Hex,
} from 'viem';
import { assertNonZeroAddress } from './validate.js';

/**
 * Minimal ABIs for the Privacy Pools contracts, transcribed from the upstream interfaces
 * (`0xbow-io/privacy-pools-core`, `packages/contracts/src/interfaces/{IEntrypoint,IPrivacyPool,IState}.sol`, branch
 * `main`, retrieved 2026-10-21). `reference/abi-reference.json` holds the selectors that `solc 0.8.28` produced from
 * the upstream files; `abi.test.ts` fails if this file drifts from it.
 *
 * @security These are interface subsets only. No bytecode is vendored: the deployed code is pinned by hash in the
 *   manifest (EP-GEN-4), not by this file.
 */
export const entrypointAbi = parseAbi([
  'function deposit(uint256 _precommitment) payable returns (uint256 _commitment)',
  'function deposit(address _asset, uint256 _value, uint256 _precommitment) returns (uint256 _commitment)',
  'function assetConfig(address _asset) view returns (address pool, uint256 minimumDepositAmount, uint256 vettingFeeBPS, uint256 maxRelayFeeBPS)',
  'function usedPrecommitments(uint256 _precommitment) view returns (bool _used)',
  'function latestRoot() view returns (uint256 _root)',
  'function relay((address processooor, bytes data) _withdrawal, (uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[8] pubSignals) _proof, uint256 _scope)',
  'event Deposited(address indexed _depositor, address indexed _pool, uint256 _commitment, uint256 _amount)',
]);

export const poolAbi = parseAbi([
  'function SCOPE() view returns (uint256 _scope)',
  'function nonce() view returns (uint256 _nonce)',
  'function ASSET() view returns (address _asset)',
  'function ENTRYPOINT() view returns (address _entrypoint)',
  'function dead() view returns (bool _dead)',
  'function currentRoot() view returns (uint256 _root)',
  'function currentRootIndex() view returns (uint32 _index)',
  'function roots(uint256 _index) view returns (uint256 _root)',
  'function nullifierHashes(uint256 _nullifierHash) view returns (bool _spent)',
  'function depositors(uint256 _label) view returns (address _depositor)',
  'function ragequit((uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[4] pubSignals) _p)',
  'event Deposited(address indexed _depositor, uint256 _commitment, uint256 _label, uint256 _value, uint256 _precommitmentHash)',
  'event Withdrawn(address indexed _processooor, uint256 _value, uint256 _spentNullifier, uint256 _newCommitment)',
  'event Ragequit(address indexed _ragequitter, uint256 _commitment, uint256 _label, uint256 _value)',
  'event LeafInserted(uint256 _index, uint256 _leaf, uint256 _root)',
]);

export const erc20Abi = parseAbi([
  'function approve(address spender, uint256 value) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);

/** `Constants.NATIVE_ASSET` of the upstream contracts: the pseudo-address that stands for the chain's native coin. */
export const NATIVE_ASSET = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const;

/** Struct layout of `IEntrypoint.RelayData`, ABI-encoded into `Withdrawal.data` for relayed withdrawals. */
export const relayDataParams = [
  { name: 'recipient', type: 'address' },
  { name: 'feeRecipient', type: 'address' },
  { name: 'relayFeeBPS', type: 'uint256' },
] as const;

const RELAY_DATA_HEX = /^0x[0-9a-fA-F]{192}$/;
const CALLDATA_HEX = /^0x(?:[0-9a-fA-F]{2}){4,}$/;

/**
 * Canonically ABI-encodes `RelayData`, rejecting malformed/zero addresses and out-of-range BPS (`0..10000`).
 */
export function encodeRelayData(recipient: Address, feeRecipient: Address, relayFeeBPS: bigint): Hex {
  const rec = assertNonZeroAddress(recipient, 'recipient');
  const feeRec = assertNonZeroAddress(feeRecipient, 'feeRecipient');
  if (typeof relayFeeBPS !== 'bigint' || relayFeeBPS < 0n || relayFeeBPS > 10_000n) {
    return fail('INVALID_INPUT', 'relayFeeBPS must be in 0..10000');
  }
  return encodeAbiParameters(relayDataParams, [rec, feeRec, relayFeeBPS]);
}

/**
 * Strictly decodes `RelayData`, rejecting malformed hex, non-96-byte payloads, dirty high address bits,
 * zero addresses, and `relayFeeBPS > 10000`.
 */
export function decodeRelayData(
  data: unknown,
  code: ExternalPoolErrorCode = 'RELAYER_SCHEMA_DRIFT',
): { readonly recipient: Address; readonly feeRecipient: Address; readonly relayFeeBPS: bigint } {
  if (typeof data !== 'string' || !RELAY_DATA_HEX.test(data)) {
    return fail(code, 'withdrawal data is not canonical 96-byte RelayData');
  }
  const [recRaw, feeRecRaw, relayFeeBPS] = decodeAbiParameters(relayDataParams, data as Hex) as [Address, Address, bigint];
  const recipient = assertNonZeroAddress(recRaw, 'recipient', code);
  const feeRecipient = assertNonZeroAddress(feeRecRaw, 'feeRecipient', code);
  if (relayFeeBPS < 0n || relayFeeBPS > 10_000n) {
    return fail(code, 'relayFeeBPS is out of range');
  }
  if (encodeAbiParameters(relayDataParams, [recipient, feeRecipient, relayFeeBPS]).toLowerCase() !== data.toLowerCase()) {
    return fail(code, 'withdrawal data is not canonically ABI-encoded');
  }
  return { recipient, feeRecipient, relayFeeBPS };
}

/**
 * Strictly decodes calldata against `abi`, verifying the 4-byte selector matches `expectedFunctionName`
 * and rejecting trailing bytes or non-canonical padding.
 */
export function decodeCalldataWithSelector(
  abi: Abi,
  expectedFunctionName: string,
  data: unknown,
): readonly unknown[] {
  if (typeof data !== 'string' || !CALLDATA_HEX.test(data)) {
    return fail('INVALID_INPUT', 'calldata must be hex with a 4-byte selector');
  }
  try {
    const decoded = decodeFunctionData({ abi, data: data as Hex });
    if (decoded.functionName !== expectedFunctionName) {
      return fail('INVALID_INPUT', `unexpected function selector: expected ${expectedFunctionName}`);
    }
    const args = decoded.args ?? [];
    const canonical = encodeFunctionData({ abi, functionName: expectedFunctionName, args });
    if (canonical.toLowerCase() !== data.toLowerCase()) {
      return fail('INVALID_INPUT', 'calldata is not canonically ABI-encoded');
    }
    return args;
  } catch (e) {
    if (e instanceof Error && e.name === 'ExternalPoolError') throw e;
    return fail('INVALID_INPUT', 'calldata does not match ABI or selector');
  }
}
