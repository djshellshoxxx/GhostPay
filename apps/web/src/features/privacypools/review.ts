/**
 * The last check before a key signs: every transaction is rebuilt here from manifest-pinned addresses and the values the
 * user chose, and must match byte for byte. The calldata shown in the review is the calldata that gets signed (D10).
 */
import type { AssetId, ManifestEntry, PreparedTx } from '@ghostpay/external-pools';
import { decodeCalldataWithSelector, entrypointAbi, erc20Abi, poolAbi } from '@ghostpay/external-pools-privacypools';
import { decodeFunctionData, encodeFunctionData, getAddress, type Abi, type Address, type Hex } from 'viem';
import { UserFacingError } from '../../lib/errors';

export const SEPOLIA = 11155111;
/** D3: the only token offered (Circle test USDC on Sepolia). */
export const USDC_SEPOLIA = getAddress('0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238');

export type TxFields = Pick<PreparedTx, 'from' | 'to' | 'data' | 'value' | 'chainId'>;

export interface DepositExpectation {
  readonly asset: AssetId;
  readonly amount: bigint;
  readonly depositor: Address;
  readonly precommitment: bigint;
}

export interface NoteFacts {
  readonly pool: Address;
  readonly commitment: bigint;
  readonly value: bigint;
  readonly label: bigint;
}

function refuse(): never {
  throw new UserFacingError({ key: 'privacyPools.error.reviewMismatch' });
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export const assetPool = (entry: ManifestEntry, asset: AssetId): Address =>
  entry.contracts[asset === 'native' ? 'pool:native' : `pool:${asset.toLowerCase()}`] ?? refuse();

export function assertSameTx(actual: TxFields, expected: TxFields): void {
  if (!same(actual.from, expected.from) || !same(actual.to, expected.to) || !same(actual.data, expected.data) ||
    actual.value !== expected.value || actual.chainId !== expected.chainId) refuse();
}

/** @throws UserFacingError unless `txs` are exactly the deposit (ETH) or exact approval plus deposit (token). */
export function assertPlanTxs(entry: ManifestEntry, want: DepositExpectation, txs: readonly PreparedTx[]): void {
  assetPool(entry, want.asset);
  const entrypoint = entry.contracts['entrypoint'] ?? refuse();
  const base = { from: want.depositor, chainId: entry.chainId };
  const expected: TxFields[] = want.asset === 'native'
    ? [{ ...base, to: entrypoint, value: want.amount, data: encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [want.precommitment] }) }]
    : [
        { ...base, to: want.asset, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [entrypoint, want.amount] }) },
        { ...base, to: entrypoint, value: 0n, data: encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [want.asset, want.amount, want.precommitment] }) },
      ];
  if (txs.length !== expected.length) refuse();
  expected.forEach((e, i) => { assertSameTx(txs[i]!, e); });
}

/** @throws UserFacingError unless `tx` sets the Entrypoint's allowance from `owner` on this token to zero, and nothing else. */
export function assertAllowanceResetTx(entry: ManifestEntry, asset: Address, owner: Address, tx: PreparedTx): void {
  assetPool(entry, asset);
  const entrypoint = entry.contracts['entrypoint'] ?? refuse();
  assertSameTx(tx, { from: owner, chainId: entry.chainId, to: asset, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [entrypoint, 0n] }) });
}

/**
 * A ragequit cannot be rebuilt (it carries a fresh proof), so its target, value and public signals are checked against
 * the note instead.
 */
export function assertRagequitTx(entry: ManifestEntry, note: NoteFacts, depositor: Address, tx: PreparedTx): void {
  const pinned = Object.entries(entry.contracts).some(([name, address]) => name.startsWith('pool:') && same(address, note.pool));
  if (!pinned || !same(tx.to, note.pool) || !same(tx.from, depositor) || tx.value !== 0n || tx.chainId !== entry.chainId) refuse();
  let signals: readonly bigint[];
  try {
    const [proof] = decodeCalldataWithSelector(poolAbi, 'ragequit', tx.data) as [{ pubSignals: readonly bigint[] }];
    signals = proof.pubSignals;
  } catch {
    return refuse();
  }
  const [commitment, , value, label] = signals;
  if (commitment !== note.commitment || value !== note.value || label !== note.label) refuse();
}

/** Function name and arguments, for the review screen. Unknown calldata is shown by its selector. */
export function describeTx(tx: { readonly data: Hex }): { readonly fn: string; readonly args: readonly string[] } {
  for (const abi of [entrypointAbi, erc20Abi, poolAbi] as readonly Abi[]) {
    try {
      const d = decodeFunctionData({ abi, data: tx.data });
      // The ragequit argument is a proof struct: its bytes are shown raw.
      const args = (d.args ?? []).flatMap((a: unknown) => (typeof a === 'string' || typeof a === 'bigint' || typeof a === 'number' || typeof a === 'boolean' ? [String(a)] : []));
      return { fn: d.functionName, args };
    } catch {
      // Not this ABI.
    }
  }
  return { fn: tx.data.slice(0, 10), args: [] };
}
