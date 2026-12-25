import type {
  FeeCapability,
  RecipientAddress,
  RequestOptions,
  ScanRange,
  SolanaBuildOptions,
  SolanaChainAdapter,
  SolanaInvoice,
  SolanaPaymentRequest,
  ViewCapability,
} from './adapter-types.js';
import { fail } from './errors.js';
import { decodeMetaAddress, encodeMetaAddress, type SolanaCluster } from './meta-address.js';
import { TOKEN_PROGRAMS } from './programs.js';
import { getMinimumBalanceForRentExemption, type SolanaRpc } from './rpc.js';
import { fetchAnnouncements, scanAnnouncements, type DetectedSolanaPayment } from './scan.js';
import { buildStealthPaymentTx, parseSolanaAddress, type BuiltStealthPayment } from './tx.js';

/** Dependencies of {@link createSolanaAdapter}. */
export interface SolanaAdapterDeps {
  readonly cluster: SolanaCluster;
  /** Without it, `scan` fails with `UNSUPPORTED` and native builds need `rentExemptMinimum`. */
  readonly rpc?: SolanaRpc;
  /** Mainnet is refused unless explicitly enabled (proof of concept, not audited). */
  readonly allowMainnet?: boolean;
  /** Address whose history `scan` pages (default: SPL memo program). */
  readonly announcementIndexAddress?: string;
}

/**
 * Fee capability: no fee program is deployed (an on-chain fee split needs an audited program,
 * MULTICHAIN_SPEC section 4), and sponsored fee payment exists only as a transaction option with
 * no relayer service behind it.
 */
export const SOLANA_FEES: FeeCapability = {
  checkout: 'not_deployed',
  gasSponsorship: 'not_deployed',
  flatSecurity: 'not_deployed',
};

const U64_MAX = (1n << 64n) - 1n;

/** Chain id string for a cluster. */
export function solanaChainId(cluster: SolanaCluster): string {
  return `sol-${cluster}`;
}

/**
 * Creates the Solana stealth {@link SolanaChainAdapter} (PROOF OF CONCEPT, NOT AUDITED).
 *
 * @remarks Never sends transactions: `build()` returns an unsigned transaction for the payer's
 * wallet. Invoices and meta-addresses for another cluster are rejected.
 * @throws {SolanaStealthError} `CHAIN_DISABLED` for mainnet without `allowMainnet`.
 */
export function createSolanaAdapter(deps: SolanaAdapterDeps): SolanaChainAdapter {
  const { cluster, rpc } = deps;
  if (cluster === 'mainnet' && deps.allowMainnet !== true) return fail('CHAIN_DISABLED');
  const chainId = solanaChainId(cluster);
  return {
    family: 'solana',
    chainId,
    fees: SOLANA_FEES,

    parseRecipient(input: string): RecipientAddress {
      const m = decodeMetaAddress(input, cluster);
      return {
        family: 'solana',
        canonical: encodeMetaAddress(m.cluster, m.spendPublicKey, m.viewPublicKey),
        spendingPublicKey: m.spendPublicKey,
        viewingPublicKey: m.viewPublicKey,
      };
    },

    buildPaymentRequest(inv: SolanaInvoice, opts: RequestOptions = {}): SolanaPaymentRequest {
      if (inv.chainId !== chainId) return fail('CHAIN_MISMATCH');
      const recipient = decodeMetaAddress(inv.recipient, cluster);
      const amount = inv.amount ?? opts.quotedTokenAmount;
      if (typeof amount !== 'bigint' || amount <= 0n || amount > U64_MAX) return fail('INVALID_AMOUNT');
      const rawAsset = inv.asset;
      if (typeof rawAsset !== 'object' || rawAsset === null) return fail('INVALID_INPUT');
      let safeAsset: typeof rawAsset;
      let assetLabel: string;
      if (rawAsset.kind === 'native') {
        safeAsset = { kind: 'native' };
        assetLabel = 'native';
      } else if (rawAsset.kind === 'spl') {
        const mint = parseSolanaAddress(rawAsset.mint);
        const tokenProgram = parseSolanaAddress(rawAsset.tokenProgram);
        if (!TOKEN_PROGRAMS.includes(tokenProgram)) return fail('INVALID_ADDRESS');
        const decimals = rawAsset.decimals;
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return fail('INVALID_INPUT');
        safeAsset = { kind: 'spl', mint, decimals, tokenProgram };
        assetLabel = mint;
      } else {
        return fail('INVALID_INPUT');
      }
      return {
        family: 'solana',
        chainId,
        asset: assetLabel,
        grossAmount: amount,
        netAmount: amount,
        feeAmount: 0n,
        async build(b: SolanaBuildOptions): Promise<BuiltStealthPayment> {
          let rentExemptMinimum = b.rentExemptMinimum;
          if (safeAsset.kind === 'native' && rentExemptMinimum === undefined) {
            if (rpc === undefined) return fail('INVALID_INPUT');
            rentExemptMinimum = await getMinimumBalanceForRentExemption(rpc, 0);
          }
          const feePayer = b.feePayer;
          const payerTokenAccount = b.payerTokenAccount;
          const rng = b.rng;
          return buildStealthPaymentTx({
            payer: b.payer,
            ...(feePayer === undefined ? {} : { feePayer }),
            spendPublicKey: recipient.spendPublicKey,
            viewPublicKey: recipient.viewPublicKey,
            asset: safeAsset,
            amount,
            lifetime: b.lifetime,
            ...(rentExemptMinimum === undefined ? {} : { rentExemptMinimum }),
            ...(payerTokenAccount === undefined ? {} : { payerTokenAccount }),
            ...(rng === undefined ? {} : { rng }),
          });
        },
      };
    },

    /** Skips listed transactions that the server does not return; use `fetchAnnouncements` with `onUnread` to learn of them. */
    scan(range: ScanRange, keys: ViewCapability, signal: AbortSignal): AsyncIterable<DetectedSolanaPayment> {
      if (rpc === undefined) return fail('UNSUPPORTED');
      const toBlock = range.toBlock;
      const indexAddress = deps.announcementIndexAddress;
      const records = fetchAnnouncements(rpc, {
        fromSlot: range.fromBlock,
        ...(toBlock === undefined ? {} : { toSlot: toBlock }),
        ...(indexAddress === undefined ? {} : { indexAddress }),
        signal,
      });
      return scanAnnouncements(records, keys.viewingSecret, keys.spendingPublicKey, signal);
    },
  };
}
