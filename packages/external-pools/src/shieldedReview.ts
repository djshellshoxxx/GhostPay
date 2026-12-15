import { fail } from './errors.js';
import { assertShieldedAccounting, type ShieldedAccounting } from './shieldedAccounting.js';

/** Structural subset of the committed invoice verifier's trusted, detached output (#963). */
export interface VerifiedShieldedRequest {
  readonly signedInvoice: {
    readonly schema: 'ghostpay.confidential-invoice/v1';
    readonly termsDigest: string;
    readonly invoice: {
      readonly chainId: number;
      readonly token: string;
      readonly amountPolicy: { readonly mode: string; readonly tokenAmount?: string };
      readonly feePolicy: string;
      readonly expiresAt: number;
      readonly bufferPolicy?: { readonly accepted: boolean };
    };
  };
  readonly terms: {
    readonly privacyMode: string;
    readonly chainId: number;
    readonly invoiceDigest: string;
    readonly asset: { readonly protocolId: string; readonly manifestDigest: string } | null;
  };
}

/** Local simulation only. Consent must come from the payer independently of the request. */
export interface ShieldedConsent extends ShieldedAccounting {
  readonly acknowledged: true;
  readonly privacyMode: 'shielded-zk';
  readonly chainId: 31337;
  readonly protocolId: 'mock-pool';
  readonly invoiceDigest: string;
  readonly termsDigest: string;
  readonly manifestDigest: string;
  readonly token: string;
}

const fields = [
  'acknowledged', 'privacyMode', 'chainId', 'protocolId', 'invoiceDigest', 'termsDigest', 'manifestDigest', 'token',
  'amount', 'liability', 'ratePpm', 'input', 'recipient', 'fee', 'change',
] as const satisfies readonly (keyof ShieldedConsent)[];

function snapshot(consent: ShieldedConsent): ShieldedConsent {
  try {
    const data = Object.getOwnPropertyDescriptors(consent);
    if (Reflect.ownKeys(data).length === fields.length && fields.every(key =>
      Object.hasOwn(data, key) && Object.hasOwn(data[key], 'value'))) {
      const copy = Object.defineProperties({}, data) as ShieldedConsent;
      if (copy.acknowledged === true && copy.privacyMode === 'shielded-zk') return Object.freeze(copy);
    }
  } catch {
    // Refuse uninspectable records without exposing their diagnostics.
  }
  return fail('ACK_REQUIRED', 'explicit shielded review consent required');
}

function matches(request: VerifiedShieldedRequest, plan: ShieldedConsent, now: number): boolean {
  const { signedInvoice, terms } = request;
  const { invoice, termsDigest } = signedInvoice;
  const { amountPolicy, expiresAt, token } = invoice;
  return signedInvoice.schema === 'ghostpay.confidential-invoice/v1' &&
    typeof termsDigest === 'string' && /^sha256:[0-9a-f]{64}$/.test(termsDigest) && termsDigest === plan.termsDigest &&
    typeof terms.invoiceDigest === 'string' && /^0x[0-9a-f]{64}$/.test(terms.invoiceDigest) && terms.invoiceDigest === plan.invoiceDigest &&
    terms.privacyMode === plan.privacyMode &&
    plan.chainId === 31337 && invoice.chainId === plan.chainId && terms.chainId === plan.chainId &&
    plan.protocolId === 'mock-pool' && terms.asset?.protocolId === plan.protocolId &&
    typeof plan.manifestDigest === 'string' && /^(sha256|keccak256):[0-9a-f]{64}$/.test(plan.manifestDigest) &&
    terms.asset.manifestDigest === plan.manifestDigest &&
    typeof token === 'string' && /^0x[0-9a-f]{40}$/.test(token) && token !== '0x' + '0'.repeat(40) && token === plan.token &&
    amountPolicy.mode === 'fixed_token' && amountPolicy.tokenAmount === String(plan.amount) &&
    invoice.feePolicy === (plan.liability === 'sender' ? 'payer_pays' : 'seller_pays') &&
    (invoice.bufferPolicy === undefined || invoice.bufferPolicy.accepted === false) &&
    Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(expiresAt) && now < expiresAt;
}

/**
 * Compare one already priced allocation with the seller's committed terms.
 * The trusted local verifier must authenticate both signatures, their binding
 * and the intended seller. Never pass a decoder or the legacy sidecar resolver.
 * No keys, network, persistence, signing, transaction, or settlement capability.
 * @param nowSeconds Trusted Unix seconds.
 * @throws ExternalPoolError on absent consent, inconsistent accounting or invalid request.
 */
export function reviewShieldedPayment(
  request: unknown,
  verify: (request: unknown) => VerifiedShieldedRequest,
  consent: ShieldedConsent,
  nowSeconds: number,
) {
  const plan = snapshot(consent);
  assertShieldedAccounting(plan);
  try {
    if (matches(verify(request), plan, nowSeconds)) {
      return Object.freeze({ status: 'review-only', canSettle: false, canRetry: false, ratePpm: plan.ratePpm, fee: plan.fee } as const);
    }
  } catch {
    // Neither private input nor upstream errors cross this boundary.
  }
  return fail('INVALID_INPUT', 'invalid shielded request');
}
