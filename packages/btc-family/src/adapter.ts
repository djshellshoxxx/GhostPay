import { decodeAddress, encodeAddress } from './address.js';
import type {
  BitcoinChainAdapter,
  BitcoinInvoice,
  BitcoinPaymentRequest,
  DetectedBitcoinPayment,
  FeeCapability,
  RecipientAddress,
  RequestOptions,
  ScanRange,
  ViewCapability,
} from './adapter-types.js';
import { fail } from './errors.js';
import { isRecord, readOwnProp, requireOwnProp, snapshotScalar } from './guards.js';
import { createLabelTable } from './labels.js';
import { assertFundsAllowed, defineChainParams, type ChainParams } from './params.js';
import { scanBlocks, type TweakSource } from './scan.js';
import { zeroize, type CompressedPoint, type SecretScalar } from './secret.js';

/** Dependencies of {@link createBtcFamilyAdapter}. */
export interface BtcFamilyAdapterDeps {
  /** Where to read block tweak data from. Without it `scan` fails with `UNSUPPORTED`. */
  readonly source?: TweakSource;
}

/** Largest amount accepted in a request (2^63 - 1; no chain here can exceed it). */
const MAX_AMOUNT = (1n << 63n) - 1n;

/**
 * Fee capability for every Bitcoin-family chain: nothing can be enforced because the payer's
 * wallet builds the transaction.
 */
export const BTC_FAMILY_FEES: FeeCapability = Object.freeze({
  checkout: 'not_enforceable',
  gasSponsorship: 'not_enforceable',
  flatSecurity: 'not_enforceable',
});

function toHeight(v: unknown): number {
  if (typeof v !== 'bigint' || v < 0n || v > 0xffffffffn) return fail('INVALID_INPUT');
  return Number(v);
}

/**
 * Creates a structural `ChainAdapter`-shaped adapter for one Bitcoin-family chain.
 *
 * @remarks `chainId` is `params.id` (for example `ltc-testnet`). Addresses and invoices of
 * another chain are rejected (`NETWORK_MISMATCH` / `CHAIN_MISMATCH`). `buildPaymentRequest`
 * refuses experimental mainnet params (`EXPERIMENTAL_CHAIN`); `parseRecipient` and `scan` stay
 * available so research tooling can run. Requests carry no fee.
 *
 * @param params Chain parameters.
 * @param deps Optional tweak source.
 * @returns The adapter (`family: 'bitcoin'`).
 * @security Scanning keeps the scan secret inside this process; the source only sees heights.
 */
export function createBtcFamilyAdapter(
  params: ChainParams,
  deps: BtcFamilyAdapterDeps = {},
): BitcoinChainAdapter {
  const chain = defineChainParams(params);
  if (!isRecord(deps)) return fail('INVALID_INPUT');
  const sourceEntry = readOwnProp(deps, 'source', 'INVALID_INPUT');
  const source = sourceEntry.present ? (sourceEntry.value as TweakSource | undefined) : undefined;
  if (source !== undefined && !isRecord(source)) return fail('INVALID_INPUT');
  return {
    family: 'bitcoin',
    chainId: chain.id,
    fees: BTC_FAMILY_FEES,

    parseRecipient(input: string): RecipientAddress {
      const a = decodeAddress(chain, input);
      return {
        family: 'bitcoin',
        canonical: encodeAddress(chain, a.scanPublicKey, a.spendPublicKey),
        spendingPublicKey: a.spendPublicKey,
        viewingPublicKey: a.scanPublicKey,
      };
    },

    buildPaymentRequest(inv: BitcoinInvoice, opts: RequestOptions = {}): BitcoinPaymentRequest {
      assertFundsAllowed(chain);
      if (!isRecord(inv)) return fail('INVALID_INPUT');
      if (!isRecord(opts)) return fail('INVALID_INPUT');
      const invChainId = requireOwnProp(inv, 'chainId', 'CHAIN_MISMATCH');
      if (invChainId !== chain.id) return fail('CHAIN_MISMATCH');
      const invAddress = requireOwnProp(inv, 'address', 'INVALID_ADDRESS');
      const amountEntry = readOwnProp(inv, 'amountSats', 'INVALID_AMOUNT');
      const quotedEntry = readOwnProp(opts, 'quotedTokenAmount', 'INVALID_AMOUNT');
      const recipient = decodeAddress(chain, invAddress as string);
      const amount =
        amountEntry.present && amountEntry.value !== undefined
          ? amountEntry.value
          : quotedEntry.present
            ? quotedEntry.value
            : undefined;
      if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_AMOUNT) {
        return fail('INVALID_AMOUNT');
      }
      return {
        family: 'bitcoin',
        chainId: chain.id,
        asset: 'native',
        grossAmount: amount,
        netAmount: amount,
        feeAmount: 0n,
        address: encodeAddress(chain, recipient.scanPublicKey, recipient.spendPublicKey),
        experimental: chain.experimental,
      };
    },

    async *scan(
      range: ScanRange,
      keys: ViewCapability,
      signal: AbortSignal,
    ): AsyncGenerator<DetectedBitcoinPayment> {
      if (source === undefined) return fail('UNSUPPORTED');
      if (!isRecord(range) || !isRecord(keys)) return fail('INVALID_INPUT');
      const fromBlock = requireOwnProp(range, 'fromBlock', 'INVALID_INPUT');
      const toBlockEntry = readOwnProp(range, 'toBlock', 'INVALID_INPUT');
      const toBlock = toBlockEntry.present ? toBlockEntry.value : undefined;
      const fromHeight = toHeight(fromBlock);
      const toHeightVal = toBlock === undefined ? undefined : toHeight(toBlock);

      const viewingSecretCopy = snapshotScalar(
        requireOwnProp(keys, 'viewingSecret', 'INVALID_INPUT'),
        'INVALID_SCALAR',
      );
      try {
        const spendingPublicKey = requireOwnProp(
          keys,
          'spendingPublicKey',
          'INVALID_INPUT',
        ) as CompressedPoint;
        const labelsEntry = readOwnProp(keys, 'labels', 'INVALID_LABEL');
        const rawLabels =
          labelsEntry.present && labelsEntry.value !== undefined
            ? (labelsEntry.value as readonly number[])
            : [];
        const labels = createLabelTable(viewingSecretCopy as SecretScalar, rawLabels);
        const iterator = scanBlocks({
          source,
          keys: { scanSecret: viewingSecretCopy as SecretScalar, spendPublicKey: spendingPublicKey, labels },
          fromHeight,
          ...(toHeightVal === undefined ? {} : { toHeight: toHeightVal }),
          signal,
        });
        for await (const r of iterator) {
          yield {
            family: 'bitcoin',
            blockHeight: BigInt(r.height),
            blockHash: r.blockHash,
            ...(r.txid === undefined ? {} : { txid: r.txid }),
            ...(r.vout === undefined ? {} : { vout: r.vout }),
            ...(r.amountSats === undefined ? {} : { amountSats: r.amountSats }),
            xOnlyPublicKey: r.xOnlyPublicKey,
            k: r.k,
            label: r.label,
            spendTweak: r.spendTweak,
          };
        }
      } finally {
        zeroize(viewingSecretCopy);
      }
    },
  };
}
