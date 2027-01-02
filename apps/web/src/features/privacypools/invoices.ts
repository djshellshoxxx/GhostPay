/**
 * Invoice wiring: received payments that could be deposited (gated on the chain balance, since a scan claim can be
 * forged), their invoice from the local reconciliation ledger, and a note-to-invoice link in the encrypted pool vault.
 */
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { PublicAnnouncement } from '@ghostpay/core-crypto';
import type { AssetId, NoteState, PoolNote, Vault } from '@ghostpay/external-pools';
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { checkpointKeyId, type ScanMatch } from '../../lib/scanClient';
import { proposeInvoiceMatch, type RegisteredInvoice } from '../../lib/reconciliationMatch';
import { recordFromObservedMatch } from '../../lib/reconciliationLedger';
import { createCurrentReconciliationVault, type VaultRecord } from '../../lib/reconciliationVault';
import { getSessionPublic } from '../../lib/session';
import { SEPOLIA } from './review';

export interface PoolPayment {
  readonly stealthAddress: Address;
  readonly announcement: PublicAnnouncement;
  readonly asset: AssetId;
  readonly paymentTx: Hex;
  readonly match: ScanMatch;
  readonly invoice?: Hex;
}

export interface InvoiceLink {
  readonly invoice?: Hex;
  readonly paymentTx: Hex;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function poolPayments(matches: readonly ScanMatch[], asset: AssetId): PoolPayment[] {
  const seen = new Set<string>();
  return matches.flatMap((match) => {
    const { metadata, announcement, chainId } = match;
    if (chainId !== SEPOLIA || metadata === undefined || announcement.transactionHash === undefined) return [];
    const fits = asset === 'native' ? metadata.kind === 'native' : metadata.kind === 'erc20' && same(metadata.token ?? '', asset);
    const key = match.stealthAddress.toLowerCase();
    if (!fits || seen.has(key)) return [];
    seen.add(key);
    const { schemeId, ephemeralPublicKey, metadata: raw } = announcement;
    const stealthAddress = match.stealthAddress;
    return [{
      stealthAddress, asset, match, paymentTx: announcement.transactionHash,
      announcement: { schemeId, stealthAddress, ephemeralPublicKey, metadata: raw },
    }];
  });
}

const balanceOfAbi = parseAbi(['function balanceOf(address owner) view returns (uint256)']);
const NATIVE_HEX = /^0x[0-9a-fA-F]{1,64}$/;
const WORD_HEX = /^0x[0-9a-fA-F]{64}$/;

export async function readBalances(rpc: Pick<RpcClient, 'request'>, asset: AssetId, addresses: readonly Address[]): Promise<Map<Address, bigint>> {
  return new Map(await Promise.all(addresses.map(async (a) => {
    const raw = asset === 'native'
      ? await rpc.request('eth_getBalance', [a, 'latest'])
      : await rpc.request('eth_call', [{ to: asset, data: encodeFunctionData({ abi: balanceOfAbi, functionName: 'balanceOf', args: [a] }) }, 'latest']);
    if (typeof raw !== 'string') throw new Error('malformed balance response');
    if (asset === 'native') {
      if (!NATIVE_HEX.test(raw)) throw new Error('malformed balance response');
      return [a, BigInt(raw)] as const;
    }
    if (!WORD_HEX.test(raw)) throw new Error('malformed balance response');
    return [a, decodeFunctionResult({ abi: balanceOfAbi, functionName: 'balanceOf', data: raw as Hex })] as const;
  })));
}

/**
 * A linked ledger record wins; otherwise only an unambiguous proposal counts.
 *
 * @param released Ids of confirmed invalidations (the ledger's tombstones): those links no longer hold their invoice.
 */
export function invoiceFor(
  payment: PoolPayment, records: readonly VaultRecord[], invoices: readonly RegisteredInvoice[], released?: ReadonlySet<string>,
): Hex | undefined {
  const record = records.find((r) => same(r.stealthAddress, payment.stealthAddress) && same(r.transactionHash, payment.paymentTx));
  if (record === undefined) return undefined;
  if (record.invoiceDigest !== undefined) return record.invoiceDigest as Hex;
  const proposal = proposeInvoiceMatch(record, invoices, records, released);
  return proposal.kind === 'exact' ? proposal.invoice.invoiceDigest as Hex : undefined;
}

/** Adds invoice ids from the local ledger of the loaded seller keys. Reads this browser's storage only. */
export async function withLedgerInvoices(payments: readonly PoolPayment[]): Promise<PoolPayment[]> {
  const session = getSessionPublic();
  if (session === undefined || payments.length === 0) return [...payments];
  const sellerKeyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
  const vault = await createCurrentReconciliationVault(SEPOLIA, sellerKeyId);
  try {
    const { records, invoices, tombstones } = await vault.readState();
    const released = new Set(tombstones ?? []);
    const context = [...records];
    for (const p of payments) {
      if (records.some((r) => same(r.transactionHash, p.paymentTx) && same(r.stealthAddress, p.stealthAddress))) continue;
      try {
        context.push(recordFromObservedMatch(p.match, sellerKeyId) as never);
      } catch {
        // Direct transfers have no ledger record.
      }
    }
    return payments.map((p) => {
      const invoice = invoiceFor(p, context, invoices, released);
      return invoice === undefined ? p : { ...p, invoice };
    });
  } finally {
    vault.lock();
  }
}

const linkId = (depositor: string): string => `ppv1-invoice:${depositor.toLowerCase()}`;

export async function linkInvoice(vault: Vault, depositor: Address, link: InvoiceLink): Promise<void> {
  // Copied into this realm: the vault checks `instanceof Uint8Array`.
  await vault.putCache(linkId(depositor), new Uint8Array(new TextEncoder().encode(JSON.stringify(link))));
}

export async function readLinks(vault: Vault, depositors: readonly Address[]): Promise<Map<Address, InvoiceLink>> {
  const out = new Map<Address, InvoiceLink>();
  for (const depositor of depositors) {
    const bytes = await vault.getCache(linkId(depositor));
    if (bytes !== undefined) out.set(depositor, JSON.parse(new TextDecoder().decode(bytes)) as InvoiceLink);
  }
  return out;
}

export interface InvoiceStatus {
  readonly invoice: Hex;
  readonly depositor: Address;
  /** Undefined: nothing deposited from that address yet. */
  readonly state: NoteState | undefined;
}

/**
 * The invoice of the payment a deposit came from: the one that payment has now, since the seller may match it later or
 * match it again. The one stored with the deposit is for when this browser no longer knows it.
 */
export function linkedInvoice(link: InvoiceLink, depositor: Address, payments: readonly PoolPayment[]): Hex | undefined {
  return payments.find((p) => same(p.paymentTx, link.paymentTx) && same(p.stealthAddress, depositor))?.invoice ?? link.invoice;
}

export function invoiceStatuses(links: ReadonlyMap<Address, InvoiceLink>, payments: readonly PoolPayment[], notes: readonly PoolNote[]): InvoiceStatus[] {
  /** One address can have several notes; the one still in the pool is what the invoice's money is doing. */
  const stateOf = (depositor: string): NoteState | undefined => {
    const own = notes.filter((n) => same(n.depositor, depositor));
    return (own.find((n) => n.state !== 'exited' && n.state !== 'ragequit') ?? own[0])?.state;
  };
  const linked = [...links].flatMap(([depositor, l]) => {
    const invoice = linkedInvoice(l, depositor, payments);
    return invoice === undefined ? [] : [{ invoice, depositor, state: stateOf(depositor) }];
  });
  // A deposit's link says which payment was deposited: another payment to that address is not in the pool.
  const open = payments.flatMap((p) => (p.invoice === undefined || [...links.keys()].some((d) => same(d, p.stealthAddress))
    ? [] : [{ invoice: p.invoice, depositor: p.stealthAddress, state: stateOf(p.stealthAddress) }]));
  return [...linked, ...open];
}
