import {
  checkAnnouncement,
  decodeMetaAddress,
  deriveStealthPayment,
  encodeMetaAddress,
  parseMetadata,
  type CompressedPoint,
  type DerivedStealthPayment,
  type ParsedMetadata,
  type RandomSource,
  type SecretScalar,
} from '@ghostpay/core-crypto';
import type { Invoice } from '@ghostpay/invoice-schema';
import type { ChainConfig } from './config/chains.js';
import { requireEnabledChain } from './config/chains.js';
import { checkAnnouncementDeep } from './deepscan.js';
import type { DeploymentManifest } from './deployments.js';
import { ChainAdapterError, fail } from './errors.js';
import { FEE_SCHEDULE, grossForNet, routerSplit } from './fees.js';
import { fetchAnnouncements, MAX_PLAUSIBLE_HEAD, type ScanCursor, type ScannedAnnouncement } from './logs.js';
import { buildPaymentTx, type BuiltPayment, type PaymentTx } from './router.js';
import { withSignal, type RpcClient } from './rpc.js';
import type { Address, Hex } from './types.js';

const MAX_BUFFERED_SCAN_MATCHES = 10_000;
const MAX_BUFFERED_SCAN_BATCHES = 100;

/** Chain families a `ChainAdapter` can serve (MULTICHAIN_SPEC section 1). */
export type ChainFamily = 'evm' | 'bitcoin' | 'solana';

/** Parsed recipient (EVM: ERC-5564 scheme-1 meta-address). */
export interface RecipientAddress {
  readonly family: ChainFamily;
  /** Canonical string form. */
  readonly canonical: string;
  readonly spendingPublicKey: CompressedPoint;
  readonly viewingPublicKey: CompressedPoint;
}

/** Invoice as accepted by adapters: already schema-validated by `@ghostpay/invoice-schema`. */
export type ValidatedInvoice = Invoice;

/** Description of what a payer must do, independent of the signing wallet. */
export interface PaymentRequest {
  readonly family: ChainFamily;
  readonly chainId: string;
  /** `'native'` or token address. */
  readonly asset: string;
  /** Amount the payer's wallet spends, in asset base units. */
  readonly grossAmount: bigint;
  /** Amount that reaches the recipient's one-time address. */
  readonly netAmount: bigint;
  /** Protocol fee included in `grossAmount` (0n where not enforceable). */
  readonly feeAmount: bigint;
  /** Contract that receives the call (EVM router). */
  readonly router: Address;
  /** Fee recipient from the verified manifest, for disclosure copy. */
  readonly feeRecipient: Address;
  /** Derives a fresh one-time address and builds the transaction + checked preview. */
  build(opts: BuildOptions): BuiltPayment;
}

/** Per-payment options for {@link PaymentRequest.build}. */
export interface BuildOptions {
  readonly deadline: bigint;
  readonly now?: bigint;
  readonly minNet?: bigint;
  readonly permitSignature?: Hex;
  readonly buffer?: { readonly bufferWei: bigint; readonly maxBufferWei?: bigint };
  /** Injectable randomness for the ephemeral key (tests only). */
  readonly rng?: RandomSource;
}

/** Keys needed to detect payments. The viewing secret never leaves this call. */
export interface ViewCapability {
  readonly viewingSecret: SecretScalar;
  readonly spendingPublicKey: CompressedPoint;
}

/** Block range to scan. */
export interface ScanRange {
  readonly fromBlock: bigint;
  /** Inclusive; defaults to the chain head. */
  readonly toBlock?: bigint;
  /**
   * Deep scan (D4): for announcements whose caller is the router, ignore the view tag. Costs one extra ECDH and point
   * multiplication per such announcement. Other announcements stay tag-filtered.
   */
  readonly deep?: boolean;
}

/** A payment that matches the viewing key. */
export interface DetectedPayment {
  readonly stealthAddress: Address;
  readonly announcement: ScannedAnnouncement;
  /** Parsed router metadata, or `undefined` if the metadata is not in GhostPay router layout. */
  readonly metadata: ParsedMetadata | undefined;
  /** True when the announce call came from this chain's GhostPay router. */
  readonly viaRouter: boolean;
  /**
   * Deep scans only: false when the payer published a wrong view tag (found only because the tag was ignored).
   * Absent for ordinary tag-filtered matches.
   */
  readonly tagMatches?: boolean;
}

/**
 * Status of a fee line on a chain. `available` means the manifest carries a policy-account deployment, so the line
 * exists on-chain; this client does not build or enforce policy-account flows yet (audit gap G-13).
 */
export type FeeStatus = 'enforced' | 'available' | 'not_enforceable' | 'not_deployed';

