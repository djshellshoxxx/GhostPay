import { createInvoice, encodeFragment, parseFragment, signInvoice, verifyInvoiceSignature } from '@ghostpay/invoice-schema';
import { checkReviewedTiming, prepareReviewedInvoice, reissueEncodingOptions, reviewInvoice, reviewTiming, POLICY_REVISION } from '../dist/index.js';
import { key, policy, sample } from '../src/fixture.testutil.js';

export async function run() {
  const original = signInvoice(createInvoice(sample), key);
  const input = await encodeFragment(original, { encrypt: true });
  const preview = await reviewInvoice(input, policy);
  const prepared = await prepareReviewedInvoice(input, policy, preview.digest);
  const reopened = await parseFragment(await encodeFragment(signInvoice(prepared.unsignedInvoice, key), reissueEncodingOptions(prepared.protection)),
    { requirePinnedSigner: true, pinnedSigners: [policy.signer] });
  const draft = reopened.invoice;
  const economics = 'sha256:' + '1'.repeat(64);
  const timing = { revision: POLICY_REVISION, chainId: policy.chainId, operationDigest: economics, startMs: 100,
    earliestMs: 100, latestMs: 120, invoiceExpiresAtMs: 130, quoteExpiresAtMs: 121, maxJitterMs: 2,
    nominalOffsetsMs: [1, 18], sampledOffsetsMs: [0, 20] };
  const approved = reviewTiming(JSON.stringify(timing), 99);
  let feeChangeRefused = false;
  try { checkReviewedTiming(JSON.stringify({ ...timing, operationDigest: 'sha256:' + '2'.repeat(64) }), 100, approved); }
  catch (e) { feeChangeRefused = e instanceof Error && e.message === 'REVIEW_REQUIRED'; }
  return {
    disclosed: [preview.omitted, preview.emptied], encrypted: reopened.encrypted && prepared.protection === 'key-in-link',
    verified: reopened.trust === 'trusted-seller', privateFieldsRemoved: draft.memo === undefined && draft.lineItems.length === 0,
    amountsPreserved: JSON.stringify(draft.amountPolicy) === JSON.stringify(original.invoice.amountPolicy),
    oldSignatureRefused: !verifyInvoiceSignature({ invoice: draft, signature: original.signature }),
    due: checkReviewedTiming(JSON.stringify(timing), 100, approved).dueAtMs, feeChangeRefused,
  };
}
