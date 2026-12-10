import { ALLOWED_CHAIN_IDS } from '@ghostpay/amount-blur';
import { createInvoice, parseFragment, type EncodeOptions, type Invoice } from '@ghostpay/invoice-schema';
import { checkReviewed, digestPlan, PolicyReviewError, POLICY_REVISION } from './review.js';

export interface InvoicePolicy {
  readonly revision: typeof POLICY_REVISION;
  readonly mode: 'minimal' | 'compatible';
  readonly chainId: number;
  /** Caller advances this generation on lock, reload or identity change. */
  readonly sessionEpoch: number;
  /** Locally trusted invoice-signing key. Never obtain this pin from the incoming link. */
  readonly signer: string;
}

export interface OpenOptions {
  readonly passphrase?: string;
  /** Abort on lock or scope change, including while the envelope is being decrypted. */
  readonly signal?: AbortSignal;
}

function checkActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PolicyReviewError('CANCELLED');
}

const fields = {
  v: 'keep', chainId: 'keep', schemeId: 'keep', metaAddress: 'keep', nonce: 'regenerate',
  fiat: 'keep', token: 'keep', amountPolicy: 'keep', quote: 'keep', expiresAt: 'keep',
  lineItems: 'clear-contents', tax: 'keep', feePolicy: 'keep', memo: 'omit',
  signer: 'keep', bufferPolicy: 'keep',
} as const satisfies Record<keyof Invoice, 'keep' | 'regenerate' | 'clear-contents' | 'omit'>;

async function inspect(fragment: string, policy: InvoicePolicy, options: OpenOptions) {
  const names = ['revision', 'mode', 'chainId', 'sessionEpoch', 'signer'] as const;
  if (!policy || typeof policy !== 'object' || Reflect.ownKeys(policy).length !== names.length ||
      !names.every(key => Object.hasOwn(policy, key))) throw new PolicyReviewError('INVALID_POLICY');
  const { revision, mode, chainId, signer, sessionEpoch } = policy;
  if (revision !== POLICY_REVISION || !Number.isSafeInteger(sessionEpoch) || sessionEpoch < 0 ||
      (mode !== 'compatible' && mode !== 'minimal') ||
      typeof signer !== 'string' || signer.length !== 66 || !/^(02|03)[0-9a-f]{64}$/.test(signer))
    throw new PolicyReviewError('INVALID_POLICY');
  if (!ALLOWED_CHAIN_IDS.includes(chainId)) throw new PolicyReviewError('WRONG_CHAIN');
  const { passphrase, signal } = options;
  checkActive(signal);
  const parsed = await parseFragment(fragment, {
    pinnedSigners: [signer], requirePinnedSigner: true, ...(passphrase === undefined ? {} : { passphrase }),
  });
  checkActive(signal);
  const invoice = parsed.invoice;
  if (invoice.chainId !== chainId) throw new PolicyReviewError('WRONG_CHAIN');
  const retained: string[] = [];
  const omitted: string[] = [];
  const emptied: string[] = [];
  for (const [key, action] of Object.entries(fields)) {
    if (!Object.hasOwn(invoice, key) || action === 'regenerate') continue;
    if (mode === 'minimal' && action === 'omit') omitted.push(key);
    else if (mode === 'minimal' && action === 'clear-contents' && invoice.lineItems.length) emptied.push(key);
    else retained.push(key);
  }
  const protection = parsed.passphraseProtected ? 'passphrase' : parsed.encrypted ? 'key-in-link' : 'plaintext';
  // The authenticated fragment binds all original bytes, including its encryption mode and signature.
  const review = Object.freeze({
    digest: digestPlan('invoice', [chainId, signer, sessionEpoch, mode, fragment]),
    retained: Object.freeze(retained), omitted: Object.freeze(omitted), emptied: Object.freeze(emptied),
    regenerated: Object.freeze(['nonce', 'signature'] as const), protection,
    warnings: Object.freeze(['RECIPIENT_SEES_RETAINED_FIELDS', 'REISSUE_DOES_NOT_REVOKE_SOURCE'] as const),
  });
  return { invoice, review };
}

/** Local field IDs and source protection only. No private values, key or fragment are returned. */
export async function reviewInvoice(fragment: string, policy: InvoicePolicy, options: OpenOptions = {}) {
  const { signal } = options;
  try {
    return (await inspect(fragment, policy, options)).review;
  } finally {
    checkActive(signal);
  }
}

/** Reopen the current input under the current policy, then create a fresh unsigned invoice for the issuer. */
export async function prepareReviewedInvoice(fragment: string, policy: InvoicePolicy, approvedDigest: string, options: OpenOptions = {}) {
  const { signal } = options;
  let inspected: Awaited<ReturnType<typeof inspect>>;
  try {
    inspected = await inspect(fragment, policy, options);
  } finally {
    checkActive(signal);
  }
  const { review, invoice } = inspected;
  checkReviewed(review.digest, approvedDigest);
  // Apply precisely the actions reported by the review. The old signature is never copied.
  const projection = { ...invoice };
  if (review.omitted.includes('memo')) delete projection.memo;
  if (review.emptied.includes('lineItems')) projection.lineItems = [];
  return { unsignedInvoice: createInvoice(projection), protection: review.protection };
}

/** Translate the reviewed protection level into the existing issuer's encoding options. */
export function reissueEncodingOptions(protection: 'plaintext' | 'key-in-link' | 'passphrase', passphrase?: string): EncodeOptions {
  if (protection === 'passphrase') {
    if (typeof passphrase !== 'string' || passphrase.length === 0) throw new PolicyReviewError('PASSPHRASE_REQUIRED');
    return { encrypt: true, passphrase };
  }
  if (passphrase !== undefined) throw new PolicyReviewError('INVALID_POLICY');
  if (protection === 'key-in-link') return { encrypt: true };
  if (protection === 'plaintext') return { encrypt: false };
  throw new PolicyReviewError('INVALID_POLICY');
}