/** Which fees can honestly be charged on this chain (never advertise an uncollectable fee). */
export interface FeeCapability {
  readonly checkout: FeeStatus;
  /** Checkout fee in bps when enforced. */
  readonly checkoutBps?: number;
  readonly gasSponsorship: FeeStatus;
  readonly flatSecurity: FeeStatus;
}

/** Generic adapter (docs/MULTICHAIN_SPEC.md section 1). */
export interface ChainAdapter {
  readonly family: ChainFamily;
  /** EVM numeric id as string; `"btc-mainnet"`; `"sol-mainnet"`. */
  readonly chainId: string;
  parseRecipient(input: string): RecipientAddress;
  buildPaymentRequest(inv: ValidatedInvoice, opts?: RequestOptions): PaymentRequest;
  scan(range: ScanRange, keys: ViewCapability, signal: AbortSignal): AsyncIterable<DetectedPayment>;
  readonly fees: FeeCapability;
}

/** Extra inputs for {@link ChainAdapter.buildPaymentRequest}. */
export interface RequestOptions {
  /** Token amount for `fiat_quote` invoices, computed from a fresh `quote.ts` price by the caller. */
  readonly quotedTokenAmount?: bigint;
}

/** Dependencies of the EVM adapter. */
export interface EvmAdapterDeps {
  readonly chain: ChainConfig;
  readonly deployment: DeploymentManifest;
  readonly client: RpcClient;
}

/**
 * Creates the EVM adapter.
 *
 * @remarks Fails closed unless the chain is enabled and chain, deployment and client agree.
 * Invoice amount semantics (see DEVIATIONS): `fixed_token.tokenAmount` is what the SELLER should
 * receive when `feePolicy = payer_pays` (gross = smallest amount whose net covers it) and the GROSS
 * the payer spends when `seller_pays`. `fiat_quote` invoices need `quotedTokenAmount`, interpreted
 * the same way.
 *
 * @param deps Chain, verified manifest and verified client.
 * @returns A `ChainAdapter` of family `evm`.
 * @throws {ChainAdapterError} `CHAIN_DISABLED` or `CHAIN_MISMATCH`.
 */
