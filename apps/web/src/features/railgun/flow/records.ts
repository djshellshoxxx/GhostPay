import { COMPOSE_OPERATIONS, type ComposeOperation } from '../contract';

/** What the vault keeps next to the payment journal. All of it is encrypted by the vault. A damaged document reads as null. */
export interface ProfileRecord {
  /** The 0zk address of this wallet. */
  readonly address: string;
  /** Inventory sequence of the last exported backup file. */
  readonly exportedSequence: number | null;
}
export type StepKind = 'approval' | 'settlement';
/** `submissions:<intentDigest>`. The journal of the provider does not give the amount or the hashes back, so the flow keeps them. */
export interface SubmissionRecord {
  readonly op: ComposeOperation;
  readonly asset: string;
  readonly amount: bigint;
  /** Unix seconds. */
  readonly createdAt: number;
  /** Empty until the transactions are known. */
  readonly steps: readonly StepKind[];
  /** One entry per step. */
  readonly hashes: readonly (string | null)[];
  /** Set for a payment from a request. */
  readonly invoice: { readonly digest: string; readonly request: string } | null;
}
/** `invoice:<invoiceDigest>`: the payment that was started for this invoice. */
export interface InvoiceLink { readonly intentDigest: string; readonly requestDigest: string }

const HASH = /^0x[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isText = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

const write = (v: object): Uint8Array => new TextEncoder().encode(JSON.stringify({ v: 1, ...v }));
/** The object of a version 1 document with exactly these keys. */
function read(bytes: Uint8Array | null, keys: readonly string[]): Record<string, unknown> | null {
  if (bytes === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  return typeof v === 'object' && v !== null && Object.keys(v).sort().join() === ['v', ...keys].sort().join() && (v as { v: unknown }).v === 1 ? v as Record<string, unknown> : null;
}

export const encodeProfile = (p: ProfileRecord): Uint8Array => write({ address: p.address, exportedSequence: p.exportedSequence });
export function decodeProfile(bytes: Uint8Array | null): ProfileRecord | null {
  const v = read(bytes, ['address', 'exportedSequence']);
  if (v === null) return null;
  const { address, exportedSequence: n } = v;
  return isText(address, /^0zk1[0-9a-z]{123}$/) && (n === null || isCount(n)) ? { address, exportedSequence: n } : null;
}

export const encodeSubmission = (s: SubmissionRecord): Uint8Array =>
  write({ op: s.op, asset: s.asset, amount: s.amount.toString(), createdAt: s.createdAt, steps: s.steps, hashes: s.hashes, invoice: s.invoice });
export function decodeSubmission(bytes: Uint8Array | null): SubmissionRecord | null {
  const v = read(bytes, ['op', 'asset', 'amount', 'createdAt', 'steps', 'hashes', 'invoice']);
  if (v === null) return null;
  const { op, asset, amount, createdAt, steps, hashes } = v;
  const invoice = v['invoice'] as { readonly digest?: unknown; readonly request?: unknown } | null;
  if (!COMPOSE_OPERATIONS.includes(op as ComposeOperation) || !isText(asset, /^0x[0-9a-f]{40}$/) || !isText(amount, /^(0|[1-9][0-9]{0,77})$/) || !isCount(createdAt) || !Array.isArray(steps) || !Array.isArray(hashes) ||
    steps.length !== hashes.length || steps.some((s) => s !== 'approval' && s !== 'settlement') || hashes.some((h) => h !== null && !isText(h, HASH))) return null;
  if (invoice !== null && (typeof invoice !== 'object' || !isText(invoice.digest, HASH) || !isText(invoice.request, HASH))) return null;
  return {
    op: op as ComposeOperation, asset, amount: BigInt(amount), createdAt, steps: steps as StepKind[], hashes: hashes as (string | null)[],
    invoice: invoice === null ? null : { digest: invoice.digest as string, request: invoice.request as string },
  };
}

export const encodeInvoiceLink = (l: InvoiceLink): Uint8Array => write({ intentDigest: l.intentDigest, requestDigest: l.requestDigest });
export function decodeInvoiceLink(bytes: Uint8Array | null): InvoiceLink | null {
  const v = read(bytes, ['intentDigest', 'requestDigest']);
  if (v === null) return null;
  const { intentDigest, requestDigest } = v;
  return isText(intentDigest, DIGEST) && isText(requestDigest, HASH) ? { intentDigest, requestDigest } : null;
}