export function createEvmAdapter(deps: EvmAdapterDeps): ChainAdapter {
  const chain = requireEnabledChain(deps.chain.chainId);
  if (deps.deployment.chainId !== chain.chainId || deps.client.chainId !== chain.chainId) {
    return fail('CHAIN_MISMATCH', 'chain, deployment and client must agree');
  }
  const { deployment, client } = deps;

  return {
    family: 'evm',
    chainId: String(chain.chainId),
    fees: {
      checkout: 'enforced',
      checkoutBps: Number(FEE_SCHEDULE.ROUTER_FEE_BPS),
      gasSponsorship: 'enforced',
      flatSecurity: deployment.policy === undefined ? 'not_deployed' : 'available',
    },

    parseRecipient(input) {
      const keys = decodeMetaAddress(input);
      return {
        family: 'evm',
        canonical: encodeMetaAddress(keys),
        spendingPublicKey: keys.spendingPublicKey,
        viewingPublicKey: keys.viewingPublicKey,
      };
    },

    buildPaymentRequest(inv, opts = {}) {
      if (inv.chainId !== chain.chainId) return fail('CHAIN_MISMATCH', 'invoice is for another chain');
      let wanted: bigint;
      if (inv.amountPolicy.mode === 'fixed_token') wanted = BigInt(inv.amountPolicy.tokenAmount);
      else if (opts.quotedTokenAmount !== undefined && opts.quotedTokenAmount > 0n) wanted = opts.quotedTokenAmount;
      else return fail('INVALID_INPUT', 'fiat_quote invoice needs quotedTokenAmount');
      const gross = inv.feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted;
      const split = routerSplit(gross);
      decodeMetaAddress(inv.metaAddress); // fail early on a malformed meta-address
      return {
        family: 'evm',
        chainId: String(chain.chainId),
        asset: inv.token,
        grossAmount: split.gross,
        netAmount: split.net,
        feeAmount: split.fee,
        router: deployment.router,
        feeRecipient: deployment.feeRecipient,
        build(b) {
          const payment: DerivedStealthPayment = deriveStealthPayment(inv.metaAddress, b.rng);
          return buildPaymentTx({
            chain,
            deployment,
            invoice: inv,
            payment,
            grossAmount: split.gross,
            deadline: b.deadline,
            ...(b.now === undefined ? {} : { now: b.now }),
            ...(b.minNet === undefined ? {} : { minNet: b.minNet }),
            ...(b.permitSignature === undefined ? {} : { permitSignature: b.permitSignature }),
            ...(b.buffer === undefined ? {} : { buffer: b.buffer }),
          });
        },
      };
    },

    async *scan(range, keys, signal) {
      if (signal.aborted) return;
      if (typeof range.fromBlock !== 'bigint' || range.fromBlock < 0n ||
          (range.toBlock !== undefined && (typeof range.toBlock !== 'bigint' || range.toBlock < 0n))) {
        fail('INVALID_INPUT', 'invalid scan range');
      }
      const isAbort = (e: unknown): boolean => signal.aborted && e instanceof ChainAdapterError && e.code === 'ABORTED';
      const scopedClient = withSignal(client, signal);
      let observedHead: bigint;
      try {
        observedHead = await scopedClient.blockNumber();
      } catch (e) {
        if (isAbort(e)) return;
        throw e;
      }
      if (signal.aborted) return;
      if (observedHead > MAX_PLAUSIBLE_HEAD) fail('RPC_FAILURE', 'implausible chain head');
      const end = range.toBlock !== undefined && range.toBlock < observedHead ? range.toBlock : observedHead;
      if (range.fromBlock > end) return;
      let cursor: ScanCursor = { nextBlock: range.fromBlock };
      const pending: DetectedPayment[] = [];
      const checkpoints: { number: bigint; hash: Hex }[] = [];
      let batches = 0;
      for (;;) {
        if (signal.aborted) return;
        const prevNextBlock = cursor.nextBlock;
        let res: Awaited<ReturnType<typeof fetchAnnouncements>>;
        try {
          res = await fetchAnnouncements({ chain, client: scopedClient, announcer: deployment.announcer, cursor, toBlock: end, signal });
        } catch (e) {
          // A cancelled scan ends quietly, like every other abort check in this generator.
          if (isAbort(e)) return;
          throw e;
        }
        if (res.reorg !== undefined) fail('RPC_FAILURE', 'chain reorganised during scan; retry from the rollback point');
        batches++;
        if (batches > MAX_BUFFERED_SCAN_BATCHES) fail('RPC_FAILURE', 'scan batch cap reached; split the requested range');
        for (const a of res.announcements) {
          if (signal.aborted) return;
          const viaRouter = a.caller.toLowerCase() === deployment.router.toLowerCase();
          let stealthAddress: Address;
          let tagMatches: boolean | undefined;
          if (range.deep === true && viaRouter) {
            const deepHit = checkAnnouncementDeep(a, keys.viewingSecret, keys.spendingPublicKey);
            if (!deepHit.matches) continue;
            stealthAddress = deepHit.stealthAddress;
            tagMatches = deepHit.tagMatches;
          } else {
            const hit = checkAnnouncement(a, keys.viewingSecret, keys.spendingPublicKey);
            if (!hit.matches) continue;
            stealthAddress = hit.stealthAddress;
          }
          let metadata: ParsedMetadata | undefined;
          try {
            metadata = parseMetadata(a.metadata);
          } catch {
            metadata = undefined;
          }
          if (pending.length >= MAX_BUFFERED_SCAN_MATCHES) fail('RPC_FAILURE', 'scan match cap reached; split the requested range');
          pending.push({
            stealthAddress,
            announcement: a,
            metadata,
            viaRouter,
            ...(tagMatches === undefined ? {} : { tagMatches }),
          });
        }
        cursor = res.cursor;
        if (res.cursor.last !== undefined) checkpoints.push(res.cursor.last);
        if (!res.truncated || cursor.nextBlock > end) break;
        if (cursor.nextBlock <= prevNextBlock || (batches > 1 && cursor.last === undefined)) {
          fail('RPC_FAILURE', 'scan made no forward progress');
        }
      }
      // The node's head can fall back between the adapter's read and the fetch's (a lagging load-balanced backend, or a
      // hostile one): the fetch then ends at the lower head with `truncated: false`. Never report [from..end] as scanned
      // then; nothing is yielded and the caller must retry (so no checkpoint can advance past the unscanned blocks).
      if (cursor.nextBlock <= end) fail('RPC_FAILURE', 'node head fell below the scan range; scan incomplete, retry');
      // A later page can discover a fork deeper than the preceding page checkpoint. Verify all
      // checkpoints once more before releasing any match from this bounded scan.
      for (const checkpoint of checkpoints) {
        if (signal.aborted) return;
        let canonical: Awaited<ReturnType<RpcClient['getBlock']>>;
        try {
          canonical = await scopedClient.getBlock(checkpoint.number);
        } catch (e) {
          if (isAbort(e)) return;
          throw e;
        }
        if (canonical === null || canonical.hash.toLowerCase() !== checkpoint.hash.toLowerCase()) {
          fail('RPC_FAILURE', 'chain reorganised during scan; discard results and retry');
        }
      }
      for (const payment of pending) {
        if (signal.aborted) return;
        yield payment;
      }
    },
  };
}

/** Re-exported for callers that only need the tx shape. */
export type { PaymentTx };
